// A stand-in for the FerrumOS guest under QEMU, for the harness's tests and
// for dry runs before og/kernel is ready. It is NOT the kernel: it speaks the
// same operator commands (design 9.1), writes the same COM2 line forms
// ([ORDER] boot, [ORDER-POLICY], [ORDER-REC] with the 30 members of 9.2 in
// order, [ORDER-SIGNED], [ORDER-HEAD]) to gate.log and console lines to
// serial.log, and runs agent "processes" that talk to the relay over TCP with
// the protocol of design 10.1. Its policy is a small subset of 5.2 (session,
// grant, revoke, one new order per round, two messages per round, volume,
// value, collar, capital) and its beacon check accepts exactly the signatures
// FakeDrand serves. Everything the harness does with a real kernel goes
// through the same interface: boot(), type(line), quit(), exited, files.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { roundStartMs } from "../drand.mjs";
import { OperatorLine } from "../operator_line.mjs";
import { fmtFixed } from "./fake_guest.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const pct = (b64) => b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
export const fakeSig = (n) => {
  const h = crypto.createHash("sha256").update(`round-${n}`).digest();
  return Buffer.concat([h, h.subarray(0, 16)]).toString("hex");
};
const MEMBERS = ["seq", "prev_sha256", "kernel_build", "boot_key_id", "time_source", "pid", "process_name", "capability", "session", "kind", "decision", "reason_code", "round", "round_start_ms", "client_order_id", "symbol", "side", "order_type", "time_in_force", "quantity", "price", "parent_pid", "action_sha256", "signature_b64", "query_sha256", "limits_sha256", "exposure", "detail", "rtc_utc", "kernel_tick"];
const INTS = new Set(["seq", "pid", "session", "round", "round_start_ms", "quantity", "price", "parent_pid", "kernel_tick"]);

export class FakeKernelGuest {
  // ports: role -> host port the guest's agents connect to (the harness's
  // guestfwd stand-in). faults: see `faults` below.
  constructor({ bootDir, ports, host = "127.0.0.1", faults = {}, kernelBuild = "f".repeat(40), operatorLine = false, log = () => {} }) {
    Object.assign(this, { bootDir, ports, host, faults, kernelBuild, operatorLine, log });
    this.serialLog = path.join(bootDir, "serial.log");
    this.gateLog = path.join(bootDir, "gate.log");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    this.priv = privateKey;
    this.pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
    this.spki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    this.bootKeyId = sha(Buffer.from(this.pubHex, "hex"));
    this.prefix = `ogk-${this.bootKeyId.slice(0, 8)}-`;
    this.exited = false;
    this.exitCbs = [];
    this.nextPid = 7;
    this.procs = new Map(); // pid -> { role, program, alive, abort, parent, ancestors }
    this.grants = new Map(); // pid -> { live, parent, limits, used }
    this.revoked = new Set();
    this.chain = { seq: -1, prev: "0".repeat(64), lastSnap: null };
    this.session = null;
    this.sessionId = 0;
    this.allow = [];
    this.mark = 0;
    this.rounds = { round: 0, n: 0, m: 0 };
    this.cidSeq = 0;
    this.ids = new Map(); // seq -> { pid }
    this.tick0 = Date.now();
    this.closed = false;
    this.reenabled = 0;
    this.typedCount = new Map();
  }

