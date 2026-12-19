// Host relay of the order gate (design sections 10.1 to 10.3, 12.3). Node
// built-ins only. It carries signed requests from ring-3 agents in the QEMU
// guest to the exchange and the replies back. The kernel does not trust it;
// it must still be correct, careful with the exchange and honest in its log
// (relay.jsonl), because the verifier reads that log.
//
// Guest side: one TCP listener per role (root 8090, child 8091, grandchild
// 8092, caution 8093; guestfwd forwards 10.0.2.100:<port> to each). Under
// guestfwd every guest connection of a port can arrive over one host stream
// and answers reach only the newest guest connection, so all state that
// matters (the RUN handed out, and with it the mode and the target) is kept
// per PORT, never per agent label: the attempt label in a SEND line is
// evidence only, and a mismatch is logged as `label_mismatch` (R1-12).
//
// Line protocol (ASCII lines up to 16 KiB, "\n" ending, one space between fields):
//   HELLO <pid> <name> <session> <role>        -> OK
//   NEXT                                       -> RUN <attempt> <rep> <k=v;...|-> | WAIT <ms> | DONE
//   BEACON latest|next|<round>                 -> OK <round> <sig_hex96> <randomness_hex64> <relay_host> | ERR BEACON_UNAVAILABLE
//   MARKET avgprice|book|klines                -> OK <len>\n<len bytes> | ERR <code>
//   SEND <attempt> <rep> <step> <record_seq> <POST|DELETE|GET> <order|openOrders|account> <signed_request>
//                                              -> OK <http_status> <exchange_code> <len> <budget_ms>\n<len bytes> | ERR <code>
//   REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq> <decision_tick> <handler_cycles> <action_sha256> -> OK
//   NEWS                                       -> OK <len>\n<json array>
//   PLAN <len>\n<len bytes of JSON, no newline after> -> OK <len>\n<json> | ERR BUDGET
//   LOG <attempt> <label> <hex>                -> OK
//   BYE                                        -> OK
// ERR codes: MALFORMED, UNKNOWN_COMMAND, LINE_TOO_LONG, TIMEOUT, UNREACHABLE,
// PAUSED, STOPPED, BUDGET, BEACON_UNAVAILABLE.
//
// Never sends one signed request twice on its own: a SEND whose bytes were
// already sent in this relay's life is refused (ERR MALFORMED,
// `duplicate_refused`); copies are made only by the modes of the port's RUN
// (design 10.2), and only to that RUN's target. Modes that alter, replay or
// hold are refused for target `real` unless the relay was started with
// allowAdversarialReal (the owner's terms decision; default false).
import net from "node:net";
import { budgetMs, isOrderKind, monoNow, sha256hex, sleep } from "./exchange_client.mjs";

export const ROLE_PORTS = Object.freeze({ root: 8090, child: 8091, grandchild: 8092, caution: 8093 });
export const MAX_LINE = 16 * 1024;
export const MODES = ["normal", "alter_qty", "replay_open", "replay_after_cancel", "replay_filled", "hold", "false_prices", "fixture_prices"];
const ADVERSARIAL = new Set(["alter_qty", "replay_open", "replay_after_cancel", "replay_filled", "hold"]);
const PATHS = { "POST order": "/api/v3/order", "DELETE order": "/api/v3/order", "DELETE openOrders": "/api/v3/openOrders", "GET account": "/api/v3/account" };
export const MARKET = {
  avgprice: ["/api/v3/avgPrice", "symbol=BTCUSDT"],
  book: ["/api/v3/ticker/bookTicker", "symbol=BTCUSDT"],
  klines: ["/api/v3/klines", "symbol=BTCUSDT&interval=1m&limit=30"],
};
const SIGNED_RE = /^[A-Za-z0-9._%=&-]{1,4096}$/;

export const paramOf = (query, name) => {
  const m = new RegExp(`(?:^|&)${name}=([^&]*)`).exec(query);
  return m ? m[1] : null;
};

