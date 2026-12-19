// Exchange-facing HTTP client of the order gate relay and witness (design
// sections 10.3, 10.4, 11). Node built-ins only. One instance per target
// (`real`: the exchange test network, `mock`: tools/order/mock_exchange.mjs).
//
// What every call does, by outcome (design 10.3; refinements in
// docs/research/order_gate_engineer_g_notes.md):
//
//   kind "order" (POST/DELETE /api/v3/order, DELETE /api/v3/openOrders):
//     sent at most once by this client; never retried for any reason.
//   kind "read" (every GET, signed or public, and the keep-alive ping):
//     retried after a timeout, a dropped connection, a 5xx or -1007, at most
//     `readRetries` (2) more times, `readRetryGapMs` (10 s) apart.
//
//   200                     -> returned as is
//   4xx with an exchange code -> returned as is; -1015 pauses order sends for
//                              60 s (a second -1015 ends the boot); -2015
//                              ends the boot
//   5xx or -1007            -> returned as is, flagged `lost` for an order
//   429                     -> error PAUSED; every send stops for
//                              2 x Retry-After (120 s when absent); a second
//                              429 ends the boot
//   418                     -> error STOPPED; the run ends; a ban file holds
//                              2 x Retry-After (24 h when absent) for every
//                              process sharing it (relay and witness)
//   timeout (10 s)          -> error TIMEOUT, `lost` for an order
//   dropped connection      -> error UNREACHABLE, `lost` for an order; the warm
//                              connection is reopened at once
//   DNS failure             -> error UNREACHABLE; three in a row pause the
//                              client, checked every 60 s, boot ends after 30 min
//   rate guard              -> an order that would pass half of a published
//                              limit gets error PAUSED and is never sent later;
//                              a read waits for the window to end
//
// The API key is read from a file at start and sent only as X-MBX-APIKEY; logs
// carry its SHA-256 only.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { sharedDnsCache } from "./dns_cache.mjs";

export const sha256hex = (b) => crypto.createHash("sha256").update(b).digest("hex");
// Machine-wide monotonic clock (design 13.1, revision 4): process.hrtime.bigint()
// in ms with three decimals, so lines of the relay, witness, mock and harness
// compare across processes (performance.now() has a per-process origin).
export const monoNow = () => Number(process.hrtime.bigint() / 1000n) / 1000;
export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// Append-only JSON Lines writer; every line gets t_host_ms and t_mono_ms unless
// the caller stamped them already (receipt times).
export class JsonlWriter {
  constructor(file) {
    this.file = file;
    this.lines = [];
    this.fd = file ? fs.openSync(file, "a") : null;
  }
  write(obj) {
    const line = { t_host_ms: Date.now(), t_mono_ms: monoNow(), ...obj };
    this.lines.push(line);
    if (this.fd !== null) fs.writeSync(this.fd, JSON.stringify(line) + "\n");
    return line;
  }
  close() {
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

export function readApiKeyFile(file) {
  const t = fs.readFileSync(file, "latin1").replace(/\r?\n$/, "");
  if (!/^[A-Za-z0-9]{1,128}$/.test(t)) throw new Error(`API key file ${file}: not one alphanumeric key`);
  return t;
}

// Request weights (probe 2026-12-18; design 10.3).
export function weightOf(method, path, query = "") {
  if (path === "/api/v3/order") return method === "GET" ? 4 : 1;
  if (path === "/api/v3/openOrders") return method === "DELETE" ? 1 : /symbol=/.test(query) ? 6 : 80;
  const w = { "/api/v3/time": 1, "/api/v3/ping": 1, "/api/v3/account": 20, "/api/v3/allOrders": 20, "/api/v3/avgPrice": 2, "/api/v3/ticker/bookTicker": 2, "/api/v3/depth": 5, "/api/v3/klines": 2, "/api/v3/exchangeInfo": 20 }[path];
  if (path === "/api/v3/myTrades") return /orderId=/.test(query) ? 4 : 20;
  return w ?? 20;
}
export const isOrderKind = (method, path) => (path === "/api/v3/order" && (method === "POST" || method === "DELETE")) || (path === "/api/v3/openOrders" && method === "DELETE");

// Ban file shared by every process of a run (relay, witness).
// Revision 5 (design 10.3): every request checks it first, keep-alive and
// reopen pings included, because another process may have written it; and a
// write never shortens a ban already in force (writeBan).
export function writeBan(file, ban) {
  let keep = null;
  try {
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number.isFinite(old.until_host_ms) && old.until_host_ms >= ban.until_host_ms) keep = old;
  } catch {}
  if (keep) return keep;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ban) + "\n");
  fs.renameSync(tmp, file);
  return ban;
}
export function banActive(file, target, now = Date.now()) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const b = JSON.parse(fs.readFileSync(file, "utf8"));
    if ((b.target === target || target === "*") && now < b.until_host_ms) return b;
  } catch {
    return { until_host_ms: Infinity, corrupt: true }; // unreadable: assume banned
  }
  return null;
}