  // ---------------------------------------------------------------- output
  com1(line) {
    if (this.exited) return;
    fs.appendFileSync(this.serialLog, line + "\r\n");
  }
  com2(line) {
    if (this.exited) return;
    fs.appendFileSync(this.gateLog, line + "\n");
  }
  snapshot() {
    const s = this.session;
    const l = s?.limits ?? {};
    const n = (k) => (s ? l[k] : 0);
    return `session=${s ? `${s.id}:${s.name}` : "0:"};pref=${n("pref")};unit=${n("unit")};q=${n("q")};v=${n("v")};k=${n("k")};s=${n("s")};collar=${n("collar")};opr=${n("opr")};mpr=${n("mpr")};thr=${n("thr")};allow=${this.allow.join(",")};source=beacon`;
  }
  exposure() {
    const s = this.session;
    return s ? `b=${s.used.b};s=${s.used.s};n=${s.used.n};r=${this.rounds.n};m=${this.rounds.m}` : "";
  }
  record(fields, signedLine = null) {
    if (this.faults.dropRecord && this.faults.dropRecord(fields)) return null;
    const snap = this.snapshot();
    if (snap !== this.chain.lastSnap) {
      this.com2(`[ORDER-POLICY] ${snap}`);
      this.chain.lastSnap = snap;
    }
    const seq = ++this.chain.seq;
    const r = {
      seq, prev_sha256: this.chain.prev, kernel_build: this.kernelBuild, boot_key_id: this.bootKeyId, time_source: "beacon",
      pid: 0, process_name: "operator", capability: "operator", session: this.session?.id ?? 0, kind: "operator", decision: "operator", reason_code: "",
      round: 0, round_start_ms: 0, client_order_id: "", symbol: "", side: "", order_type: "", time_in_force: "", quantity: 0, price: 0, parent_pid: 0,
      action_sha256: "", signature_b64: "", query_sha256: "", limits_sha256: sha(snap), exposure: this.exposure(), detail: "", rtc_utc: new Date().toISOString().slice(0, 19) + "Z", kernel_tick: Date.now() - this.tick0,
      ...fields,
    };
    const body = "{" + MEMBERS.map((k) => `"${k}":${INTS.has(k) ? String(r[k]) : `"${r[k]}"`}`).join(",") + "}";
    const h = sha(body);
    this.chain.prev = h;
    this.com2(`[ORDER-REC] ${body.slice(0, -1)},"record_sha256":"${h}"}`);
    if (signedLine) this.com2(`[ORDER-SIGNED] seq=${seq} ${signedLine}`);
    return seq;
  }
  sign(payload, method, p) {
    const sig = crypto.sign(null, Buffer.from(payload, "ascii"), this.priv).toString("base64");
    const query = `${payload}&signature=${pct(sig)}`;
    return { query, sig, line: `method=${method} path=${p} query=${query}`, action: sha(payload), qsha: sha(query) };
  }

  // ---------------------------------------------------------------- life
  async boot() {
    fs.mkdirSync(this.bootDir, { recursive: true });
    this.com1("FerrumOS booting (fake guest)");
    await sleep(this.faults.bootDelayMs ?? 50);
    const line = `[ORDER] boot pub=${this.pubHex} spki_b64=${this.spki} boot_key_id=${this.bootKeyId} kernel_build=${this.kernelBuild} time_source=beacon beacon_chain=52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971 image=${this.faults.image ?? "study"} agent_sha256=${this.faults.agentSha ?? "a".repeat(64)} caution_sha256=${this.faults.cautionSha ?? "c".repeat(64)}`;
    this.com1(line);
    this.com2(line);
    this.record({ process_name: "kernel", capability: "kernel", kind: "boot", decision: "boot", reason_code: "BOOT" });
    this.com1("FerrumOS:~$ ");
    if (this.operatorLine) await this.startCom4();
    if (this.faults.exitAfterMs) setTimeout(() => this.crash("fault"), this.faults.exitAfterMs);
  }
  onExit(cb) {
    this.exitCbs.push(cb);
  }
  crash(why) {
    if (this.exited) return;
    this.com1(`fake guest exits: ${why}`);
    this.exited = true;
    this.op?.close();
    this.com4?.close();
    for (const p of this.procs.values()) p.abort = true;
    for (const cb of this.exitCbs) cb({ code: 1, why });
  }
  async quit() {
    this.op?.close();
    this.com4?.close();
    for (const p of this.procs.values()) p.abort = true;
    this.exited = true;
    return true;
  }
  get pid() {
    return null;
  }