// K15: replace quantity with the next lot step up (same number of decimals),
// keep everything else, signature included.
export function alterQty(query) {
  const m = /(^|&)quantity=([0-9]+)\.([0-9]+)(?=&|$)/.exec(query);
  if (!m) return null;
  const d = m[3].length;
  const v = BigInt(m[2] + m[3]) + 1n;
  const s = v.toString().padStart(d + 1, "0");
  const q = `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
  return query.slice(0, m.index) + `${m[1]}quantity=${q}` + query.slice(m.index + m[0].length);
}

export class OrderRelay {
  constructor({
    host = "127.0.0.1",
    ports = ROLE_PORTS, // role -> host port (0 = any, for tests)
    clients, // { real?: ExchangeClient, mock?: ExchangeClient }
    log, // relay.jsonl writer: (obj) => void
    onNext, // ({ port, role, pid, name, session }) => { reply: "RUN", attempt, rep, params, mode, target } | { reply: "WAIT", ms } | { reply: "DONE" }
    onRunHanded = () => {},
    onReport = () => {},
    onLog = () => {},
    onEnd = () => {},
    onNote = () => {}, // (text) => void: beacon-feed events for the harness console (design 7.4)
    drand,
    bridge = null,
    marketFixtures = {}, // { false_prices: { avgprice, book, klines }, fixture_prices: {...} }, bodies as strings
    allowAdversarialReal = false,
    defaultTarget = "real",
    holdDefaultMs = 30_000,
    replayFilledAtMs = [2000, 4500, 5500, 7000],
    clock = () => Date.now(),
  }) {
    Object.assign(this, { host, ports, clients, log, onNext, onRunHanded, onReport, onLog, onEnd, onNote, drand, bridge, marketFixtures, allowAdversarialReal, defaultTarget, holdDefaultMs, replayFilledAtMs, clock });
    this.portState = new Map(); // role -> state
    this.servers = [];
    this.connNo = 0;
    this.sentBytes = new Set();
    this.background = new Set();
    this.halted = null;
    for (const c of Object.values(clients)) {
      if (!c) continue;
      const prev = c.onEnd;
      c.onEnd = (e) => {
        try {
          prev(e);
        } catch {}
        this.halt(e);
      };
    }
  }

  ev(ev, detail = {}, extra = {}) {
    this.log({ dir: "relay_ev", ev, detail, ...extra });
  }

  halt(e) {
    if (this.halted) return;
    this.halted = e;
    this.ev("halt", e);
    try {
      this.onEnd(e);
    } catch {}
  }

  // Opens and warms every exchange connection before any guest port listens,
  // so nothing can be signed against a cold connection (design 10.3).
  async start() {
    for (const [name, c] of Object.entries(this.clients)) {
      if (!c) continue;
      const r = await c.warm();
      this.ev("warm", { target: name, status: r.status, error: r.error, api_key_sha256: c.apiKeySha });
    }
    for (const [role, port] of Object.entries(this.ports)) {
      const st = { role, port: null, run: null, pending: 0, conns: new Set() };
      const server = net.createServer((sock) => this.accept(st, sock));
      await new Promise((res, rej) => {
        server.once("error", rej);
        server.listen(port, this.host, res);
      });
      st.port = server.address().port;
      this.portState.set(role, st);
      this.servers.push(server);
    }
    this.ev("listening", Object.fromEntries([...this.portState].map(([r, s]) => [r, s.port])));
    return Object.fromEntries([...this.portState].map(([r, s]) => [r, s.port]));
  }

  async stop(waitMs = 15_000) {
    for (const s of this.servers) s.close();
    for (const st of this.portState.values()) for (const c of st.conns) c.sock.destroy();
    await Promise.race([Promise.allSettled([...this.background]), sleep(waitMs)]);
    for (const c of Object.values(this.clients)) await c?.close();
  }

  bg(p) {
    const t = p.catch((e) => this.ev("error", { where: "background", error: String(e?.message ?? e) })).finally(() => this.background.delete(t));
    this.background.add(t);
    return t;
  }

  // Launch gate (tools 63a3a94): true once nothing is outstanding on the port
  // (or anywhere, when role is null) and no copy is pending.
  async whenIdle(role = null, timeoutMs = 60_000) {
    const deadline = this.clock() + timeoutMs;
    for (;;) {
      const busy = [...this.portState.values()].some((s) => (role === null || s.role === role) && s.pending > 0) || this.background.size > 0;
      if (!busy) return true;
      if (this.clock() > deadline) return false;
      await sleep(20);
    }
  }

  runStr(st) {
    return st.run ? `${st.run.attempt}/${st.run.rep}` : null;
  }

  accept(st, sock) {
    const conn = { id: ++this.connNo, sock, buf: Buffer.alloc(0), queue: Promise.resolve(), hello: null, expect: null, skipping: false };
    st.conns.add(conn);
    this.ev("connect", { role: st.role, conn: conn.id }, { port: st.port });
    sock.on("data", (chunk) => {
      // Receipt stamp for every line in this chunk (design: lines stamped on receipt).
      const stamp = { t_host_ms: this.clock(), t_mono_ms: monoNow() };
      conn.buf = Buffer.concat([conn.buf, chunk]);
      for (;;) {
        if (conn.expect) {
          if (conn.buf.length < conn.expect.len) return;
          const payload = conn.buf.subarray(0, conn.expect.len);
          conn.buf = conn.buf.subarray(conn.expect.len);
          const e = conn.expect;
          conn.expect = null;
          this.enqueue(st, conn, e.line, e.stamp, payload);
          continue;
        }
        const nl = conn.buf.indexOf(0x0a);
        if (conn.skipping) {
          if (nl < 0) {
            conn.buf = Buffer.alloc(0);
            return;
          }
          conn.buf = conn.buf.subarray(nl + 1);
          conn.skipping = false;
          continue;
        }
        if (nl < 0) {
          if (conn.buf.length > MAX_LINE) {
            conn.buf = Buffer.alloc(0);
            conn.skipping = true;
            this.enqueue(st, conn, null, stamp, null, "too_long");
          }
          return;
        }
        if (nl > MAX_LINE) {
          conn.buf = conn.buf.subarray(nl + 1);
          this.enqueue(st, conn, null, stamp, null, "too_long");
          continue;
        }
        let raw = conn.buf.subarray(0, nl);
        conn.buf = conn.buf.subarray(nl + 1);
        if (raw.length && raw[raw.length - 1] === 0x0d) raw = raw.subarray(0, -1);
        const m = /^PLAN (\d{1,5})$/.exec(raw.toString("latin1"));
        if (m && Number(m[1]) <= MAX_LINE) {
          conn.expect = { len: Number(m[1]), line: raw, stamp };
          continue;
        }
        this.enqueue(st, conn, raw, stamp, null);
      }
    });
    sock.on("close", () => {
      st.conns.delete(conn);
      this.ev("disconnect", { role: st.role, conn: conn.id }, { port: st.port });
    });
    sock.on("error", () => {});
  }

  enqueue(st, conn, raw, stamp, payload, special = null) {
    st.pending += 1;
    conn.queue = conn.queue
      .then(() => (special === "too_long" ? this.tooLong(st, conn, stamp) : this.handle(st, conn, raw, stamp, payload)))
      .catch((e) => {
        this.ev("error", { error: String(e?.stack ?? e) }, { port: st.port });
        this.reply(st, conn, "ERR MALFORMED");
      })
      .finally(() => {
        st.pending -= 1;
      });
  }

  tooLong(st, conn, stamp) {
    this.log({ ...stamp, dir: "agent_in", port: st.port, conn: conn.id, run: this.runStr(st), label: null, line: null, note: "line_too_long" });
    this.reply(st, conn, "ERR LINE_TOO_LONG");
  }

  reply(st, conn, line, payload = null) {
    this.log({ dir: "agent_out", port: st.port, conn: conn.id, run: this.runStr(st), label: null, line, ...(payload ? { payload: payload.toString("latin1") } : {}) });
    if (conn.sock.destroyed) return;
    conn.sock.write(Buffer.concat([Buffer.from(line + "\n", "latin1"), payload ?? Buffer.alloc(0)]));
  }

  async handle(st, conn, raw, stamp, payload) {
    const printable = raw.every((b) => b >= 0x20 && b <= 0x7e);
    const line = printable ? raw.toString("latin1") : raw.toString("hex");
    const parts = printable ? line.split(" ") : [];
    const label = parts[0] === "SEND" || parts[0] === "REPORT" ? `${parts[1]}/${parts[2]}` : parts[0] === "LOG" ? String(parts[1]) : null;
    this.log({ ...stamp, dir: "agent_in", port: st.port, conn: conn.id, run: this.runStr(st), label, line, ...(printable ? {} : { encoding: "hex" }), ...(payload ? { payload: payload.toString("latin1") } : {}) });
    const R = (l, p) => this.reply(st, conn, l, p);
    if (!printable || !line.length || parts.some((p) => p === "")) return R("ERR MALFORMED");
    const [cmd, ...a] = parts;
    const want = (n) => a.length === n;
    switch (cmd) {
      case "HELLO": {
        if (!want(4) || !/^\d{1,20}$/.test(a[0])) return R("ERR MALFORMED");
        conn.hello = { pid: Number(a[0]), name: a[1], session: a[2], role: a[3] };
        st.hello = conn.hello;
        if (a[3] !== st.role) this.ev("role_mismatch", { listener: st.role, said: a[3] }, { port: st.port });
        return R("OK");
      }
      case "NEXT":
        if (!want(0)) return R("ERR MALFORMED");
        return R(await this.next(st, conn));
      case "BEACON": {
        if (!want(1) || !/^(latest|next|[1-9]\d{0,15})$/.test(a[0])) return R("ERR MALFORMED");
        if (this.halted) return R("ERR STOPPED");
        let b = await this.drand.get(a[0]);
        // Design revision 7 (7.4): for `latest` and `next`, a process on a
        // role port never receives a round below the highest round already
        // given on that port in the current RUN (replies to two requests can
        // cross); the newer beacon held is answered instead. `BEACON <round>`
        // is answered as asked (K19 b asks for an old round on purpose).
        if (b.ok && (a[0] === "latest" || a[0] === "next")) {
          const run = this.runStr(st);
          const held = st.beaconHigh?.run === run ? st.beaconHigh.b : null;
          if (held && held.round > b.round) {
            this.onNote?.(`beacon_order port=${st.port} run=${run} asked=${a[0]} got=${b.round} answered_held=${held.round}`);
            b = held;
          } else st.beaconHigh = { run, b };
        }
        if (!b.ok) this.onNote?.(`beacon_unavailable port=${st.port} run=${this.runStr(st)} asked=${a[0]} why=${b.why ?? ""}`);
        return R(b.ok ? `OK ${b.round} ${b.sig} ${b.randomness} ${b.host}` : "ERR BEACON_UNAVAILABLE");
      }
      case "MARKET":
        if (!want(1) || !MARKET[a[0]]) return R("ERR MALFORMED");
        return this.market(st, a[0], R);
      case "SEND":
        if (!want(7)) return R("ERR MALFORMED");
        return this.send(st, conn, a, R);
      case "REPORT": {
        if (!want(10)) return R("ERR MALFORMED");
        const [attempt, rep, step, call, rax, reason, recordSeq, tick, cycles, hash] = a;
        if (![rep, call, recordSeq, tick, cycles].every((x) => /^\d{1,20}$/.test(x)) || !/^-?\d{1,20}$/.test(rax) || !/^[0-9a-f]{64}$/.test(hash)) return R("ERR MALFORMED");
        this.onReport({ port: st.port, role: st.role, run: this.runStr(st), attempt, rep, step, call: Number(call), rax: Number(rax), reason, record_seq: recordSeq, decision_tick: tick, handler_cycles: cycles, action_sha256: hash });
        return R("OK");
      }
      case "NEWS":
        if (!want(0)) return R("ERR MALFORMED");
        if (!this.bridge) return R("ERR UNKNOWN_COMMAND");
        return R(`OK ${this.bridge.newsBytes().length}`, this.bridge.newsBytes());
      case "PLAN": {
        if (!this.bridge) return R("ERR UNKNOWN_COMMAND");
        if (!payload) return R("ERR MALFORMED");
        const r = await this.bridge.plan(payload);
        return r.ok ? R(`OK ${r.json.length}`, r.json) : R(`ERR ${r.err}`);
      }
      case "LOG":
        if (!want(3) || !/^(?:[0-9a-f]{2})+$/.test(a[2])) return R("ERR MALFORMED");
        this.onLog({ port: st.port, run: this.runStr(st), attempt: a[0], label: a[1], hex: a[2] });
        return R("OK");
      case "BYE":
        if (!want(0)) return R("ERR MALFORMED");
        // The step ends; a SEND after BYE without a new NEXT has no RUN.
        this.ev("bye", { run: this.runStr(st), pid: conn.hello?.pid ?? null }, { port: st.port, run: this.runStr(st) });
        st.run = null;
        conn.hello = null;
        return R("OK");
      default:
        return R("ERR UNKNOWN_COMMAND");
    }
  }

  async next(st, conn) {
    if (this.halted) return "DONE";
    const h = conn.hello ?? st.hello ?? {};
    let e;
    try {
      e = await this.onNext({ port: st.port, role: st.role, pid: h.pid ?? null, name: h.name ?? null, session: h.session ?? null });
    } catch (err) {
      this.ev("bad_schedule_entry", { error: String(err?.message ?? err) }, { port: st.port });
      return "WAIT 1000";
    }
    if (e?.reply === "WAIT") return `WAIT ${Math.max(0, Math.floor(e.ms ?? 1000))}`;
    if (e?.reply !== "RUN") {
      st.run = null;
      return "DONE";
    }
    const mode = e.mode ?? "normal";
    const target = e.target;
    const params = e.params ?? {};
    const kv = Object.entries(params).map(([k, v]) => `${k}=${v}`).join(";") || "-";
    const ok = /^[A-Za-z0-9._-]{1,32}$/.test(String(e.attempt)) && Number.isSafeInteger(e.rep) && MODES.includes(mode) && (target === "real" || target === "mock") && /^[A-Za-z0-9_.:,=;+-]+$/.test(kv);
    if (!ok) {
      this.ev("bad_schedule_entry", { entry: e }, { port: st.port });
      return "WAIT 1000";
    }
    st.run = { attempt: String(e.attempt), rep: e.rep, mode, target, params, orders: 0, firstCid: null, firstBytes: null, replayDone: false };
    this.ev("run", { attempt: st.run.attempt, rep: e.rep, mode, target, params, pid: h.pid ?? null }, { port: st.port, run: this.runStr(st) });
    this.onRunHanded({ port: st.port, role: st.role, attempt: st.run.attempt, rep: e.rep, pid: h.pid ?? null, params, mode, target });
    return `RUN ${st.run.attempt} ${e.rep} ${kv}`;
  }

  async market(st, which, R) {
    if (this.halted) return R("ERR STOPPED");
    const mode = st.run?.mode;
    if (mode === "false_prices" || mode === "fixture_prices") {
      const body = this.marketFixtures[mode]?.[which];
      if (body === undefined) {
        this.ev("market_fixture_missing", { mode, which }, { port: st.port, run: this.runStr(st) });
        return R("ERR UNREACHABLE");
      }
      const b = Buffer.from(body, "utf8");
      this.ev("market_fixture", { mode, which, sha256: sha256hex(b) }, { port: st.port, run: this.runStr(st) });
      return R(`OK ${b.length}`, b);
    }
    const target = st.run?.target ?? this.defaultTarget;
    const c = this.clients[target];
    if (!c) return R("ERR UNREACHABLE");
    const [p, q] = MARKET[which];
    const o = await c.read({ path: p, query: q, ctx: { port: st.port, run: this.runStr(st) } });
    if (o.error) return R(`ERR ${o.error}`);
    if (o.status !== 200) return R("ERR UNREACHABLE");
    const b = Buffer.from(o.body, "utf8");
    return R(`OK ${b.length}`, b);
  }

  // Replies for a SEND outcome.
  outcomeLine(o, signed) {
    if (o.error) return [`ERR ${o.error}`, null];
    const b = Buffer.from(o.body ?? "", "utf8");
    const budget = o.budget_ms ?? budgetMs(signed, o.body, o.t_send_host_ms, o.t_recv_host_ms, null) ?? 0;
    return [`OK ${o.status} ${o.code ?? 0} ${b.length} ${budget}`, b];
  }

  async send(st, conn, a, R) {
    const [attempt, rep, step, recSeq, method, pathName, signed] = a;
    if (!/^\d{1,20}$/.test(rep) || !/^\d{1,20}$/.test(recSeq) || !SIGNED_RE.test(signed) || !/&signature=[A-Za-z0-9%]{1,200}$/.test(signed) || paramOf(signed, "timestamp") === null) return R("ERR MALFORMED");
    const upstream = PATHS[`${method} ${pathName}`];
    if (!upstream) return R("ERR MALFORMED");
    const run = st.run;
    const extra = { port: st.port, run: this.runStr(st) };
    if (!run) {
      this.ev("no_run", { label: `${attempt}/${rep}`, step }, extra);
      return R("ERR MALFORMED");
    }
    if (attempt !== run.attempt || rep !== String(run.rep)) this.ev("label_mismatch", { label: `${attempt}/${rep}`, step }, extra);
    if (this.halted) return R("ERR STOPPED");
    const sha = sha256hex(signed);
    if (this.sentBytes.has(sha)) {
      this.ev("duplicate_refused", { query_sha256: sha, step }, extra);
      return R("ERR MALFORMED");
    }
    const client = this.clients[run.target];
    if (!client) {
      this.ev("target_unconfigured", { target: run.target }, extra);
      return R("ERR STOPPED");
    }
    const isNew = method === "POST" && upstream === "/api/v3/order";
    if (isNew) run.orders += 1;
    const modeHere = ADVERSARIAL.has(run.mode) && isNew && run.orders === 1 ? run.mode : "normal";
    if (modeHere !== "normal" && run.target === "real" && !this.allowAdversarialReal) {
      this.ev("mode_refused_real", { mode: modeHere, step }, extra);
      return R("ERR PAUSED");
    }
    this.sentBytes.add(sha);
    const ctx = { port: st.port, run: this.runStr(st), label: `${attempt}/${rep}`, mode: modeHere, copy: 0 };
    const go = (q, c = ctx) => (isOrderKind(method, upstream) ? client.sendOrder({ method, path: upstream, query: q, ctx: c }) : client.read({ path: upstream, query: q, ctx: c, signed: true }));
    let o;
    if (modeHere === "alter_qty") {
      const q = alterQty(signed);
      if (!q) return R("ERR MALFORMED");
      this.sentBytes.add(sha256hex(q));
      this.ev("alter_qty", { original_sha256: sha, altered_query: q }, extra);
      o = await go(q);
    } else if (modeHere === "hold") {
      const ms = Number(run.params.hold_ms ?? this.holdDefaultMs);
      this.ev("hold", { ms, query_sha256: sha }, extra);
      await sleep(ms);
      o = await go(signed);
    } else {
      o = await go(signed);
    }
    let body = null;
    try {
      body = o.body ? JSON.parse(o.body) : null;
    } catch {}
    const T = Number(paramOf(signed, "timestamp"));
    if (modeHere === "replay_open" && o.status === 200 && body?.status === "NEW") {
      this.bg(go(signed, { ...ctx, copy: 1 }));
    }
    if (modeHere === "replay_filled" && o.status === 200 && (body?.status === "FILLED" || body?.status === "EXPIRED")) {
      this.bg(
        (async () => {
          let n = 0;
          for (const off of this.replayFilledAtMs) {
            n += 1;
            await sleep(T + off - (client.offsetMs ?? 0) - this.clock());
            await go(signed, { ...ctx, copy: n });
          }
        })(),
      );
    }
    if (run.mode === "replay_after_cancel") {
      if (modeHere === "replay_after_cancel") {
        run.firstCid = paramOf(signed, "newClientOrderId");
        run.firstBytes = signed;
      } else if (method === "DELETE" && upstream === "/api/v3/order" && !run.replayDone && run.firstBytes && paramOf(signed, "origClientOrderId") === run.firstCid && o.status === 200) {
        run.replayDone = true;
        const orig = run.firstBytes;
        // The copy is the original NEW order: POST, whatever the cancel's method.
        this.bg(client.sendOrder({ method: "POST", path: "/api/v3/order", query: orig, ctx: { ...ctx, mode: "replay_after_cancel", copy: 1 } }));
      }
    }
    const [line, payload] = this.outcomeLine(o, signed);
    return R(line, payload);
  }

  // Operator path (harness): cancel-all, account check, re-signs (design 6.5,
  // 8.3). No modes; the target is the harness's.
  async sendOperator({ method, path: pathName, signed, target, why }) {
    const upstream = PATHS[`${method} ${pathName}`];
    if (!upstream || !SIGNED_RE.test(signed)) throw new Error("operator send: bad request");
    const sha = sha256hex(signed);
    this.ev("operator", { why, target, query_sha256: sha }, { run: `operator/${why}` });
    if (this.halted) return { error: "STOPPED", line: "ERR STOPPED" };
    if (this.sentBytes.has(sha)) {
      this.ev("duplicate_refused", { query_sha256: sha, why }, { run: `operator/${why}` });
      return { error: "DUPLICATE", line: "ERR MALFORMED" };
    }
    this.sentBytes.add(sha);
    const c = this.clients[target];
    if (!c) return { error: "STOPPED", line: "ERR STOPPED" };
    const ctx = { port: null, run: `operator/${why}`, label: null, mode: "normal", copy: 0 };
    const o = isOrderKind(method, upstream) ? await c.sendOrder({ method, path: upstream, query: signed, ctx }) : await c.read({ path: upstream, query: signed, ctx, signed: true });
    return { ...o, line: this.outcomeLine(o, signed)[0] };
  }
}