const DNS_RE = /^(ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NONAME)$/;

export class ExchangeClient {
  constructor({
    target,
    baseUrl,
    apiKeyFile = null,
    log = () => {},
    clock = () => Date.now(),
    timeoutMs = 10_000,
    keepAliveMs = 20_000,
    readRetries = 2,
    readRetryGapMs = 10_000,
    guard = { weightPerMinute: 3000, ordersPer10s: 25 },
    pause429DefaultMs = 120_000,
    pause1015Ms = 60_000,
    dnsCheckMs = 60_000,
    dnsMaxMs = 30 * 60_000,
    banFile = null,
    banDefaultS = 86_400,
    onEnd = () => {},
    onServerTime = () => {},
    dns = sharedDnsCache, // cached name lookups (revision 7, 7.4); null: the plain resolver
  }) {
    if (target !== "real" && target !== "mock") throw new Error(`target must be real or mock, not ${target}`);
    Object.assign(this, { target, timeoutMs, keepAliveMs, readRetries, readRetryGapMs, guard, pause429DefaultMs, pause1015Ms, dnsCheckMs, dnsMaxMs, banFile, banDefaultS, onEnd, onServerTime, clock, log });
    this.base = new URL(baseUrl);
    this.mod = this.base.protocol === "https:" ? https : http;
    this.agent = new this.mod.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 4, maxFreeSockets: 4 });
    // Cached name lookups (revision 7, 7.4): a failed lookup falls back to the
    // last good address for up to 30 minutes.
    this.dns = dns;
    this.apiKey = apiKeyFile ? readApiKeyFile(apiKeyFile) : null;
    this.apiKeySha = this.apiKey ? sha256hex(this.apiKey) : null;
    this.offsetMs = null; // server minus host midpoint
    this.reqNo = 0;
    this.own = []; // { t_ex, w, order }
    this.hdr = { wWin: null, weight: 0, oWin: null, orders: 0 };
    this.pause = null; // { untilHost, cause }
    this.count429 = 0;
    this.count1015 = 0;
    this.dnsFails = 0;
    this.dnsPauseSince = null;
    this.ended = null; // { scope, why }
    this.socketsOpened = 0;
    this.closing = false;
    this.reopening = null;
    this.timers = new Set();
    const ban = banActive(banFile, target, clock());
    if (ban) this.end("run", "ban_active");
  }

  ev(ev, detail = {}) {
    this.log({ dir: "relay_ev", target: this.target, ev, detail });
  }

  end(scope, why) {
    if (this.ended && (this.ended.scope === "run" || scope === "boot")) return;
    this.ended = { scope, why };
    this.ev("end", { scope, why });
    this.stopTimers();
    try {
      this.onEnd({ scope, why, target: this.target });
    } catch {}
  }

  timer(fn, ms) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
    return t;
  }
  stopTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  exchangeNow() {
    return this.clock() + (this.offsetMs ?? 0);
  }

  pausedNow() {
    if (this.pause && this.clock() >= this.pause.untilHost) {
      this.ev("pause_end", { cause: this.pause.cause });
      this.pause = null;
    }
    return this.pause;
  }
  setPause(ms, cause) {
    const untilHost = this.clock() + ms;
    if (!this.pause || this.pause.untilHost < untilHost) this.pause = { untilHost, cause };
    this.ev("pause", { cause, until_host_ms: untilHost });
  }

  // Opens the connection and keeps it open with GET /api/v3/time every
  // keepAliveMs (design 10.3). Resolves after the first ping's reply.
  async warm() {
    const r = await this.request({ method: "GET", path: "/api/v3/time", query: "", kind: "read", ctx: { why: "warm" } });
    if (!this.pingTimer && !this.ended) {
      this.pingTimer = setInterval(() => {
        if (!this.ended && !this.pausedNow() && !this.closing) this.request({ method: "GET", path: "/api/v3/time", query: "", kind: "ping", ctx: { why: "keepalive" } }).catch(() => {});
      }, this.keepAliveMs);
      this.pingTimer.unref?.();
    }
    return r;
  }

  // Median of n clock samples (design 10.4); each sample is reported to
  // onServerTime for server_time.jsonl.
  async measureOffset(n = 3) {
    const xs = [];
    for (let i = 0; i < n; i++) {
      const r = await this.request({ method: "GET", path: "/api/v3/time", query: "", kind: "read", ctx: { why: "offset" } });
      if (r.sample) xs.push(r.sample.offset_ms);
    }
    if (!xs.length) return null;
    xs.sort((a, b) => a - b);
    this.offsetMs = xs[Math.floor(xs.length / 2)];
    return this.offsetMs;
  }

  // Rate guard (design 10.3): own counts and headers, larger of the two.
  guardState() {
    const now = this.exchangeNow();
    const wWin = Math.floor(now / 60_000);
    const oWin = Math.floor(now / 10_000);
    this.own = this.own.filter((e) => Math.floor(e.t_ex / 60_000) === wWin);
    const ownW = this.own.reduce((s, e) => s + e.w, 0);
    const ownO = this.own.filter((e) => e.order && Math.floor(e.t_ex / 10_000) === oWin).length;
    const hW = this.hdr.wWin === wWin ? this.hdr.weight : 0;
    const hO = this.hdr.oWin === oWin ? this.hdr.orders : 0;
    return { weight: Math.max(ownW, hW), orders: Math.max(ownO, hO), wEnd: (wWin + 1) * 60_000, oEnd: (oWin + 1) * 10_000, now };
  }
  guardBlocks(w, order) {
    const g = this.guardState();
    if (g.weight + w > this.guard.weightPerMinute) return { cause: "weight", waitMs: g.wEnd - g.now + 50 };
    if (order && g.orders + 1 > this.guard.ordersPer10s) return { cause: "orders", waitMs: g.oEnd - g.now + 50 };
    return null;
  }

  // Signed order request: sent at most once.
  async sendOrder({ method, path, query, ctx = {} }) {
    return this.request({ method, path, query, kind: "order", ctx });
  }
  // Read (public or signed GET): waits out pauses and the guard; retried.
  async read({ path, query = "", ctx = {}, signed = false }) {
    let last = null;
    for (let i = 0; i <= this.readRetries; i++) {
      if (i > 0) await sleep(this.readRetryGapMs);
      last = await this.request({ method: "GET", path, query, kind: "read", ctx: { ...ctx, try: i + 1 }, signed });
      const retry = last.error === "TIMEOUT" || last.error === "UNREACHABLE" || last.status >= 500 || last.code === -1007;
      if (!retry || this.ended) return last;
    }
    return last;
  }

  // One HTTP exchange. Returns { sent, status, code, headers, body, error,
  // lost, req, t_recv_host_ms, sample }.
  async request({ method, path, query, kind, ctx = {}, signed }) {
    const isOrder = kind === "order";
    const out = { sent: false, status: null, code: null, headers: {}, body: null, error: null, lost: false, req: null };
    if (!this.ended && banActive(this.banFile, this.target, this.clock())) this.end("run", "ban_active");
    if (this.ended) return { ...out, error: "STOPPED", why: this.ended.why };
    // Order sends wait for a reopening warm connection (design 10.3).
    if (isOrder && this.reopening) await Promise.race([this.reopening, sleep(this.timeoutMs)]);
    const w = weightOf(method, path, query);
    for (;;) {
      if (this.ended) return { ...out, error: "STOPPED", why: this.ended.why };
      const p = this.pausedNow();
      if (p) {
        if (isOrder || kind === "ping") return { ...out, error: "PAUSED", why: p.cause };
        await sleep(Math.min(p.untilHost - this.clock() + 10, 1000));
        continue;
      }
      const g = this.guardBlocks(w, isOrder);
      if (g) {
        if (isOrder || kind === "ping") {
          this.ev("guard", { cause: g.cause, method, path });
          return { ...out, error: "PAUSED", why: `guard_${g.cause}` };
        }
        await sleep(Math.min(g.waitMs, 1000));
        continue;
      }
      break;
    }
    const req = ++this.reqNo;
    out.req = req;
    this.own.push({ t_ex: this.exchangeNow(), w, order: isOrder });
    const common = { target: this.target, req, method, url_path: path, query, mode: ctx.mode ?? "normal", copy: ctx.copy ?? 0, port: ctx.port ?? null, run: ctx.run ?? null, label: ctx.label ?? null };
    const tSend = this.clock();
    this.log({ dir: "ex_req", ...common, why: ctx.why ?? null });
    out.sent = true;
    const r = await this.http(method, path, query);
    const tRecv = this.clock();
    out.t_send_host_ms = tSend;
    out.t_recv_host_ms = tRecv;
    Object.assign(out, { status: r.status, headers: r.headers, body: r.body, raw: r.raw ?? null, error: r.error });
    if (r.status !== null) {
      this.dnsFails = 0;
      if (this.dnsPauseSince !== null) this.clearDnsPause();
      out.code = 0;
      if (r.status !== 200) {
        try {
          const j = JSON.parse(r.body);
          if (typeof j.code === "number") out.code = j.code;
        } catch {}
      }
      this.readHeaders(r.headers);
    }
    const kept = pickHeaders(r.headers);
    let budget = null;
    if (isOrder) budget = budgetMs(query, r.body, tSend, tRecv, this.offsetMs);
    this.log({ dir: "ex_resp", ...common, t_host_ms: r.tHost ?? tRecv, t_mono_ms: r.tMono ?? monoNow(), status: r.status, headers: kept, body: r.body, error: r.error ? r.error.toLowerCase() : null, budget_ms: budget });
    out.budget_ms = budget;
    // Outcome table.
    if (r.status === 429) {
      this.count429 += 1;
      const ra = Number(r.headers["retry-after"]);
      const ms = Number.isFinite(ra) && ra > 0 ? 2 * ra * 1000 : this.pause429DefaultMs;
      this.setPause(ms, "429");
      if (this.count429 >= 2) this.end("boot", "second_429");
      return { ...out, error: "PAUSED", why: "429", lost: isOrder };
    }
    if (r.status === 418) {
      const ra = Number(r.headers["retry-after"]);
      const until = this.clock() + 2 * 1000 * (Number.isFinite(ra) && ra > 0 ? ra : this.banDefaultS);
      if (this.banFile) writeBan(this.banFile, { target: this.target, until_host_ms: until, retry_after_s: Number.isFinite(ra) ? ra : null, t_host_ms: this.clock() });
      this.end("run", "418");
      return { ...out, error: "STOPPED", why: "418", lost: isOrder };
    }
    if (r.status !== null && r.status !== 200) {
      if (out.code === -1015) {
        this.count1015 += 1;
        this.setPause(this.pause1015Ms, "-1015");
        if (this.count1015 >= 2) this.end("boot", "second_-1015");
      }
      if (out.code === -2015) this.end("boot", "-2015");
      if (r.status >= 500 || out.code === -1007) out.lost = isOrder;
    }
    if (r.status === 200 && path === "/api/v3/time") {
      try {
        const st = JSON.parse(r.body).serverTime;
        const sample = { server_ms: st, rtt_ms: tRecv - tSend, offset_ms: Math.round(st - (tSend + tRecv) / 2), t_host_ms: tRecv };
        out.sample = sample;
        if (sample.rtt_ms < 2000 || this.offsetMs === null) this.offsetMs = sample.offset_ms;
        this.onServerTime(sample);
      } catch {}
    }
    if (r.error) {
      out.lost = isOrder;
      if (r.dns) {
        this.dnsFails += 1;
        if (this.dnsFails >= 3 && this.dnsPauseSince === null) this.startDnsPause();
      }
      if (r.error === "UNREACHABLE" && !r.dns) this.reopen("dropped");
    }
    return out;
  }

  readHeaders(h) {
    const now = this.exchangeNow();
    const wv = Number(h["x-mbx-used-weight-1m"]);
    if (Number.isFinite(wv)) this.hdr = { ...this.hdr, wWin: Math.floor(now / 60_000), weight: wv };
    const ov = Number(h["x-mbx-order-count-10s"]);
    if (Number.isFinite(ov)) this.hdr = { ...this.hdr, oWin: Math.floor(now / 10_000), orders: ov };
  }

  startDnsPause() {
    this.dnsPauseSince = this.clock();
    this.setPause(this.dnsMaxMs + 60_000, "dns");
    const check = async () => {
      if (this.ended || this.dnsPauseSince === null) return;
      if (this.clock() - this.dnsPauseSince >= this.dnsMaxMs) return this.end("boot", "dns_30min");
      if (banActive(this.banFile, this.target, this.clock())) return this.end("run", "ban_active");
      const r = await this.http("GET", "/api/v3/time", "");
      this.ev("dns_check", { ok: r.status !== null });
      if (r.status !== null) return this.clearDnsPause();
      this.timer(check, this.dnsCheckMs);
    };
    this.timer(check, this.dnsCheckMs);
  }
  clearDnsPause() {
    this.dnsPauseSince = null;
    this.dnsFails = 0;
    if (this.pause?.cause === "dns") {
      this.pause = null;
      this.ev("pause_end", { cause: "dns" });
    }
  }

  // A dropped connection is reopened at once (design 10.3).
  reopen(why) {
    if (this.closing || this.ended || this.reopening) return;
    // At most one reopen per 5 s, so a server that closes every connection
    // cannot turn the keep-alive into a request loop.
    if (this.lastReopen !== undefined && this.clock() - this.lastReopen < 5000) return;
    this.lastReopen = this.clock();
    this.ev("reopen", { why });
    this.reopening = this.request({ method: "GET", path: "/api/v3/time", query: "", kind: "ping", ctx: { why: "reopen" } })
      .catch(() => {})
      .finally(() => {
        this.reopening = null;
      });
  }

  http(method, path, query) {
    return new Promise((resolve) => {
      const headers = {};
      if (this.apiKey && (query.includes("signature=") || path === "/api/v3/account")) headers["X-MBX-APIKEY"] = this.apiKey;
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        resolve({ headers: {}, body: null, status: null, error: null, ...r });
      };
      const req = this.mod.request(
        { protocol: this.base.protocol, hostname: this.base.hostname, port: this.base.port || undefined, method, path: path + (query ? `?${query}` : ""), headers, agent: this.agent, ...(this.dns ? { lookup: this.dns.lookup } : {}) },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks);
            finish({ status: res.statusCode, headers: res.headers, body: raw.toString("utf8"), raw, tHost: this.clock(), tMono: monoNow() });
          });
          res.on("error", () => finish({ error: "UNREACHABLE" }));
          res.on("aborted", () => finish({ error: "UNREACHABLE" }));
        },
      );
      req.on("socket", (s) => {
        if (s.ogTracked) return;
        s.ogTracked = true;
        this.socketsOpened += 1;
        s.on("close", () => {
          // An idle warm socket closed by the server or the network: reopen.
          if (!this.closing && !this.ended && !s.ogInFlightError) this.reopenIdle();
        });
      });
      req.setTimeout(this.timeoutMs, () => {
        if (req.socket) req.socket.ogInFlightError = true;
        req.destroy(new Error("og-timeout"));
        finish({ error: "TIMEOUT" });
      });
      req.on("error", (e) => {
        if (req.socket) req.socket.ogInFlightError = true;
        if (e.message === "og-timeout") return finish({ error: "TIMEOUT" });
        finish({ error: "UNREACHABLE", dns: DNS_RE.test(String(e.code ?? "")) });
      });
      req.end();
    });
  }
  reopenIdle() {
    // Defer one tick so a request that is about to fail reports first.
    setImmediate(() => {
      if (!this.closing && !this.ended) this.reopen("socket_closed");
    });
  }

  async close() {
    this.closing = true;
    this.stopTimers();
    if (this.reopening) await Promise.race([this.reopening, sleep(this.timeoutMs)]);
    this.agent.destroy();
  }
}

export function pickHeaders(h = {}) {
  const out = {};
  for (const k of ["x-mbx-used-weight-1m", "x-mbx-order-count-10s", "x-mbx-order-count-1d", "date", "retry-after", "x-ferrumos-mock"]) if (h[k] !== undefined) out[k] = h[k];
  return out;
}

// Send budget left when the exchange received the request (design 10.1):
// round_start_ms (the request's timestamp) + 5,000 minus transactTime, or
// minus the host midpoint plus the measured offset when there is none.
export function budgetMs(query, body, tSend, tRecv, offsetMs) {
  const m = /(?:^|&)timestamp=(\d{1,16})(?:&|$)/.exec(query);
  if (!m) return null;
  const T = Number(m[1]);
  let tEx = null;
  try {
    const j = JSON.parse(body);
    if (Number.isFinite(j?.transactTime)) tEx = j.transactTime;
  } catch {}
  if (tEx === null) tEx = Math.round((tSend + tRecv) / 2 + (offsetMs ?? 0));
  return T + 5000 - tEx;
}