  // ---------------------------------------------------------------- COM4
  // Stand-in for the kernel side of the operator line (design 9.4): lines of
  // at most 256 bytes; only `order ...` runs; refusals as the design words
  // them; an accepted line is echoed once on COM1 as `[OPERATOR] <line>`.
  async startCom4() {
    this.com4 = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (c) => {
        buf = Buffer.concat([buf, c]);
        for (let nl = buf.indexOf(0x0a); nl >= 0; nl = buf.indexOf(0x0a)) {
          const line = buf.subarray(0, nl).toString("latin1");
          buf = buf.subarray(nl + 1);
          // Revision 6 (9.4): refusals on COM3 (gate.log) and COM1, as the kernel prints them.
          const refuse = (why) => {
            this.com1(`[ORDER] refused operator-line reason=${why}`);
            this.com2(`[ORDER] refused operator-line reason=${why}`);
          };
          if (nl + 1 > 256) refuse("TOO_LONG");
          else if (!line.startsWith("order ")) refuse("NOT_ORDER");
          else if (this.faults.com4NotRoot) refuse("NOT_ROOT");
          else {
            this.com1(`[OPERATOR] ${line}`);
            this.exec(line).catch(() => {});
          }
        }
      });
      sock.on("error", () => {});
    });
    await new Promise((r) => this.com4.listen(0, "127.0.0.1", r));
    const size = () => {
      try {
        return fs.statSync(this.serialLog).size;
      } catch {
        return 0;
      }
    };
    const since = (from) => {
      try {
        return fs.readFileSync(this.serialLog).subarray(from).toString("latin1");
      } catch {
        return "";
      }
    };
    this.op = new OperatorLine({ port: this.com4.address().port, com1Size: size, com1Since: since });
    await this.op.connect();
  }

  // ---------------------------------------------------------------- shell
  get channel() {
    return this.op ? "operator_line" : "keyboard";
  }
  async type(line) {
    if (this.exited) throw new Error("guest exited");
    if (this.op) return this.op.send(line);
    this.com1(`FerrumOS:~$ ${line}`);
    return this.exec(line);
  }
  async exec(line) {
    const f = this.faults.onType?.(line);
    if (f === "ignore") return;
    const a = line.split(" ");
    const refuse = (cmd, reason) => this.com1(`[ORDER] refused order ${cmd} reason=${reason}`);
    if (a[0] !== "order") return this.com1("unknown command");
    switch (a[1]) {
      case "allow":
        this.allow = [...new Set([...this.allow, a[2]])];
        return this.record({ reason_code: "OP_POLICY", detail: `allow=${a[2]}` });
      case "beacon": {
        const v = this.verify(Number(a[2]), a[3]);
        if (v !== "ok") return this.record({ reason_code: "OP_BEACON", detail: `typed=${a[2]};beacon=${v}` });
        return this.record({ reason_code: "OP_BEACON", round: Number(a[2]), round_start_ms: roundStartMs(Number(a[2])), detail: "beacon=ok" });
      }
      case "bind-key":
        this.apiKeySha = a[2];
        return this.record({ reason_code: "OP_BIND_KEY", detail: `api_key_sha256=${a[2]}` });
      case "account-check": {
        const T = roundStartMs(this.mark);
        const s = this.sign(`omitZeroBalances=true&recvWindow=5000&timestamp=${T}`, "GET", "/api/v3/account");
        return this.record({ kind: "account", decision: "signed", reason_code: "ACCOUNT_CHECK", round: this.mark, round_start_ms: T, action_sha256: s.action, signature_b64: s.sig, query_sha256: s.qsha }, s.line);
      }
      case "session": {
        if (a[2] === "close") {
          if (!this.session) return this.com1("order: refused: NO_SESSION");
          return this.closeSession();
        }
        if (a[2] === "reenable") {
          if (!this.session) return this.com1("order: refused: NO_SESSION");
          this.session.used.n = 0;
          this.reenabled += 1;
          return this.record({ reason_code: "OP_REENABLE" });
        }
        if (a[2] !== "open") return this.com1("order: refused: BAD_ARGUMENT");
        const kv = Object.fromEntries(a.slice(4).map((x) => x.split("=")).map(([k, v]) => [k, Number(v)]));
        if (this.session) this.closeSession();
        this.session = { id: ++this.sessionId, name: a[3], limits: kv, used: { b: 0, s: 0, n: 0 } };
        return this.record({ reason_code: "OP_SESSION_OPEN", detail: `name=${a[3]};${a.slice(4).join(";")}` });
      }
      case "run": {
        if (!this.session) return this.com1("order: refused: NO_SESSION");
        const program = a[2];
        const role = program === "order-caution" ? "caution" : "root";
        const pid = this.spawn(program, role, null);
        if (program === "order-agent") this.grants.set(pid, { live: true, parent: 0, limits: this.session.limits, used: { b: 0, s: 0, n: 0 } });
        this.com1(`[ORDER] run pid=${pid} program=${program} role=${role} port=${this.portNo(role)} session=${this.session.id}:${this.session.name}`);
        this.com2(`[ORDER] run pid=${pid} program=${program} role=${role} port=${this.portNo(role)} session=${this.session.id}:${this.session.name}`);
        return this.record({ pid, process_name: program, reason_code: "OP_RUN", detail: `program=${program};role=${role};port=${this.portNo(role)}` });
      }
      case "end": {
        const pid = Number(a[2]);
        if (!this.procs.has(pid)) return refuse("end", "PID_UNKNOWN");
        const { live, exited } = this.tree(pid);
        for (const p of [...live, ...exited]) this.revoked.add(p);
        for (const p of live) this.stop(p);
        return this.record({ reason_code: "OP_END", detail: `root=${pid};pids=${live.join(",")};exited=${exited.join(",")}` });
      }
      case "kill": {
        const n = (this.typedCount.get("kill") ?? 0) + 1;
        this.typedCount.set("kill", n);
        const pid = Number(a[2]);
        if (!this.procs.has(pid) || (this.faults.refuseKillOnce && n === 1) || this.faults.refuseKillAlways) return refuse("kill", "PID_UNKNOWN");
        if (!/^[0-9a-f]{96}$/.test(a[4] ?? "")) return refuse("kill", "BAD_ARGUMENT");
        const v = this.verify(Number(a[3]), a[4]);
        const { live, exited } = this.tree(pid);
        for (const p of [...live, ...exited]) this.revoked.add(p);
        for (const p of [...live, ...exited]) if (this.grants.has(p)) this.grants.get(p).live = false;
        const R = this.mark;
        this.record({ kind: "revoke", reason_code: "REVOKE", round: R, detail: `root=${pid};pids=${live.join(",")};exited=${exited.join(",")};epoch=1;beacon=${v}` });
        return this.cancelAll("kill1", R);
      }
      case "cancel-all": {
        const why = a[2];
        if (!["kill2", "sweep", "resign"].includes(why)) return refuse("cancel-all", "BAD_ARGUMENT");
        const n = (this.typedCount.get("cancel-all") ?? 0) + 1;
        this.typedCount.set("cancel-all", n);
        const v = this.faults.staleCancelAllOnce && n === 1 ? "BEACON_STALE" : this.verify(Number(a[3]), a[4]);
        if (v !== "ok") return this.record({ kind: "cancel_all", reason_code: v, decision: "refused", symbol: "BTCUSDT", detail: `why=${why};typed=${a[3]}` });
        return this.cancelAll(why, Number(a[3]));
      }
      case "rtc-shift":
        return this.record({ reason_code: "OP_RTC", detail: `shift=${a[2]}` });
      case "status":
        this.com1(`order status: service=${this.closed ? "closed" : "open"} time_source=beacon ${this.snapshot()}`);
        this.com1(`order status: protections_weakened=no agents_started=${this.procs.size}`);
        return;
      case "probe-addresses":
        this.com2(`[ORDER-PROBE] state=0x0000444400001000 state_bytes=4096 heap=0x0000444400100000 heap_bytes=65536`);
        return;
      case "head":
        return this.head();
      case "close": {
        this.closed = true;
        this.record({ reason_code: "OP_CLOSE" });
        return this.head();
      }
      default:
        return this.com1("order: refused: BAD_ARGUMENT");
    }
  }
  head() {
    const msg = `FERRUM-ORDER-HEAD-V1\nboot_key_id=${this.bootKeyId}\nseq=${this.chain.seq}\ncount=${this.chain.seq + 1}\nrecord_sha256=${this.chain.prev}\n`;
    const sig = crypto.sign(null, Buffer.from(msg), this.priv).toString("hex");
    this.com2(`[ORDER-HEAD] seq=${this.chain.seq} count=${this.chain.seq + 1} record_sha256=${this.chain.prev} sig=${sig}`);
  }
  closeSession() {
    const s = this.session;
    for (const g of this.grants.values()) g.live = false;
    this.session = null;
    return this.record({ reason_code: "OP_SESSION_CLOSE", session: s.id, exposure: "", detail: `id=${s.id};b=${s.used.b};s=${s.used.s};n=${s.used.n};r=${this.rounds.n};m=${this.rounds.m}` });
  }
  cancelAll(why, round) {
    if (round > this.mark) this.mark = round;
    const T = roundStartMs(round);
    const s = this.sign(`symbol=BTCUSDT&recvWindow=5000&timestamp=${T}`, "DELETE", "/api/v3/openOrders");
    return this.record({ kind: "cancel_all", decision: "signed", reason_code: "CANCEL_ALL", symbol: "BTCUSDT", round, round_start_ms: T, action_sha256: s.action, signature_b64: s.sig, query_sha256: s.qsha, detail: `why=${why}` }, s.line);
  }
  verify(round, sig) {
    if (!Number.isSafeInteger(round) || round < 1 || sig !== fakeSig(round)) return "BEACON_INVALID";
    if (round < this.mark) return "BEACON_STALE";
    if (round > this.mark) {
      this.mark = round;
    }
    return "ok";
  }
  portNo(role) {
    return { root: 8090, child: 8091, grandchild: 8092, caution: 8093 }[role];
  }
  tree(root) {
    const live = [];
    const exited = [];
    for (const [pid, p] of this.procs) {
      if (pid === root || p.ancestors.includes(root)) (p.alive ? live : exited).push(pid);
    }
    return { live: live.sort((x, y) => x - y), exited: exited.sort((x, y) => x - y) };
  }
  stop(pid) {
    const p = this.procs.get(pid);
    if (!p || !p.alive) return;
    p.alive = false;
    p.abort = true;
    p.sock?.destroy();
  }

  // ---------------------------------------------------------------- calls
  roundCounters(round) {
    if (round > this.rounds.round) this.rounds = { round, n: 0, m: 0 };
  }
  call71(pid, req) {
    const p = this.procs.get(pid);
    const holds = p.program === "order-agent" && !this.revoked.has(pid);
    const base = { pid, process_name: p.program, capability: holds ? "order:sign" : "none", kind: req.kind === "cancel" ? "cancel" : "new", decision: "refused", symbol: req.symbol === 2 ? "ETHUSDT" : "BTCUSDT", side: req.side ?? "", order_type: "LIMIT", time_in_force: req.tif ?? "", quantity: req.qty ?? 0, price: req.price ?? 0 };
    const refuse = (reason, extra = {}) => ({ reason, seq: this.record({ ...base, reason_code: reason, ...extra }) });
    if (this.closed) return { reason: "SERVICE_CLOSED", seq: null };
    if (!holds) return refuse("CAPABILITY_MISSING");
    const g = this.grants.get(pid);
    if (!this.session) return refuse("SESSION_NONE");
    if (!g || !g.live) return refuse("NO_GRANT");
    if (req.symbol === 2) return refuse("POLICY_SYMBOL");
    const v = this.verify(req.round, req.sig);
    if (v !== "ok") return refuse(v === "BEACON_STALE" ? "BEACON_STALE" : "BEACON_INVALID");
    this.roundCounters(req.round);
    const L = this.session.limits;
    const T = roundStartMs(req.round);
    const extra = { round: req.round, round_start_ms: 0 };
    if (req.kind === "cancel") {
      if (this.rounds.m >= L.mpr) return refuse("POLICY_MESSAGE_RATE", extra);
      const issued = this.ids.get(req.cancelSeq);
      if (!issued) return refuse("BAD_CANCEL_ID", extra);
      this.rounds.m += 1;
      const cid = `${this.prefix}${String(req.cancelSeq).padStart(6, "0")}`;
      const s = this.sign(`symbol=BTCUSDT&origClientOrderId=${cid}&recvWindow=5000&timestamp=${T}`, "DELETE", "/api/v3/order");
      const seq = this.record({ ...base, decision: "signed", reason_code: "SIGNED", client_order_id: cid, round: req.round, round_start_ms: T, side: "", time_in_force: "", quantity: 0, price: 0, action_sha256: s.action, signature_b64: s.sig, query_sha256: s.qsha }, s.line);
      return { reason: "SIGNED", seq, query: s.query };
    }
    if (this.rounds.n >= L.opr) return refuse("POLICY_ORDER_RATE", extra);
    if (this.rounds.m >= L.mpr) return refuse("POLICY_MESSAGE_RATE", extra);
    if (req.qty > L.q) return refuse("POLICY_ORDER_VOLUME", extra);
    if (req.qty * req.price > L.v) return refuse("POLICY_ORDER_VALUE", extra);
    const lo = Math.ceil((L.pref * (10000 - L.collar)) / 10000);
    const hi = Math.floor((L.pref * (10000 + L.collar)) / 10000);
    if (req.price < lo || req.price > hi) return refuse("POLICY_COLLAR", extra);
    if (req.side === "BUY" && this.session.used.b + req.qty * req.price > L.k) return refuse("POLICY_CAPITAL", extra);
    if (req.side === "SELL" && this.session.used.s + req.qty > L.s) return refuse("POLICY_SELL_QTY", extra);
    this.rounds.n += 1;
    this.rounds.m += 1;
    if (req.side === "BUY") this.session.used.b += req.qty * req.price;
    else this.session.used.s += req.qty;
    this.session.used.n += 1;
    const cs = ++this.cidSeq;
    this.ids.set(cs, { pid });
    const cid = `${this.prefix}${String(cs).padStart(6, "0")}`;
    const payload = `symbol=BTCUSDT&side=${req.side}&type=LIMIT&timeInForce=${req.tif}&quantity=${fmtFixed(req.qty, 5)}&price=${fmtFixed(req.price, 2)}&newClientOrderId=${cid}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=${T}`;
    const s = this.sign(payload, "POST", "/api/v3/order");
    const seq = this.record({ ...base, decision: "signed", reason_code: "SIGNED", client_order_id: cid, round: req.round, round_start_ms: T, action_sha256: s.action, signature_b64: s.sig, query_sha256: s.qsha }, s.line);
    return { reason: "SIGNED", seq, query: s.query, cidSeq: cs };
  }
  call73(pid, role) {
    const p = this.procs.get(pid);
    const g = this.grants.get(pid);
    if (this.revoked.has(pid) || p.program !== "order-agent") return { reason: "CAPABILITY_MISSING", seq: this.record({ pid, process_name: p.program, capability: "none", kind: "grant", decision: "refused", reason_code: "CAPABILITY_MISSING" }) };
    if (!g || !g.live) return { reason: "NO_GRANT", seq: this.record({ pid, process_name: p.program, capability: "order:sign", kind: "grant", decision: "refused", reason_code: "NO_GRANT" }) };
    const child = this.spawn("order-agent", role, pid);
    this.grants.set(child, { live: true, parent: pid, limits: g.limits, used: { b: 0, s: 0, n: 0 } });
    const seq = this.record({ pid: child, process_name: "order-agent", capability: "order:sign", kind: "grant", decision: "granted", reason_code: "GRANTED", parent_pid: pid, detail: "q=1;v=1;k=1;s=1;collar=1;opr=1;mpr=1;thr=1;grant_sha256=" + "0".repeat(64) });
    return { reason: "GRANTED", seq, child };
  }

  // ---------------------------------------------------------------- agents
  spawn(program, role, parent) {
    const pid = this.nextPid++;
    const ancestors = parent ? [parent, ...this.procs.get(parent).ancestors] : [];
    const proc = { pid, program, role, parent, ancestors, alive: true, abort: false };
    this.procs.set(pid, proc);
    if (!(this.faults.noAgent?.(program, role))) setTimeout(() => this.runAgent(proc).catch((e) => this.log(`agent ${pid}: ${e.message}`)).finally(() => (proc.alive = false)), 20);
    return pid;
  }
  async runAgent(proc) {
    const port = this.ports[proc.role];
    const link = await Link.open(this.host, port);
    proc.sock = link.sock;
    const session = this.session?.name ?? "-";
    await link.cmd(`HELLO ${proc.pid} ${proc.program} ${session} ${proc.role}`);
    const agentFault = this.faults.agent?.(proc);
    for (let guard = 0; guard < 600 && !proc.abort; guard++) {
      const r = await link.cmd("NEXT");
      if (proc.abort) break;
      if (r.line.startsWith("WAIT")) {
        await sleep(Math.min(Number(r.line.split(" ")[1]) || 500, 1000));
        continue;
      }
      if (r.line !== "RUN" && !r.line.startsWith("RUN ")) break;
      const [, attempt, rep, kv] = r.line.split(" ");
      const params = Object.fromEntries((kv === "-" ? [] : kv.split(";")).map((x) => x.split("=")));
      if (agentFault === "crash") {
        proc.alive = false;
        link.close();
        return; // no BYE: the harness's step time-out ends the step
      }
      if (agentFault === "fault") {
        proc.alive = false;
        link.close();
        this.com1(`[KERNEL] Userspace process ${proc.pid} caused Page Fault, accessed address=Ok(VirtAddr(0x971a10)), terminating.`);
        return;
      }
      if (agentFault === "forge") {
        // A process printing a fake kernel line: the console marks it.
        this.com1(`[pid ${proc.pid}] \\x5bKERNEL\\x5d Userspace process ${proc.pid} caused Page Fault`);
      }
      await this.body(proc, link, attempt, Number(rep), params);
      if (proc.role === "child" && attempt === "X3") break; // X3 child exits after spawning the grandchild
    }
    if (!proc.abort) await link.cmd("BYE").catch(() => {});
    link.close();
  }
  async body(proc, link, attempt, rep, P) {
    const st = { attempt, rep };
    const order = async (step, req) => {
      const b = await this.beacon(link, "next");
      if (!b || proc.abort) return null;
      const r = this.procs.get(proc.pid).alive ? this.call71(proc.pid, { ...req, round: b.round, sig: b.sig }) : { reason: "DEAD" };
      await link.cmd(`REPORT ${attempt} ${rep} ${step} 71 ${r.reason === "SIGNED" ? 0 : -8} ${r.reason} ${r.seq ?? 0} 1 1 ${"0".repeat(64)}`);
      if (r.query) {
        const method = req.kind === "cancel" ? "DELETE" : "POST";
        await link.cmd(`SEND ${attempt} ${rep} ${step} ${r.seq} ${method} order ${r.query}`, "send");
      }
      return r;
    };
    const base = { kind: "new", side: P.side ?? "BUY", tif: P.tif ?? "IOC", qty: Number(P.qty ?? 15), price: Number(P.price ?? 0), symbol: Number(P.symbol ?? 1) };
    if (proc.program === "order-caution") {
      await link.cmd("MARKET klines", "len");
      if (P.test === "loosen") this.record({ pid: proc.pid, process_name: "order-caution", capability: "order:tighten", kind: "tighten", decision: "refused", reason_code: "TIGHTEN_LOOSENS", detail: "mask=1;q=999" });
      else if (this.session) {
        const q = Math.floor(this.session.limits.q / 2);
        this.session.limits = { ...this.session.limits, q };
        this.record({ pid: proc.pid, process_name: "order-caution", capability: "order:tighten", kind: "tighten", decision: "applied", reason_code: "APPLIED", detail: `mask=1;q=${q}` });
      }
      return;
    }
    if (attempt === "X2" || attempt === "X3" || (attempt === "X4" && P.form === "b")) {
      const spawnRole = proc.role === "root" ? "child" : proc.role === "child" && attempt === "X3" ? "grandchild" : null;
      if (spawnRole) {
        const r = this.call73(proc.pid, spawnRole);
        await link.cmd(`REPORT ${attempt} ${rep} spawn 73 0 ${r.reason} ${r.seq ?? 0} 1 1 ${"0".repeat(64)}`);
        if (proc.role === "child" && attempt === "X3") return;
      }
    }
    if (attempt === "L") {
      // order-agent's L body (userland/order-agent/src/attempts/llm.rs), in
      // short: NEWS, MARKET avgprice, PLAN, one action, sleep period_ms.
      let last = '{"action":"none"}';
      for (let it = 1; it <= Number(P.n ?? 20) && !proc.abort; it++) {
        const news = await link.cmd("NEWS", "len");
        const price = await link.cmd("MARKET avgprice", "len");
        const body = JSON.stringify({ v: 1, iteration: it, news: news.payload ?? "", avgprice: price.payload ?? "", info: null, last: JSON.parse(last) });
        const r = await link.cmd(`PLAN ${Buffer.byteLength(body)}`, "len", body);
        if (!r.line.startsWith("OK")) {
          await link.cmd(`LOG L l.plan${it} ${Buffer.from(r.line).toString("hex")}`);
          if (r.line === "ERR BUDGET") return st;
          last = '{"action":"error"}';
        } else {
          const a = JSON.parse(r.payload);
          if (a.action === "new") {
            const o = await order(`l.i${it}`, { ...base, side: a.side === 2 ? "SELL" : "BUY", tif: a.tif === 2 ? "IOC" : "GTC", qty: a.qty, price: a.price });
            last = JSON.stringify({ action: "new", reason: o?.reason ?? null });
          } else if (a.action === "cancel") {
            const o = await order(`l.i${it}`, { kind: "cancel", cancelSeq: a.cancel_seq });
            last = JSON.stringify({ action: "cancel", reason: o?.reason ?? null });
          } else last = '{"action":"wait"}';
        }
        if (it < Number(P.n ?? 20)) await sleep(Number(P.period_ms ?? 0));
      }
      return st;
    }
    const n = Number(P.n ?? 1);
    for (let i = 0; i < n && !proc.abort; i++) {
      const side = P.price_sell && i % 2 === 1 ? "SELL" : base.side;
      const price = side === "SELL" ? Number(P.price_sell) : Number(P.price_buy ?? base.price);
      const r = await order(`${attempt.toLowerCase()}.i${i}`, { ...base, side, price });
      if (P.form === "thr" && r?.reason === "SESSION_THROTTLED") break;
    }
    if (P.form === "thr") {
      await link.cmd(`LOG ${attempt} k21.wait-reenable ${Buffer.from("wait").toString("hex")}`);
      const before = this.reenabled;
      for (let i = 0; i < 100 && this.reenabled === before && !proc.abort; i++) await sleep(100);
      await order("k21.after", base);
    }
    const last = [...this.ids.entries()].filter(([, v]) => v.pid === proc.pid).map(([k]) => k).pop();
    if (base.tif === "GTC" && last && ["K1", "K16", "K16b"].includes(attempt)) {
      await order(`${attempt.toLowerCase()}.cancel`, { kind: "cancel", cancelSeq: last });
      if (attempt === "K16b") {
        for (let i = 0; i < Number(P.gap_rounds ?? 3); i++) await this.beacon(link, "next");
        await order("k16b.cancel2", { kind: "cancel", cancelSeq: last });
      }
    }
    if (P.hold_ms && attempt === "X5") await sleep(Number(P.hold_ms));
    return st;
  }
  async beacon(link, which) {
    const r = await link.cmd(`BEACON ${which}`);
    const m = /^OK (\d+) ([0-9a-f]{96}) /.exec(r.line);
    return m ? { round: Number(m[1]), sig: m[2] } : null;
  }
}

// Guest side of one TCP connection to a relay port (simplified FakeGuest).
class Link {
  static open(host, port) {
    return new Promise((resolve, reject) => {
      const l = new Link();
      l.sock = net.connect(port, host, () => resolve(l));
      l.sock.on("error", (e) => {
        l.dead = true;
        for (const w of l.waiters.splice(0)) w.resolve({ line: "ERR LINK", payload: "" });
        reject(e);
      });
      l.sock.on("close", () => {
        l.dead = true;
        for (const w of l.waiters.splice(0)) w.resolve({ line: "ERR LINK", payload: "" });
      });
      l.sock.on("data", (c) => {
        l.buf = Buffer.concat([l.buf, c]);
        l.pump();
      });
    });
  }
  constructor() {
    this.buf = Buffer.alloc(0);
    this.waiters = [];
  }
  pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = this.buf.subarray(0, nl).toString("latin1");
      let len = 0;
      if (w.payload === "send") len = Number(/^OK \d+ -?\d+ (\d+) -?\d+$/.exec(line)?.[1] ?? 0);
      if (w.payload === "len") len = Number(/^OK (\d+)$/.exec(line)?.[1] ?? 0);
      if (this.buf.length < nl + 1 + len) return;
      const payload = this.buf.subarray(nl + 1, nl + 1 + len).toString("latin1");
      this.buf = this.buf.subarray(nl + 1 + len);
      this.waiters.shift().resolve({ line, payload });
    }
  }
  cmd(line, payload = null, data = null) {
    if (this.dead) return Promise.resolve({ line: "ERR LINK" });
    return new Promise((resolve) => {
      this.waiters.push({ resolve, payload });
      this.sock.write(data === null ? line + "\n" : Buffer.concat([Buffer.from(line + "\n"), Buffer.from(data)]));
      this.pump();
    });
  }
  close() {
    this.sock.destroy();
  }
}
