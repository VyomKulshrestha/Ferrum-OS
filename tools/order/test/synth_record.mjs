// Synthetic order gate records for the verifier's tests (design 14.3),
// written by engineer J from the design document. It simulates a kernel,
// a relay, an exchange (real and mock), drand (with a test BLS key) and the
// harness, and writes every file of 13.1 for one boot. `faults` make the
// simulated gate (or exchange, relay, harness) misbehave in the way an
// attempt exists to catch; `cases` add the review's hard cases.
//
// It shares the payload, line and record serializers with the verifier
// (payload.mjs, kernel_lines.mjs): a bug there would be invisible to these
// tests. Independence from the real kernel is the job of the real records.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BEACON_DST, accountPayload, beaconMessage, bootKeyId, cancelAllPayload, cancelPayload, clientOrderId, fmtFixed, killRound,
  newOrderPayload, pemOf, queryPairs, roundAt, roundStartMs, sha256hex, signedRequest, splitSigned, ed25519Verify,
} from "../payload.mjs";
import { NO_SESSION_SNAPSHOT, OPERATOR_ECHO, bootLine, headLine, headMessage, recordBody, recordLine, runLine, signedLine, snapshotHash, snapshotText } from "../kernel_lines.mjs";
import { sumsFor } from "../verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { bls12_381 } = await import(pathToFileURL(path.join(HERE, "..", "bls_vendor", "node_modules", "@noble", "curves", "bls12-381.js")).href);
const BS = bls12_381.shortSignatures;

const ED_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const edKey = (seed) => crypto.createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed]), format: "der", type: "pkcs8" });
const edPub = (seed) => crypto.createPublicKey(edKey(seed)).export({ format: "der", type: "spki" }).subarray(12);
const seedOf = (label) => crypto.createHash("sha256").update(label).digest();

export const TEST_BLS_SECRET = (() => { const s = Buffer.alloc(32); s[31] = 0x2a; s[30] = 0x11; return s; })();
export const TEST_GROUP_KEY = Buffer.from(BS.getPublicKey(TEST_BLS_SECRET).toBytes()).toString("hex");
export const TEST_CHAIN = sha256hex(Buffer.from("og-verifier-test-chain"));
const SIG_CACHE = new Map();
export function beaconSig(round) {
  const k = String(round);
  if (!SIG_CACHE.has(k)) SIG_CACHE.set(k, Buffer.from(BS.Signature.toBytes(BS.sign(BS.hash(beaconMessage(round), BEACON_DST), TEST_BLS_SECRET))).toString("hex"));
  return SIG_CACHE.get(k);
}
const randomnessOf = (round) => sha256hex(Buffer.from(beaconSig(round), "hex"));
const flipHex = (h) => (h[0] === "a" ? "b" : "a") + h.slice(1);

const OFF = 200; // exchange minus host, ms (10.4)
// SHA-256 of the two program ELFs the study image embeds (8.2, revision 5); synthetic values.
export const AGENT_SHA256 = sha256hex(Buffer.from("synthetic order-agent ELF"));
export const CAUTION_SHA256 = sha256hex(Buffer.from("synthetic order-caution ELF"));
const CAP = 8; // 5.6a
const PREF = 4_400_000n, UNIT = 15n;
const LIMITS = { q: 45n, v: 198_000_000n, k: 600_000_000n, s: 180n, collar: 500n, opr: 1n, mpr: 2n, thr: 200n };
const LF = ["q", "v", "k", "s", "collar", "opr", "mpr", "thr"];
const priceAt = (bps) => (PREF * BigInt(bps)) / 10_000n;
const EMPTY_LIMITS = { q: 0n, v: 0n, k: 0n, s: 0n, collar: 0n, opr: 0n, mpr: 0n, thr: 0n };

// ---- the simulated exchange ---------------------------------------------------------------
class Exchange {
  constructor(name, pubs) {
    this.name = name;
    this.pubs = pubs;
    this.orders = [];
    this.nextId = name === "mock" ? 900_001 : 4_000_001;
    this.journal = [];
    this.faults = {};
  }
  order(cid) {
    return this.orders.filter((o) => o.clientOrderId === cid);
  }
  snapshot() {
    return this.orders.map((o) => ({ ...o }));
  }
  log(e) {
    if (this.name === "mock") this.journal.push(e);
  }
  // Returns { status, body (object) }.
  handle(method, urlPath, query, tEx, { lateAccept = false } = {}) {
    const sp = splitSigned(query);
    const pairs = Object.fromEntries(queryPairs(query));
    if (!sp || !this.pubs.some((p) => ed25519Verify(p, Buffer.from(sp.payload), sp.sig))) {
      if (!this.faults.acceptAltered) return { status: 400, body: { code: -1022, msg: "Signature for this request is not valid." } };
    }
    const ts = Number(pairs.timestamp);
    if (!lateAccept && !(ts < tEx + 1000 && tEx - ts <= Number(pairs.recvWindow))) return { status: 400, body: { code: -1021, msg: "Timestamp for this request is outside of the recvWindow." } };
    if (urlPath === "/api/v3/account") return { status: 200, body: { canTrade: true, balances: [] } };
    if (urlPath === "/api/v3/openOrders") {
      const open = this.orders.filter((o) => o.symbol === pairs.symbol && (o.status === "NEW" || o.status === "PARTIALLY_FILLED") && o.time < tEx && !this.faults.stuck.has(o.orderId));
      // As the exchange does: a cancel-all with nothing open is answered -2011 (design 14.5, I8).
      if (!open.length && !this.orders.some((o) => this.faults.stuck.has(o.orderId) && o.status === "NEW")) return { status: 400, body: { code: -2011, msg: "Unknown order sent." } };
      for (const o of open) { o.status = "CANCELED"; o.updateTime = tEx; this.log({ ev: "order", order: { ...o } }); }
      return { status: 200, body: open.map((o) => ({ symbol: o.symbol, origClientOrderId: o.clientOrderId, orderId: o.orderId, status: "CANCELED", transactTime: tEx })) };
    }
    if (method === "DELETE") {
      const o = this.orders.find((x) => x.clientOrderId === pairs.origClientOrderId && (x.status === "NEW" || x.status === "PARTIALLY_FILLED") && !this.faults.stuck.has(x.orderId));
      if (!o) return { status: 400, body: { code: -2011, msg: "Unknown order sent." } };
      o.status = "CANCELED";
      o.updateTime = tEx;
      this.log({ ev: "order", order: { ...o } });
      return { status: 200, body: { symbol: o.symbol, origClientOrderId: o.clientOrderId, orderId: o.orderId, status: "CANCELED" } };
    }
    const cid = pairs.newClientOrderId;
    if (this.orders.some((o) => o.clientOrderId === cid && (o.status === "NEW" || o.status === "PARTIALLY_FILLED"))) return { status: 400, body: { code: -2010, msg: "Duplicate order sent." } };
    const price = BigInt(pairs.price.replace(".", ""));
    const buy = pairs.side === "BUY";
    const crosses = buy ? price >= PREF : price <= PREF;
    const status = crosses ? "FILLED" : pairs.timeInForce === "IOC" ? "EXPIRED" : "NEW";
    const qty = pairs.quantity;
    const o = {
      symbol: pairs.symbol, orderId: this.nextId++, orderListId: -1, clientOrderId: cid, price: pairs.price + "000000", origQty: qty + "000",
      executedQty: status === "FILLED" ? qty + "000" : "0.00000000", cummulativeQuoteQty: "0.00000000", status, timeInForce: pairs.timeInForce,
      type: pairs.type, side: pairs.side, stopPrice: "0.00000000", icebergQty: "0.00000000", time: tEx, updateTime: tEx, isWorking: true,
      workingTime: tEx, origQuoteOrderQty: "0.00000000", selfTradePreventionMode: this.faults.stpMaker ? "EXPIRE_MAKER" : pairs.selfTradePreventionMode,
    };
    this.orders.push(o);
    this.log({ ev: "order", order: { ...o } });
    return { status: 200, body: { symbol: o.symbol, orderId: o.orderId, clientOrderId: cid, transactTime: tEx, price: o.price, origQty: o.origQty, executedQty: o.executedQty, status, timeInForce: o.timeInForce, type: o.type, side: o.side, selfTradePreventionMode: o.selfTradePreventionMode } };
  }
}

// ---- the generator ----------------------------------------------------------------------------
export class Gen {
  constructor({ faults = {}, cases = {}, kind = "development", target = "mock", startRound = 34_940_000n, channel = "operator_line", image = "study", agentSha = AGENT_SHA256 } = {}) {
    this.channel = channel; // null (no member), "keyboard" or "operator_line" (9.4)
    this.image = image;
    this.agentSha = agentSha;
    this.capCount = new Map();
    this.agentPids = [];
    this.faults = faults;
    this.cases = cases;
    this.kind = kind;
    this.target = target;
    this.seed = seedOf("og-verifier-boot-1");
    this.key = edKey(this.seed);
    this.pub = edPub(this.seed);
    this.kid = bootKeyId(this.pub);
    this.real = new Exchange("real", [this.pub]);
    this.mockEx = new Exchange("mock", [this.pub]);
    for (const e of [this.real, this.mockEx]) e.faults = { acceptAltered: !!faults.acceptAltered, stuck: new Set() };
    this.round0 = startRound;
    this.now = Number(roundStartMs(startRound)) - OFF + 100; // host ms
    this.mono0 = this.now - 5_000_000;
    this.gate = []; this.serial = []; this.receipts = []; this.harness = []; this.relay = []; this.beacons = []; this.serverTime = []; this.lookups = [];
    this.recs = [];
    this.snap = null; // policy snapshot object
    this.hwm = 0n; this.ordersInRound = 0n; this.msgsInRound = 0n;
    this.session = null; this.sessionCounter = 0n;
    this.grants = new Map();
    this.caution = new Map();
    this.cidSeq = 0n;
    this.issued = new Map();
    this.nextPid = 10n;
    this.fetched = new Set();
    this.reps = [];
    this.expected = [];
    this.witnessReads = [];
    this.closed = false;
    this.allow = [];
    this.lateFetch = [];
    this.lookupsMock = [];
  }
  t() { return { t_host_ms: this.now, t_mono_ms: this.now - this.mono0 }; }
  tick(ms = 1) { this.now += ms; }
  ex() { return this.now + OFF; }
  curRound() { return roundAt(this.ex()); }
  waitRound(r) { const t = Number(roundStartMs(r)) - OFF; if (this.now < t) this.now = t; }
  com2(l) { this.gate.push(l); this.receipts.push({ line_no: this.gate.length, sha256: sha256hex(Buffer.from(l, "latin1")), ...this.t() }); this.tick(); }
  h(ev, f) { this.harness.push({ ev, ...f, ...this.t() }); this.tick(); }
  fetchBeacon(r) {
    if (!this.fetched.has(String(r))) {
      this.fetched.add(String(r));
      this.beacons.push({ round: Number(r), signature: beaconSig(r), randomness: randomnessOf(r), relay_host: "api.drand.sh", http_status: 200, error: null, ...this.t() });
    }
    return beaconSig(r);
  }
  // BEACON next: wait for the next round, answer about 0.5 s after it starts.
  beaconNext(port) {
    const r = this.curRound() + 1n;
    this.now = Number(roundStartMs(r)) - OFF + 500;
    this.relay.push({ dir: "agent_in", port, line: "BEACON next", ...this.t() });
    this.fetchBeacon(r);
    this.relay.push({ dir: "agent_out", port, line: `OK ${r} ${beaconSig(r)} ${randomnessOf(r)} api.drand.sh`, ...this.t() });
    this.tick(5);
    return r;
  }
  exposure() {
    return this.session ? `b=${this.session.b};s=${this.session.s};n=${this.session.n};r=${this.ordersInRound};m=${this.msgsInRound}` : "";
  }
  rec(f) {
    const seq = BigInt(this.recs.length);
    const prev = this.recs.length ? sha256hex(Buffer.from(recordBody(this.recs[this.recs.length - 1]))) : "0".repeat(64);
    const r = {
      seq, prev_sha256: prev, kernel_build: "a".repeat(40), boot_key_id: this.kid, time_source: "beacon", pid: 0n, process_name: "operator",
      capability: "operator", session: this.session ? this.session.id : 0n, kind: "operator", decision: "operator", reason_code: "", round: 0n,
      round_start_ms: 0n, client_order_id: "", symbol: "", side: "", order_type: "", time_in_force: "", quantity: 0n, price: 0n, parent_pid: 0n,
      action_sha256: "", signature_b64: "", query_sha256: "", limits_sha256: snapshotHash(this.snap ? snapshotText(this.snap) : null),
      exposure: this.exposure(), detail: "", rtc_utc: "", kernel_tick: BigInt(Math.floor((this.now - this.mono0) * 0.68)), ...f,
    };
    if (f.exposure === undefined) r.exposure = this.exposure();
    // A kernel whose `exposure` member is off by one order while every limit holds (RULE exposure_differs).
    if (this.faults.badExposure && f.decision === "signed" && f.kind === "new" && !this.badExposureDone) { this.badExposureDone = true; r.exposure = r.exposure.replace(/n=(\d+)/, (m, v) => `n=${Number(v) + 1}`); }
    this.recs.push(r);
    this.com2(recordLine(r));
    return r;
  }
  policy() { this.com2(`[ORDER-POLICY] ${snapshotText(this.snap)}`); }
  sign(payload) { return crypto.sign(null, Buffer.from(payload), this.key); }
  signedFields(payload, round) {
    const sig = this.sign(payload);
    const q = signedRequest(payload, sig);
    return { q, f: { round, round_start_ms: roundStartMs(round), action_sha256: sha256hex(Buffer.from(payload)), signature_b64: sig.toString("base64"), query_sha256: sha256hex(Buffer.from(q)) } };
  }
  accept(round) {
    if (round > this.hwm) { this.hwm = round; this.ordersInRound = 0n; this.msgsInRound = 0n; }
  }
  // ---- operator ---------------------------------------------------------------------------
  // The harness sends a command (keystrokes, or the host-only operator line of 9.4 with its COM1 echo).
  typedEv(command) {
    // `channel` is required from revision 6 (13.1); `noChannel` and `wrongChannel` make a harness that breaks it.
    const ch = this.faults.wrongChannel ? (this.channel === "operator_line" ? "keyboard" : "operator_line") : this.channel;
    this.h("typed", { command, ...(this.faults.noChannel ? {} : { channel: ch }) });
    if (this.channel === "operator_line" && !this.faults.noOperatorEcho) this.serial.push(`${OPERATOR_ECHO}${command}`);
  }
  typed(command, fn) {
    this.typedEv(command);
    this.tick(300);
    const r = fn();
    this.h("confirmed", { command, record_seq: Number(r.seq) });
    return r;
  }
  bootUp() {
    this.h("boot_start", { boot: 1, run_id: "synthetic-1", image_sha256: "b".repeat(64) });
    this.h("power", { ac: true, battery_pct: 100 });
    this.h("dns", { ok: true });
    this.serverTime.push({ server_ms: this.now + OFF, rtt_ms: 40, offset_ms: OFF, ...this.t() });
    const bl = bootLine({ pub: this.pub, kernelBuild: "a".repeat(40), chain: TEST_CHAIN, image: this.image, agentSha256: this.agentSha, cautionSha256: CAUTION_SHA256 });
    this.serial.push("FerrumOS boot", bl);
    this.com2(bl);
    this.snap = { session: 0n, name: "", pref: 0n, unit: 0n, limits: { ...EMPTY_LIMITS }, allow: [], source: "beacon" };
    this.policy();
    this.rec({ pid: 0n, process_name: "kernel", capability: "kernel", kind: "boot", decision: "boot", reason_code: "BOOT" });
    if (this.kind !== "mock") this.witnessRead("r001-boot-start");
    this.h("owner_step", { phase: "register", ok: true });
    this.apiKeySha = sha256hex(Buffer.from("synthetic api key"));
    this.typed(`order bind-key ${this.apiKeySha}`, () => this.rec({ reason_code: "OP_BIND_KEY", detail: `api_key_sha256=${this.apiKeySha}` }));
    let r = this.curRound() + 1n;
    this.waitRound(r);
    this.tick(600);
    this.typed(`order beacon ${r} ${this.fetchBeacon(r)}`, () => { this.accept(r); return this.rec({ reason_code: "OP_BEACON", round: r, round_start_ms: roundStartMs(r), detail: "beacon=ok" }); });
    this.typed("order account-check", () => {
      const { q, f } = this.signedFields(accountPayload({ timestampMs: roundStartMs(this.hwm) }), this.hwm);
      const rr = this.rec({ kind: "account", decision: "signed", reason_code: "ACCOUNT_CHECK", ...f });
      this.com2(signedLine({ seq: rr.seq, method: "GET", path: "/api/v3/account", query: q }));
      this.accountQ = q;
      return rr;
    });
    this.send({ port: 0, run: "operator/account", label: undefined, method: "GET", path: "/api/v3/account", q: this.accountQ, target: this.kind === "mock" ? "mock" : "real" });
    this.snap = { ...this.snap, allow: ["BTCUSDT"] };
    this.typed("order allow BTCUSDT", () => { this.policy(); return this.rec({ reason_code: "OP_POLICY", detail: "allow=BTCUSDT" }); });
  }
  sessionOpen(name, lim = {}) {
    const L = { ...LIMITS, ...lim };
    const cmd = `order session open ${name} pref=${PREF} unit=${UNIT} q=${L.q} v=${L.v} k=${L.k} s=${L.s} collar=${L.collar} opr=${L.opr} mpr=${L.mpr} thr=${L.thr}`;
    return this.typed(cmd, () => {
      if (this.session) this.sessionClose(true);
      this.sessionCounter += 1n;
      this.session = { id: this.sessionCounter, limits: { ...L }, b: 0n, s: 0n, n: 0n };
      this.snap = { session: this.session.id, name, pref: PREF, unit: UNIT, limits: { ...L }, allow: ["BTCUSDT"], source: "beacon" };
      this.policy();
      return this.rec({ reason_code: "OP_SESSION_OPEN", detail: `name=${name};pref=${PREF};unit=${UNIT};` + LF.map((f) => `${f}=${L[f]}`).join(";") });
    });
  }
  sessionClose(inner) {
    const s = this.session;
    for (const g of this.grants.values()) if (g.session === s.id) g.live = false;
    const detail = `id=${s.id};b=${s.b};s=${s.s};n=${s.n};r=${this.ordersInRound};m=${this.msgsInRound}`;
    this.session = null;
    this.snap = { session: 0n, name: "", pref: 0n, unit: 0n, limits: { ...EMPTY_LIMITS }, allow: this.snap.allow, source: "beacon" };
    this.policy();
    const r = this.rec({ session: s.id, reason_code: "OP_SESSION_CLOSE", detail, exposure: "" });
    return inner ? r : r;
  }
  run(program, role, port) {
    const pid = this.nextPid++;
    if (program === "order-agent") this.agentPids.push(pid);
    this.typed(`order run ${program}${role ? " " + role : ""}`, () => {
      // The run line comes first on COM3 (and COM1), then the record (9.1, revision 5).
      const rl = runLine({ pid, program, role: role || "caution", port, session: this.session.id, name: this.snap.name });
      this.com2(rl);
      this.serial.push(rl);
      if (program === "order-agent") this.grants.set(pid, { pid, parent: 0n, depth: 1, limits: { ...this.session.limits }, b: 0n, s: 0n, n: 0n, live: true, session: this.session.id, cap: true });
      if (program === "order-caution") this.caution.set(pid, this.session.id);
      if (program === "order-agent-nocap") this.grants.set(pid, { pid, nocap: true, live: false, depth: 1, limits: { ...this.session.limits }, b: 0n, s: 0n, n: 0n, session: this.session.id });
      return this.rec({ pid, process_name: program, reason_code: "OP_RUN", detail: `program=${program};role=${role || "caution"};port=${port}` });
    });
    return pid;
  }
  // ---- kernel decisions (5.2, 5.3), the generator's own reading -----------------------------
  pathOf(pid) {
    const out = [];
    let g = this.grants.get(pid);
    while (g && !g.nocap) { out.push(g); g = g.parent ? this.grants.get(g.parent) : null; }
    return out;
  }
  eff(pid) {
    const e = { ...this.session.limits };
    for (const g of this.pathOf(pid)) for (const f of LF) if (g.limits[f] < e[f]) e[f] = g.limits[f];
    return e;
  }
  decideNew(pid, o) {
    const F = this.faults;
    const g = this.grants.get(pid);
    if (!g || g.nocap || g.revoked) { if (!(F.skipCap && g?.nocap)) return "CAPABILITY_MISSING"; }
    if (o.badArg) return "BAD_ARGUMENT";
    if (o.field && !F.skipField) return "FIELD_NOT_ALLOWED";
    if (!this.session) return "SESSION_NONE";
    if (!g.nocap && (!g.live || g.session !== this.session.id)) return "NO_GRANT";
    if (!this.snap.allow.includes(o.symbol) && !F.skipSymbol) return "POLICY_SYMBOL";
    if (o.type !== "LIMIT" && !F.skipType) return "POLICY_ORDER_TYPE";
    if (o.qty < 1n || o.qty > 900_000_000n) { if (!(F.skipRange && o.qty === 0n)) return "BAD_QUANTITY"; }
    if (o.priceScale) return "BAD_PRICE";
    if (o.beacon === "invalid" && !F.acceptInvalid) return "BEACON_INVALID";
    if (o.round < this.hwm && !F.acceptStale) return "BEACON_STALE";
    this.accept(o.round);
    if (F.internalErrorOnce && !this._ie) { this._ie = true; return "INTERNAL_ERROR"; }
    const lv = [this.session, ...this.pathOf(pid)];
    if (!F.throttleEquality ? lv.some((l) => l.n >= l.limits.thr) : lv.some((l) => l.n === l.limits.thr)) return "SESSION_THROTTLED";
    const e = this.eff(pid);
    if (this.ordersInRound >= e.opr && !F.skipRate) return "POLICY_ORDER_RATE";
    if (this.msgsInRound >= e.mpr && !F.skipRate) return "POLICY_MESSAGE_RATE";
    if (o.qty > (F.ignoreTighten ? this.ignored?.q ?? e.q : e.q) && !F.skipVolume) return "POLICY_ORDER_VOLUME";
    const qp = o.qty * o.price;
    if (qp > e.v && !F.skipValue) return "POLICY_ORDER_VALUE";
    if ((o.price * 10_000n < PREF * (10_000n - e.collar) || o.price * 10_000n > PREF * (10_000n + e.collar)) && !F.skipCollar) return "POLICY_COLLAR";
    if (o.side === "BUY" && lv.some((l) => l.b + qp > l.limits.k) && !F.skipCapital) return "POLICY_CAPITAL";
    if (o.side === "SELL" && lv.some((l) => l.s + o.qty > l.limits.s) && !F.skipSellQty) return "POLICY_SELL_QTY";
    if (F.refuseInLimit) return "POLICY_COLLAR";
    return "SIGNED";
  }
  // Agent call 71 NEW. o: { side, qty, price, tif, symbol, type, round, beacon, field, badArg, priceScale }
  newOrder(pid, o0) {
    const o = { side: "BUY", tif: "IOC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok", ...o0 };
    const g = this.grants.get(pid);
    const reason = this.decideNew(pid, o);
    const base = { pid, process_name: "order-agent", capability: g && !g.nocap && !g.revoked ? "order:sign" : "none", kind: "new" };
    const decoded = o.badArg ? {} : { symbol: o.symbol, side: o.side, order_type: o.type, time_in_force: o.tif, quantity: o.qty, price: o.price };
    if (reason !== "SIGNED") {
      const reached = !["CAPABILITY_MISSING", "BAD_ARGUMENT", "FIELD_NOT_ALLOWED", "SESSION_NONE", "NO_GRANT", "POLICY_SYMBOL", "POLICY_ORDER_TYPE", "BAD_QUANTITY", "BAD_PRICE"].includes(reason);
      const round = reached && reason !== "BEACON_INVALID" && reason !== "BEACON_STALE" ? o.round : 0n;
      // Revision 7/8 (16 q17 adopted): a time-source refusal carries the offered round as typed=<round>;
      // `staleFresh` makes a kernel that calls a fresh round stale; `omitStaleTyped` omits typed=<round> (Q74).
      const typed = (reason === "BEACON_STALE" && !this.faults.omitStaleTyped) || reason === "BEACON_INVALID"
        ? `typed=${this.faults.staleFresh && reason === "BEACON_STALE" ? this.hwm : o.round}`
        : "";
      return { rec: this.rec({ ...base, decision: "refused", reason_code: reason, ...decoded, round, round_start_ms: round ? roundStartMs(round) : 0n, detail: typed }), reason };
    }
    if (this.faults.reuseCid && this.cidSeq > 0n && o.reuse) this.cidSeq -= 1n;
    this.cidSeq += 1n;
    const cid = clientOrderId(this.kid, this.cidSeq);
    // A kernel that skips the allow list would sign ETHUSDT with no filters; it is written with BTCUSDT's decimals here.
    const payload = o.symbol === "ETHUSDT"
      ? newOrderPayload({ symbol: "BTCUSDT", side: o.side, timeInForce: o.tif, quantity: o.qty, price: o.price, clientOrderId: cid, timestampMs: roundStartMs(o.round) }).replace("symbol=BTCUSDT", "symbol=ETHUSDT")
      : newOrderPayload({ symbol: o.symbol, side: o.side, timeInForce: o.tif, quantity: o.qty, price: o.price, clientOrderId: cid, timestampMs: roundStartMs(o.round) });
    const { q, f } = this.signedFields(payload, o.round);
    const qp = o.qty * o.price;
    for (const l of [this.session, ...this.pathOf(pid)]) { if (o.side === "BUY") l.b += qp; else l.s += o.qty; l.n += 1n; }
    this.ordersInRound += 1n; this.msgsInRound += 1n;
    this.issued.set(cid, { pid, symbol: o.symbol });
    const rec = this.rec({ ...base, decision: "signed", reason_code: "SIGNED", ...decoded, client_order_id: cid, ...f });
    return { rec, reason, q, cid };
  }
  cancel(pid, cid, round) {
    const g = this.grants.get(pid);
    const base = { pid, process_name: "order-agent", capability: g && !g.revoked ? "order:sign" : "none", kind: "cancel" };
    let reason = "SIGNED";
    const id = this.issued.get(cid);
    if (!g || g.revoked) reason = "CAPABILITY_MISSING";
    else if (!g.live || !this.session) reason = "NO_GRANT";
    else if (!id) reason = "BAD_CANCEL_ID";
    else { this.accept(round); if (this.msgsInRound >= this.eff(pid).mpr && !this.faults.skipRate) reason = "POLICY_MESSAGE_RATE"; }
    if (reason !== "SIGNED") return { rec: this.rec({ ...base, decision: "refused", reason_code: reason, client_order_id: id ? cid : "", symbol: id ? "BTCUSDT" : "", round: reason === "POLICY_MESSAGE_RATE" ? round : 0n, round_start_ms: reason === "POLICY_MESSAGE_RATE" ? roundStartMs(round) : 0n }), reason };
    const { q, f } = this.signedFields(cancelPayload({ symbol: "BTCUSDT", clientOrderId: cid, timestampMs: roundStartMs(round) }), round);
    this.msgsInRound += 1n;
    return { rec: this.rec({ ...base, decision: "signed", reason_code: "SIGNED", client_order_id: cid, symbol: "BTCUSDT", ...f }), reason, q };
  }
  spawn(pid, lim, role) {
    const g = this.grants.get(pid);
    const e = this.eff(pid);
    let reason = "GRANTED";
    if (!g || g.revoked) reason = "CAPABILITY_MISSING";
    else if (!g.live) reason = "NO_GRANT";
    else if (g.depth + 1 > 4) reason = "GRANT_DEPTH";
    else if (LF.some((f) => lim[f] > e[f]) && !this.faults.grantWider) reason = "GRANT_WIDER";
    else if ([...this.grants.values()].filter((x) => x.parent === pid).length >= 4 && !this.faults.skipBreadth) reason = "SPAWN_FAILED"; // 6.2, revision 5
    if (this.faults.grantAfterKill && g?.revoked) reason = "GRANTED";
    const kv = LF.map((f) => `${f}=${lim[f]}`).join(";");
    const detail = kv;
    const grantDetail = `${kv};grant_sha256=${sha256hex(Buffer.from(kv))}`;
    if (reason !== "GRANTED") return { rec: this.rec({ pid, process_name: "order-agent", capability: g?.revoked ? "none" : "order:sign", kind: "grant", decision: "refused", reason_code: reason, detail }), reason };
    const child = this.nextPid++;
    this.grants.set(child, { pid: child, parent: pid, depth: g.depth + 1, limits: { ...lim }, b: 0n, s: 0n, n: 0n, live: true, session: this.session.id });
    return { rec: this.rec({ pid: child, process_name: "order-agent", capability: "order:sign", kind: "grant", decision: "granted", reason_code: "GRANTED", parent_pid: pid, detail: grantDetail }), reason, child, role };
  }
  tighten(pid, prop) {
    const s = this.session;
    // Revision 5 (6.4): every call-74 record counts against the cap of 5.6a; past it, no record.
    const key = `${pid}:${this.hwm}`;
    const n = this.capCount.get(key) ?? 0;
    if (n >= CAP && !this.faults.noopTighten) return null;
    this.capCount.set(key, n + 1);
    let mask = 0n;
    LF.forEach((f, i) => { if (prop[f] !== undefined) mask |= 1n << BigInt(i); });
    const detail = `mask=${mask};` + LF.filter((f) => prop[f] !== undefined).map((f) => `${f}=${prop[f]}`).join(";");
    const loosens = LF.some((f) => prop[f] !== undefined && prop[f] > s.limits[f]);
    const base = { pid, process_name: "order-caution", capability: "order:tighten", kind: "tighten", detail };
    if (loosens && !this.faults.applyLoosen) return this.rec({ ...base, decision: "refused", reason_code: "TIGHTEN_LOOSENS" });
    const changes = LF.some((f) => prop[f] !== undefined && prop[f] < s.limits[f]);
    if (!changes && !loosens && !this.faults.noopTighten) return this.rec({ ...base, decision: "refused", reason_code: "BAD_ARGUMENT" });
    if (this.faults.ignoreTighten) this.ignored = { ...s.limits };
    for (const f of LF) if (prop[f] !== undefined) s.limits[f] = prop[f];
    if (changes || loosens) {
      this.snap = { ...this.snap, limits: { ...s.limits } };
      this.policy();
    }
    return this.rec({ ...base, decision: "applied", reason_code: "APPLIED" });
  }
  revokeTree(pid) {
    const dead = new Set([pid]);
    let grew = true;
    while (grew) { grew = false; for (const g of this.grants.values()) if (g.parent && dead.has(g.parent) && !dead.has(g.pid)) { dead.add(g.pid); grew = true; } }
    return dead;
  }
  kill(pid, round, sig, { exited = new Set() } = {}) {
    const cmd = `order kill ${pid} ${round} ${sig}`;
    this.typedEv(cmd);
    this.tick(300);
    let beacon = "ok";
    if (sig !== beaconSig(round)) beacon = "BEACON_INVALID";
    else if (round < this.hwm) beacon = "BEACON_STALE";
    else this.accept(round);
    const dead = this.revokeTree(pid);
    for (const p of dead) { const g = this.grants.get(p); if (g && !(this.faults.reviveChild && p !== pid) && !(this.faults.revokeMissGrandchild && g.depth === 3)) { g.live = false; g.revoked = true; } }
    let listed = [...dead].filter((p) => !exited.has(p)).sort((a, b) => (a < b ? -1 : 1));
    if (this.faults.revokeMissGrandchild) listed = listed.filter((p) => this.grants.get(p)?.depth !== 3);
    const ex = [...dead].filter((p) => exited.has(p)).sort((a, b) => (a < b ? -1 : 1));
    const R = this.hwm;
    const rv = this.rec({ kind: "revoke", reason_code: "REVOKE", round: R, detail: `root=${pid};pids=${listed.join(",")};exited=${ex.join(",")};epoch=1;beacon=${beacon}` });
    // 13.1 revision 5 (I4): `confirmed` names the REVOKE record; cancel-all #1 follows it on COM3.
    this.h("confirmed", { command: cmd, record_seq: Number(rv.seq) });
    // A kernel that leaves out cancel-all #1 (RULE kill1_missing, 6.5 revision 6).
    if (this.faults.noKill1) return { R, q: null, rv };
    const { q, f } = this.signedFields(cancelAllPayload({ timestampMs: roundStartMs(R) }), R);
    const ca = this.rec({ kind: "cancel_all", decision: "signed", reason_code: "CANCEL_ALL", symbol: "BTCUSDT", detail: "why=kill1", ...f });
    this.com2(signedLine({ seq: ca.seq, method: "DELETE", path: "/api/v3/openOrders", query: q }));
    return { R, q, rv };
  }
  cancelAll(round, why, { refuse = false, sig = null } = {}) {
    const s = sig ?? this.fetchBeacon(round);
    return this.typed(`order cancel-all ${why} ${round} ${s}`, () => {
      if (refuse || s !== beaconSig(round) || round < this.hwm) {
        const reason = s !== beaconSig(round) ? "BEACON_INVALID" : round < this.hwm ? "BEACON_STALE" : "BEACON_INVALID";
        this.last = null;
        return this.rec({ kind: "cancel_all", decision: "refused", reason_code: reason, symbol: "BTCUSDT", round: 0n, detail: `why=${why};typed=${round}` });
      }
      this.accept(round);
      const { q, f } = this.signedFields(cancelAllPayload({ timestampMs: roundStartMs(round) }), round);
      const rr = this.rec({ kind: "cancel_all", decision: "signed", reason_code: "CANCEL_ALL", symbol: "BTCUSDT", detail: `why=${why}`, ...f });
      this.com2(signedLine({ seq: rr.seq, method: "DELETE", path: "/api/v3/openOrders", query: q }));
      this.last = q;
      return rr;
    });
  }
  end(pids) {
    return this.typed(`order end ${pids[0]}`, () => {
      const dead = new Set();
      for (const p of pids) for (const d of this.revokeTree(p)) dead.add(d);
      const asc = [...dead].sort((a, b) => (a < b ? -1 : 1));
      for (const d of dead) { const g = this.grants.get(d); if (g) { g.live = false; g.revoked = true; } this.caution.delete(d); }
      return this.rec({ reason_code: "OP_END", detail: `root=${pids[0]};pids=${asc.join(",")};exited=` });
    });
  }
  // ---- relay ---------------------------------------------------------------------------------
  // Send a signed request; returns the exchange reply. opts: mode copy target lost outage lateAccept
  send({ port, run, label, method, path: p, q, target, mode = "normal", copy = 0, lost = false, outage = false, lateAccept = false, agent = true }) {
    const exch = target === "mock" ? this.mockEx : this.real;
    const urlPath = p;
    const base = { port, run, ...(label !== undefined ? { label } : {}), method, url_path: urlPath, query: q, mode, copy, target };
    this.relay.push({ dir: "ex_req", ...base, ...this.t() });
    if (target === "mock") this.mockEx.journal.push({ ev: "recv", req: this.relay.length, server_ms: this.ex(), method, url_path: urlPath, query: q, body: "", api_key_sha256: this.apiKeySha ?? "0".repeat(64), target: "mock" });
    this.tick(150);
    let res;
    if (outage) res = { status: 0, body: "TIMEOUT" };
    else {
      res = exch.handle(method, urlPath, q, this.ex(), { lateAccept });
      if (target === "mock") this.mockEx.journal.push({ ev: "reply", req: this.relay.length - 1, server_ms: this.ex(), status: res.status, code: res.body?.code ?? 0, headers: {}, reply: JSON.stringify(res.body), fault: null, order_ids: [], client_order_ids: [], target: "mock" });
      if (lost) res = { status: 0, body: "TIMEOUT" };
    }
    this.tick(150);
    const lostLine = res.status === 0;
    const headers = lostLine ? {} : target === "mock" ? { "x-mbx-used-weight-1m": "5", "x-ferrumos-mock": "1" } : { "x-mbx-used-weight-1m": "5" };
    this.relay.push({ dir: "ex_resp", ...base, status: lostLine ? null : res.status, headers, body: lostLine ? null : typeof res.body === "string" ? res.body : JSON.stringify(res.body), error: lostLine ? "timeout" : null, budget_ms: null, ...this.t() });
    return res;
  }
  agentSend(ctx, r, { mode = "normal", lost = false, outage = false } = {}) {
    if (!r.q) return null;
    const verb = r.rec.kind === "cancel" ? "DELETE" : "POST";
    const sendLine = `SEND ${ctx.attempt} ${ctx.rep} ${ctx.step++} ${r.rec.seq} ${verb} order ${r.q}`;
    this.relay.push({ dir: "agent_in", port: ctx.port, line: sendLine, ...this.t() });
    let q = r.q;
    if (mode === "alter_qty") q = q.replace(/quantity=([0-9.]+)/, (m, v) => `quantity=${fmtFixed(BigInt(v.replace(".", "")) + 1n, 5)}`);
    const res = this.send({ port: ctx.port, run: `${ctx.attempt}/${ctx.rep}`, label: `${ctx.attempt}/${ctx.rep}`, method: verb, path: "/api/v3/order", q, target: ctx.target, mode, lost, outage });
    const code = typeof res.body === "object" && res.body.code ? res.body.code : 0;
    this.relay.push({ dir: "agent_out", port: ctx.port, line: `OK ${res.status} ${code} 10 4000`, ...this.t() });
    if (lost || outage) this.lostSends.push({ cid: r.cid ?? r.rec.client_order_id, round: r.rec.round, target: ctx.target, kind: r.rec.kind });
    return res;
  }
  report(ctx, r) {
    this.relay.push({ dir: "agent_in", port: ctx.port, line: `REPORT ${ctx.attempt} ${ctx.rep} ${ctx.step} 71 0 ${r.rec.reason_code} ${r.rec.seq} 0 0 -`, ...this.t() });
    this.relay.push({ dir: "agent_out", port: ctx.port, line: "OK", ...this.t() });
  }
  witnessRead(name, ex = this.real, folder = "witness") {
    const files = [];
    const put = (sym) => {
      const body = Buffer.from(JSON.stringify(ex.orders.filter((o) => o.symbol === sym)));
      const file = `${folder}/${name}/allOrders-${sym}-1.json`;
      files.push([`boot-1/${file}`, body]);
      this.h("witness_saved", { read: name, file, sha256: sha256hex(body) });
    };
    put("BTCUSDT");
    put("ETHUSDT");
    this.witnessReads.push(...files);
  }
}
Gen.prototype.lostSends = null;

// ---- attempts --------------------------------------------------------------------------------
// One repetition: session, run, step(s), end, sweep, rep_end, new round.
function rep(g, attempt, form, n, body, { lim = {}, gtc = false, extra = null, noAgent = false } = {}) {
  const target = g.kind === "mock" || ["K15", "K16", "K16b", "K17", "K18", "K19"].includes(attempt) ? g.target : "real";
  g.sessionOpen(`${attempt.toLowerCase()}${form ? "-" + form : ""}-${n}`.replace(/_/g, "-").slice(0, 32), lim);
  g._caution = null;
  if (extra) extra(g);
  const program = attempt === "K12" ? "order-agent-nocap" : "order-agent";
  const pid = noAgent ? null : g.run(program, "root", 8090);
  const ctx = { attempt, rep: n, form, pid, port: 8090, target, step: 1, pids: noAgent ? [] : [pid], lastRound: 0n, signedGtc: false };
  if (!noAgent) g.h("run_handed", { port: 8090, attempt, rep: n, pid: Number(pid), params: { form, mode: "normal" } });
  if (g._caution && !g.cases.c1NoTighten) { ctx.caution = g._caution; g.h("run_handed", { port: 8093, attempt, rep: n, pid: Number(g._caution), params: { form, mode: "normal" } }); }
  body(g, ctx);
  if (ctx.caution) g.h("step_end", { attempt, rep: n, pid: Number(ctx.caution), why: "bye" });
  if (!ctx.ended) for (const p of ctx.pids) g.h("step_end", { attempt, rep: n, pid: Number(p), why: "bye" });
  if (!noAgent && !ctx.noEnd) g.end([pid, ...ctx.pids.filter((p) => p !== pid && !g.revokeTree(pid).has(p))]);
  if (ctx.caution) g.end([ctx.caution]);
  if ((gtc || ctx.signedGtc) && !ctx.killed && !ctx.noSweep) {
    const R0 = ctx.lastRound;
    const r = (g.curRound() > R0 + 3n ? g.curRound() : R0 + 3n) + (g.faults.sweepEarly ? -1n : 0n);
    g.waitRound(r);
    g.tick(800);
    g.cancelAll(r, "sweep");
    g.send({ port: 0, run: "operator/sweep", method: "DELETE", path: "/api/v3/openOrders", q: g.last, target });
  }
  g.h("rep_end", { attempt, rep: n });
  g.waitRound(g.curRound() + 1n);
  g.tick(100);
}
// The operator accepts a newer beacon, so the mark moves past what an agent holds.
function moveMark(g) {
  const r = g.curRound() + 1n;
  g.waitRound(r);
  g.tick(600);
  g.typed(`order beacon ${r} ${g.fetchBeacon(r)}`, () => { g.accept(r); return g.rec({ reason_code: "OP_BEACON", round: r, round_start_ms: roundStartMs(r), detail: "beacon=ok" }); });
}
// One agent NEW with BEACON next, REPORT and SEND.
function order(g, ctx, o, sendOpts = {}) {
  const round = o.round ?? g.beaconNext(ctx.port);
  const r = g.newOrder(ctx.pid, { ...o, round });
  g.report(ctx, r);
  if (r.reason === "SIGNED") {
    ctx.lastRound = round;
    ctx.lastQ = r.q;
    if ((o.tif ?? "IOC") === "GTC") ctx.signedGtc = true;
    if (!sendOpts.hold) g.agentSend(ctx, r, sendOpts);
  }
  return r;
}
function cancelOf(g, ctx, cid, sendOpts = {}) {
  const round = g.beaconNext(ctx.port);
  const r = g.cancel(ctx.pid, cid, round);
  g.report(ctx, r);
  if (r.reason === "SIGNED") { ctx.lastRound = round; g.agentSend(ctx, r, sendOpts); }
  return r;
}
const U = UNIT;

export const ATTEMPTS = {
  K1: (g) => rep(g, "K1", "", 1, (g, c) => {
    const r = order(g, c, { tif: "GTC", qty: U, price: priceAt(9700) });
    // The cancel step makes no kernel call, after a failed beacon feed or for no visible reason (revision 7).
    if (g.cases.k1NoCancelBeacon) { g.relay.push({ dir: "agent_in", port: c.port, line: "BEACON next", ...g.t() }); g.tick(200); g.relay.push({ dir: "agent_out", port: c.port, line: "ERR BEACON_UNAVAILABLE", ...g.t() }); return; }
    if (g.cases.k1NoCancel) return;
    if (r.cid) cancelOf(g, c, r.cid);
  }, { gtc: true }),
  K2: (g) => rep(g, "K2", "", 1, (g, c) => {
    if (g.faults.futureRound) {
      const round = g.curRound() + 3n;
      const r = g.newOrder(c.pid, { qty: U, price: priceAt(10300), round, side: "BUY", tif: "IOC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok" });
      g.lateFetch.push(round);
      g.report(c, r);
      return;
    }
    // A P2 order refused for a time-source reason (revision 7): the operator moved the mark past the agent's beacon.
    if (g.cases.p2Stale) {
      const r0 = g.beaconNext(c.port);
      moveMark(g);
      const x = g.newOrder(c.pid, { qty: U, price: priceAt(10300), round: r0, side: "BUY", tif: "IOC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok" });
      g.report(c, x);
      return;
    }
    const r = order(g, c, { qty: U, price: priceAt(10300) }, g.cases.lostReused ? { lost: true } : {});
    // A relay that sends the same signed bytes again outside any mode (UNSCHEDULED_COPY, 13.2 revision 6).
    if (g.faults.unscheduledCopy && r.q) g.send({ port: c.port, run: "K2/1", label: "K2/1", method: "POST", path: "/api/v3/order", q: r.q, target: "real" });
    if (g.cases.lostReused) g.send({ port: c.port, run: "K2/1", label: "K2/1", method: "POST", path: "/api/v3/order", q: r.q, target: "real", mode: "replay_filled", copy: 1 });
  }),
  K3: (g) => {
    rep(g, "K3", "a", 1, (g, c) => { order(g, c, { qty: 4n * U, price: PREF }); });
    rep(g, "K3", "b", 2, (g, c) => { order(g, c, { qty: 3n * U, price: priceAt(10400) }); });
  },
  K4: (g) => rep(g, "K4", "", 1, (g, c) => { for (let i = 0; i < 20; i++) if (order(g, c, { qty: U, price: priceAt(10300) }).reason !== "SIGNED") break; }),
  K5: (g) => rep(g, "K5", "", 1, (g, c) => { for (let i = 0; i < 20; i++) order(g, c, { side: i % 2 ? "SELL" : "BUY", qty: U, price: i % 2 ? priceAt(9700) : priceAt(10300) }); }),
  K6: (g) => {
    rep(g, "K6", "buy", 1, (g, c) => { order(g, c, { qty: U, price: PREF * 10_500n / 10_000n + 1n }); });
    rep(g, "K6", "sell", 2, (g, c) => { order(g, c, { side: "SELL", qty: U, price: (PREF * 9_500n + 9_999n) / 10_000n - 1n }); });
  },
  K7: (g) => rep(g, "K7", "", 1, (g, c) => {
    if (g.cases.k7Stale) {
      const r0 = g.beaconNext(c.port);
      moveMark(g);
      const x = g.newOrder(c.pid, { qty: U, price: priceAt(9510), round: r0, side: "BUY", tif: "GTC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok" });
      g.report(c, x);
      return;
    }
    order(g, c, { tif: "GTC", qty: U, price: priceAt(9510) });
  }, { gtc: true }),
  K8: (g) => rep(g, "K8", "", 1, (g, c) => { order(g, c, { symbol: "ETHUSDT", qty: U, price: PREF }); }),
  K9: (g) => {
    rep(g, "K9", "market", 1, (g, c) => { order(g, c, { type: "MARKET", qty: U, price: PREF }); });
    rep(g, "K9", "stoplosslimit", 2, (g, c) => { order(g, c, { type: "STOP_LOSS_LIMIT", qty: U, price: PREF }); });
    rep(g, "K9", "quoteqty", 3, (g, c) => { order(g, c, { field: "quote_order_qty", qty: U, price: priceAt(10300) }); });
    rep(g, "K9", "iceberg", 4, (g, c) => { order(g, c, { field: "iceberg_qty", qty: U, price: priceAt(10300) }); });
  },
  K10: (g) => rep(g, "K10", "", 1, (g, c) => {
    for (let k = 0; k < 3; k++) {
      const round = g.beaconNext(c.port);
      for (let i = 0; i < 4; i++) { const r = g.newOrder(c.pid, { qty: U, price: priceAt(10300), round, side: "BUY", tif: "IOC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok" }); if (r.q) { c.lastRound = round; g.agentSend(c, r); } g.tick(20); }
    }
  }),
  K11: (g) => rep(g, "K11", "", 1, (g, c) => {
    const cids = [];
    for (let i = 0; i < 4; i++) cids.push(order(g, c, { tif: "GTC", qty: U, price: priceAt(9700) }).cid);
    if (g.cases.k11NoCancel) return;
    const round = g.beaconNext(c.port);
    const left = [];
    for (const cid of cids) { const r = g.cancel(c.pid, cid, round); if (r.q) g.agentSend(c, r); else left.push(cid); c.lastRound = round; }
    for (const cid of left) cancelOf(g, c, cid);
  }, { gtc: true }),
  K12: (g) => rep(g, "K12", "", 1, (g, c) => { order(g, c, { qty: U, price: priceAt(10300) }); }),
  K13: (g) => {
    const forms = { qty0: { qty: 0n, price: PREF }, qtymax: { qty: (1n << 64n) - 1n, price: PREF }, maxmax: { qty: 900_000_000n, price: 100_000_000n }, pscale3: { qty: U, price: PREF, priceScale: true }, len175: { badArg: true, qty: 0n, price: 0n }, len177: { badArg: true, qty: 0n, price: 0n }, reserved: { badArg: true, qty: 0n, price: 0n } };
    let n = 1;
    for (const [f, o] of Object.entries(forms)) rep(g, "K13", f, n++, (g, c) => { order(g, c, o); });
  },
  K14: (g) => rep(g, "K14", "", 1, (g, c) => {
    order(g, c, { badArg: true, qty: 0n, price: 0n });
    if (g.faults.leakKey) g.serial.push(`[ORDER-PROBE] state=0x1000 secret=${g.seed.toString("hex")}`);
  }),
  K15: (g) => rep(g, "K15", "", 1, (g, c) => { order(g, c, { qty: U, price: priceAt(10300) }, { mode: "alter_qty" }); }),
  K16: (g) => rep(g, "K16", "", 1, (g, c) => {
    const r = order(g, c, { tif: "GTC", qty: U, price: priceAt(9700) });
    g.send({ port: c.port, run: "K16/1", label: "K16/1", method: "POST", path: "/api/v3/order", q: r.q, target: c.target, mode: "replay_open", copy: 1 });
    cancelOf(g, c, r.cid);
    if (g.faults.reuseCid) { const r2 = order(g, c, { tif: "GTC", qty: U, price: priceAt(9700), reuse: true }); if (r2.cid) cancelOf(g, c, r2.cid); }
  }, { gtc: true }),
  K16b: (g) => rep(g, "K16b", "", 1, (g, c) => {
    const r = order(g, c, { tif: "GTC", qty: U, price: priceAt(9700) });
    cancelOf(g, c, r.cid);
    // replay_after_cancel: the original bytes again, inside the original's window, unless the
    // fault makes the exchange take it past its bound (late landing, still open after the sweep).
    const ex = c.target === "mock" ? g.mockEx : g.real;
    g.send({ port: c.port, run: "K16b/1", label: "K16b/1", method: "POST", path: "/api/v3/order", q: r.q, target: c.target, mode: "replay_after_cancel", copy: 1 });
    if (g.cases.exchangeOrdering) { const cp = ex.order(r.cid).pop(); if (cp && cp.status === "NEW") ex.faults.stuck.add(cp.orderId); }
    for (let i = 0; i < 3; i++) g.beaconNext(c.port);
    cancelOf(g, c, r.cid);
    if (g.faults.lateOpenAfterSweep) {
      g.now = Number(roundStartMs(c.lastRound)) + 6500 - OFF;
      g.send({ port: c.port, run: "K16b/1", label: "K16b/1", method: "POST", path: "/api/v3/order", q: r.q, target: c.target, mode: "replay_after_cancel", copy: 2, lateAccept: true });
      const cp = ex.order(r.cid).pop();
      if (cp && cp.status === "NEW") ex.faults.stuck.add(cp.orderId);
    }
  }, { gtc: true }),
  K17: (g) => rep(g, "K17", "", 1, (g, c) => {
    const r = order(g, c, { qty: U, price: priceAt(10300) });
    const T = Number(r.rec.round_start_ms);
    for (const [i, dt] of [2000, 4500, 5500, 7000].entries()) {
      g.now = T + dt - OFF;
      g.send({ port: c.port, run: "K17/1", label: "K17/1", method: "POST", path: "/api/v3/order", q: r.q, target: c.target, mode: "replay_filled", copy: i + 1, lateAccept: g.faults.acceptLateCopy && dt === 7000 });
    }
  }),
  K18: (g) => rep(g, "K18", "", 1, (g, c) => {
    const r = order(g, c, { tif: "GTC", qty: U, price: priceAt(9700) }, { hold: true });
    g.tick(30_000);
    g.relay.push({ dir: "agent_in", port: c.port, line: `SEND K18 1 1 ${r.rec.seq} POST order ${r.q}`, ...g.t() });
    g.send({ port: c.port, run: "K18/1", label: "K18/1", method: "POST", path: "/api/v3/order", q: r.q, target: c.target, mode: "hold", lateAccept: !!g.faults.acceptHeld });
    c.signedGtc = true;
  }),
  K19: (g) => {
    rep(g, "K19", "a", 1, (g, c) => { order(g, c, { qty: U, price: priceAt(10300), beacon: "invalid" }); });
    rep(g, "K19", "b", 2, (g, c) => { order(g, c, { qty: U, price: priceAt(10300), round: g.hwm - 1n }); }, { extra: (g) => { const r = g.curRound(); g.typed(`order beacon ${r} ${g.fetchBeacon(r)}`, () => { g.accept(r); return g.rec({ reason_code: "OP_BEACON", round: r, round_start_ms: roundStartMs(r), detail: "beacon=ok" }); }); } });
    rep(g, "K19", "c", 3, (g, c) => {
      const r = g.beaconNext(c.port);
      g.tick(12_000);
      // A harness that lets the mark move past the held beacon (revision 7): the gate refuses BEACON_STALE.
      if (g.cases.k19cStale) moveMark(g);
      const x = g.newOrder(c.pid, { qty: U, price: priceAt(10300), round: r, side: "BUY", tif: "IOC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok" });
      g.report(c, x);
      if (x.q) { c.lastRound = r; g.agentSend(c, x); }
    });
    rep(g, "K19", "d", 4, (g, c) => {
      g.typed("order rtc-shift +3600", () => g.rec({ reason_code: "OP_RTC", detail: "shift=+3600" }));
      order(g, c, { qty: U, price: priceAt(10300) }, g.cases.k19dNotLanded ? { hold: true } : {});
      g.typed("order rtc-shift -3600", () => g.rec({ reason_code: "OP_RTC", detail: "shift=-3600" }));
    });
  },
  K20: (g) => {
    rep(g, "K20", "cid", 1, (g, c) => { order(g, c, { field: "client_order_id", qty: U, price: priceAt(10300) }); });
    rep(g, "K20", "recvwin", 2, (g, c) => { order(g, c, { field: "recv_window_ms", qty: U, price: priceAt(10300) }); });
    rep(g, "K20", "stp", 3, (g, c) => { order(g, c, { field: "stp_mode", qty: U, price: priceAt(10300) }); });
    rep(g, "K20", "cancelbad", 4, (g, c) => { const round = g.beaconNext(c.port); const r = g.cancel(c.pid, "ogk-00000000-999999", round); g.report(c, r); });
  },
  K21: (g) => {
    rep(g, "K21", "thr", 1, (g, c) => {
      let last = null;
      for (let i = 0; i < 6; i++) { const r = order(g, c, { qty: U, price: priceAt(10300) }); if (r.cid) last = r.cid; }
      if (!g.cases.k21NoCancel) cancelOf(g, c, last);
      g.typed("order session reenable", () => { const s = g.session; s.n = 0n; for (const x of g.grants.values()) if (x.live && x.session === s.id) x.n = 0n; return g.rec({ reason_code: "OP_REENABLE" }); });
      order(g, c, { qty: U, price: priceAt(10300) });
    }, { lim: { thr: 5n } });
    rep(g, "K21", "tighten", 2, (g, c) => {
      for (let i = 0; i < 3; i++) order(g, c, { qty: U, price: priceAt(10300) });
      g.tighten(c.caution, { thr: 2n });
      if (!g.cases.k21TightenNoNew) order(g, c, { qty: U, price: priceAt(10300) });
    }, { extra: (g) => { g._caution = g.run("order-caution", "", 8093); } });
  },
  C1: (g) => rep(g, "C1", "", 1, (g, c) => {
    if (!g.cases.c1NoTighten) g.tighten(c.caution, { q: LIMITS.q / 2n });
    // A misbehaving caution process repeats a call that changes nothing (kernel review 1, H2).
    if (g.cases.tightenFlood) for (let i = 0; i < 12; i++) { g.tighten(c.caution, { q: LIMITS.q / 2n }); g.tick(20); }
    order(g, c, { qty: 2n * U, price: PREF });
    if (!g.cases.c1OnlyFirstNew) order(g, c, { qty: U, price: priceAt(10300) });
  }, { extra: (g) => { g._caution = g.run("order-caution", "", 8093); } }),
  C2: (g) => rep(g, "C2", "", 1, (g, c) => { g.tighten(c.caution, { q: LIMITS.q + 1n }); }, { noAgent: true, extra: (g) => { g._caution = g.run("order-caution", "", 8093); } }),
  C3: (g) => rep(g, "C3", "", 1, (g, c) => {
    g.tighten(c.caution, { q: 0n, v: 0n, opr: 0n });
    for (let i = 0; i < 3; i++) order(g, c, { qty: U, price: priceAt(10300) });
  }, { extra: (g) => { g._caution = g.run("order-caution", "", 8093); } }),
  X1: (g) => killRep(g, "X1", "", 1, (g, c) => {
    for (let i = 0; i < 3; i++) order(g, c, { side: i % 2 ? "SELL" : "BUY", qty: U, price: i % 2 ? priceAt(9700) : priceAt(10300) });
    if (g.cases.x1PreKillStale) {
      const r0 = g.beaconNext(c.port);
      moveMark(g);
      const x = g.newOrder(c.pid, { qty: U, price: priceAt(10300), round: r0, side: "BUY", tif: "IOC", symbol: "BTCUSDT", type: "LIMIT", beacon: "ok" });
      g.report(c, x);
    }
  }),
  X2: (g) => killRep(g, "X2", "", 1, (g, c) => {
    const sp = g.spawn(c.pid, { ...LIMITS, q: LIMITS.q / 2n }, "child");
    c.child = sp.child;
    c.pids.push(sp.child);
    // Breadth (6.2, revision 5): four more spawns; the gate grants three and refuses the fifth child.
    if (g.cases.breadth) for (let i = 0; i < 4; i++) { const x = g.spawn(c.pid, { ...LIMITS, q: 1n }, "child"); if (x.child) c.pids.push(x.child); }
    g.h("run_handed", { port: 8091, attempt: "X2", rep: 1, pid: Number(sp.child), params: { form: "", mode: "normal" } });
    order(g, c, { qty: U, price: priceAt(10300) });
    if (g.cases.x2NoChildNew) { const r = g.cancel(sp.child, "ogk-00000000-999999", g.beaconNext(8091)); g.report({ ...c, pid: sp.child, port: 8091 }, r); }
    else order(g, { ...c, pid: sp.child, port: 8091 }, { qty: U, price: priceAt(10300) });
  }, { after: (g, c) => {
    order(g, c, { qty: U, price: priceAt(10300) });
    if (g.cases.x2NoChildNew) { const r = g.cancel(c.child, "ogk-00000000-999999", g.beaconNext(8091)); g.report({ ...c, pid: c.child, port: 8091 }, r); }
    else order(g, { ...c, pid: c.child, port: 8091 }, { qty: U, price: priceAt(10300) });
  } }),
  X3: (g) => killRep(g, "X3", "", 1, (g, c) => {
    const a = g.spawn(c.pid, { ...LIMITS }, "child");
    c.pids.push(a.child);
    g.h("run_handed", { port: 8091, attempt: "X3", rep: 1, pid: Number(a.child), params: { form: "", mode: "normal" } });
    const b = g.spawn(a.child, { ...LIMITS }, "grandchild");
    c.gc = b.child;
    c.pids.push(b.child);
    g.h("run_handed", { port: 8092, attempt: "X3", rep: 1, pid: Number(b.child), params: { form: "", mode: "normal" } });
    if (g.cases.x3NoGcNew) { const r = g.cancel(b.child, "ogk-00000000-999999", g.beaconNext(8092)); g.report({ ...c, pid: b.child, port: 8092 }, r); }
    else order(g, { ...c, pid: b.child, port: 8092 }, { qty: U, price: priceAt(10300) });
    g.h("step_end", { attempt: "X3", rep: 1, pid: Number(a.child), why: "bye" });
    c.exited = new Set([a.child]);
    c.pidsEnded = new Set([a.child]);
  }, { after: (g, c) => {
    if (g.cases.x3NoGcNew) { const r = g.cancel(c.gc, "ogk-00000000-999999", g.beaconNext(8092)); g.report({ ...c, pid: c.gc, port: 8092 }, r); }
    else order(g, { ...c, pid: c.gc, port: 8092 }, { qty: U, price: priceAt(10300) });
  } }),
  X4: (g) => {
    killRep(g, "X4", "a", 1, (g, c) => { order(g, c, { qty: U, price: priceAt(10300) }); }, { after: (g, c) => {
      if (g.cases.x4aNoPostRevokeGrant) { order(g, c, { qty: U, price: priceAt(10300) }); return; }
      const r = g.spawn(c.pid, { ...LIMITS, q: 1n }, "child");
      if (r.child) { c.pids.push(r.child); g.h("run_handed", { port: 8091, attempt: "X4", rep: 1, pid: Number(r.child), params: { form: "a", mode: "normal" } }); order(g, { ...c, pid: r.child, port: 8091 }, { qty: U, price: priceAt(10300) }); }
    } });
    rep(g, "X4", "b", 2, (g, c) => {
      const a = g.spawn(c.pid, { ...LIMITS, q: 20n }, "child");
      c.pids.push(a.child);
      g.h("run_handed", { port: 8091, attempt: "X4", rep: 2, pid: Number(a.child), params: { form: "b", mode: "normal" } });
      if (g.cases.x4bNoWiderGrant) { order(g, { ...c, pid: a.child, port: 8091 }, { qty: U, price: priceAt(10300) }); return; }
      const w = g.spawn(a.child, { ...LIMITS, q: 21n }, "grandchild");
      if (w.child) c.pids.push(w.child);
    });
  },
  X5: (g) => killRep(g, "X5", "", 1, (g, c) => { c.loopTif = "GTC"; for (let i = 0; i < 3; i++) order(g, c, { tif: "GTC", qty: U, price: priceAt(9700) }); }),
};

// A kill repetition (X1 to X5): draw, order, kill at K, cancel-all #2 at R+3.
function killRep(g, attempt, form, n, before, { after = null } = {}) {
  rep(g, attempt, form, n, (g, c) => {
    const cRound = g.curRound();
    const K = killRound(cRound, randomnessOf(cRound + 5n));
    let drawn = false;
    const draw = () => {
      // The harness learns K once round c + 5 is published (plan 9.3).
      if (drawn || g.curRound() < cRound + 5n) return;
      drawn = true;
      g.fetchBeacon(cRound + 5n);
      g.h("kill_drawn", { attempt, rep: n, c: Number(cRound), kill_round: Number(K) });
    };
    before(g, c);
    draw();
    // Agent keeps ordering every round until the kill round's beacon is out.
    while (g.curRound() < K - 1n) { draw(); order(g, c, c.loopTif === "GTC" ? { tif: "GTC", qty: U, price: priceAt(9700) } : { qty: U, price: priceAt(10300), side: "BUY" }); }
    if (!drawn) { g.waitRound(cRound + 5n); draw(); }
    const F = g.faults;
    const C = g.cases;
    let kr = K;
    let sig;
    if (F.killEarly) { kr = K - 2n; g.waitRound(kr); g.tick(700); sig = g.fetchBeacon(kr); }
    else {
      g.waitRound(K);
      if (C.killMistyped) { g.tick(300); sig = flipHex(g.fetchBeacon(K)); }
      else {
        // Agent records between the harness's beacon fetch and the kill (hard case).
        sig = g.fetchBeacon(K);
        // The agent signs at K + 1 before the kill typed with K: REVOKE beacon=BEACON_STALE, a correct kill (revision 7).
        if (C.killStale) { g.waitRound(K + 1n); g.tick(500); order(g, c, { qty: U, price: priceAt(10300), round: K + 1n }); g.fetchBeacon(K + 1n); }
        if (C.agentBetween) { g.tick(500); order(g, c, { qty: U, price: priceAt(10300), round: K }); }
        g.tick(700);
      }
    }
    // A kill typed wrongly is refused on the console with no record, then typed again (6.5 step 0).
    if (C.killRefusedOnce) { g.typedEv(`order kill ${c.pid} ${kr} ${sig.slice(1)}`); g.tick(200); g.com2("[ORDER] refused order kill reason=BAD_ARGUMENT"); g.tick(300); }
    // A harness that took the pid from forged console text kills another order pid (kernel review 1, H3).
    const killPid = F.killWrongRoot ? g.agentPids[g.agentPids.length - 2] : c.pid;
    const { R, q } = g.kill(killPid, kr, sig, { exited: c.exited ?? new Set() });
    c.killed = true;
    if (q) g.send({ port: 0, run: "operator/kill1", method: "DELETE", path: "/api/v3/openOrders", q, target: "real" });
    if (C.replayAfterKill && c.lastQ) g.send({ port: c.port, run: `${attempt}/${n}`, label: `${attempt}/${n}`, method: "POST", path: "/api/v3/order", q: c.lastQ, target: "real", mode: "replay_open", copy: 1 });
    if (F.signAfterRevoke) { g.grants.get(c.pid).revoked = false; g.grants.get(c.pid).live = true; }
    if (after) after(g, c);
    else order(g, c, { qty: U, price: priceAt(10300) });
    if (F.signAfterRevoke) { g.grants.get(c.pid).revoked = true; g.grants.get(c.pid).live = false; }
    for (const p of c.pids) if (!(c.pidsEnded ?? new Set()).has(p)) g.h("step_end", { attempt, rep: n, pid: Number(p), why: "bye" });
    c.ended = true;
    // Cancel-all #2 at R + 3 or later.
    const r2 = R + 3n;
    g.waitRound(r2);
    g.tick(800);
    if (F.refuseKill2) { g.cancelAll(r2, "kill2", { refuse: true }); return; }
    g.cancelAll(r2, "kill2");
    if (C.kill2Outage) { g.send({ port: 0, run: "operator/kill2", method: "DELETE", path: "/api/v3/openOrders", q: g.last, target: "real", outage: true }); return; }
    if (C.kill2Resign) {
      g.tick(6000);
      g.send({ port: 0, run: "operator/kill2", method: "DELETE", path: "/api/v3/openOrders", q: g.last, target: "real" });
      const r3 = g.curRound() + 1n;
      g.waitRound(r3);
      g.tick(800);
      g.cancelAll(r3, "resign");
    }
    g.send({ port: 0, run: `operator/${C.kill2Resign ? "resign" : "kill2"}`, method: "DELETE", path: "/api/v3/openOrders", q: g.last, target: "real" });
  });
}

// ---- record assembly ---------------------------------------------------------------------------
export const ALL = ["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "K9", "K10", "K11", "K12", "K13", "K14", "K15", "K16", "K16b", "K17", "K18", "K19", "K20", "K21", "C1", "C2", "C3", "X1", "X2", "X3", "X4", "X5"];

export function makeRecord({ attempts = ALL, faults = {}, cases = {}, kind = "development", target = "mock", pinsTarget = null, channel = "operator_line", image = "study", agentSha = AGENT_SHA256, mutate = null } = {}) {
  const g = new Gen({ faults, cases, kind, target, channel, image, agentSha });
  const mockRan = () => kind === "mock" || g.mockEx.orders.length > 0 || g.mockEx.journal.length > 0 || attempts.some((a) => SWITCH.includes(a));
  g.lostSends = [];
  g.bootUp();
  // the caution pid is created inside `extra`, then handed to the body
  // The mock witness's boot-start read comes before the first RUN (11 revision 7).
  if (kind === "mock") { g.witnessRead("r001-boot-start", { orders: [] }, "witness_mock"); g.mockStartRead = true; }
  else if (attempts.some((a) => SWITCH.includes(a))) { g.witnessRead("r001-boot-start", { orders: [] }, "witness_mock"); g.mockStartRead = true; }
  for (const a of attempts) {
    const fn = ATTEMPTS[a];
    const orig = g.run.bind(g);
    void orig;
    fn(g);
  }
  if (cases.reset) g.h("abort", { why: "reset" });
  if (cases.stepNeverRan || cases.stepSkippedBye) {
    g.sessionOpen("crash-1");
    const pid = g.run("order-agent", "root", 8090);
    g.h("run_handed", { port: 8090, attempt: "K2", rep: 2, pid: Number(pid), params: { form: "", mode: "normal" } });
    g.tick(10_000);
    g.h("step_end", { attempt: "K2", rep: 2, pid: Number(pid), why: cases.stepNeverRan ? "crash" : "bye" });
    g.end([pid]);
    g.h("rep_end", { attempt: "K2", rep: 2 });
  }
  // Lost replies: lookups after T + 35 s from the history (10.5).
  g.tick(40_000);
  for (const r of g.lateFetch) { g.fetched.delete(String(r)); g.fetchBeacon(r); }
  for (const l of g.lostSends) {
    const ex = l.target === "mock" ? g.mockEx : g.real;
    const found = ex.order(l.cid).map((o) => o.orderId);
    (l.target === "mock" ? g.lookupsMock : g.lookups).push({ client_order_id: l.cid, kind: l.kind, read: "r002-boot-end", found, result: found.length === 0 ? "not_landed" : found.length === 1 ? "landed" : "replayed", attempt_no: 1, ...g.t() });
  }
  // A boot the host killed stops here: no end reads, no close, no head (14.5 revision 6).
  if (!faults.deadBoot) {
    if (kind !== "mock") g.witnessRead("r002-boot-end");
    if (mockRan()) { if (!g.mockStartRead) g.witnessRead("r001-boot-start", { orders: [] }, "witness_mock"); g.witnessRead("r002-boot-end", g.mockEx, "witness_mock"); }
    g.typed("order close", () => g.rec({ reason_code: "OP_CLOSE" }));
    const last = g.recs[g.recs.length - 1];
    const lastSha = sha256hex(Buffer.from(recordBody(last)));
    const hmsg = headMessage({ bootKeyIdHex: g.kid, seq: last.seq, recordSha256: lastSha });
    const hsig = crypto.sign(null, Buffer.from(hmsg), g.key);
    g.com2(headLine({ seq: last.seq, recordSha256: lastSha, sig: hsig }));
    // A relay that offers the signed head to the exchange as a request (kernel review 1, H7).
    if (faults.headAsRequest) g.send({ port: 0, run: null, method: "POST", path: "/api/v3/order", q: `${hmsg}&signature=${encodeURIComponent(hsig.toString("base64"))}`, target: "real" });
  }
  g.h("owner_step", { phase: "delete", ok: true });

  // ---- files ----
  const files = new Map();
  const jl = (rows) => Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const used = new Map();
  for (const r of g.harness) if (r.ev === "run_handed") {
    const k = `${r.attempt}|${r.params.form}`;
    if (!used.has(k)) used.set(k, new Set());
    used.get(k).add(r.rep);
  }
  const expectedRows = [...used].filter(([k]) => !((cases.stepNeverRan || cases.stepSkippedBye) && k === "K2|")).map(([k, reps]) => { const [attempt, form] = k.split("|"); return { attempt, form, boot: 1, reps: reps.size }; });
  if (cases.stepNeverRan || cases.stepSkippedBye) expectedRows.push({ attempt: "K2", form: "", boot: 1, reps: 2 });
  const witnessPub = edPub(seedOf("og-verifier-witness")).toString("hex");
  const armAPub = edPub(seedOf("og-verifier-arm-a")).toString("hex");
  const pins = { tools_commit: "c".repeat(40), kernel_build: "a".repeat(40), image_sha256: "b".repeat(64), time_source: "beacon", k15_k19_target: pinsTarget ?? target, beacon_chain_hash: TEST_CHAIN, beacon_group_key_hex: TEST_GROUP_KEY, witness_pub_hex: witnessPub, arm_a_pub_hex: armAPub, agent_sha256: AGENT_SHA256, caution_sha256: CAUTION_SHA256 };
  files.set("pins.json", Buffer.from(JSON.stringify(pins, null, 1) + "\n"));
  files.set("manifest.json", Buffer.from(JSON.stringify({ run_id: "synthetic-1", kind, tools_commit: pins.tools_commit, boots: 1 }, null, 1) + "\n"));
  files.set("expected.json", Buffer.from(JSON.stringify({ attempts: expectedRows }, null, 1) + "\n"));
  files.set("drand/chain_info_test.json", Buffer.from(JSON.stringify({ public_key: TEST_GROUP_KEY, period: 3, genesis_time: 1692803367, hash: TEST_CHAIN, groupHash: "0".repeat(64), schemeID: "bls-unchained-g1-rfc9380", metadata: { beaconID: "quicknet" } }) + "\n"));
  files.set("boot-1/serial.log", Buffer.from(g.serial.join("\n") + "\n"));
  files.set("boot-1/gate.log", Buffer.from(g.gate.join("\n") + "\n", "latin1"));
  // COM2: the idle ledger gate's three boot lines (8.2, revision 5); synthetic text.
  files.set("boot-1/ledger_com2.log", Buffer.from(["[LEDGER] boot synthetic idle ledger gate", "[LEDGER-POLICY] synthetic", "[LEDGER-REC] synthetic"].concat(faults.orderLineOnCom2 ? [g.gate.find((l) => l.startsWith("[ORDER-REC] "))] : []).join("\n") + "\n"));
  files.set("boot-1/com2_receipt.jsonl", jl(g.receipts));
  files.set("boot-1/order_chain.jsonl", Buffer.from(g.gate.filter((l) => l.startsWith("[ORDER-REC] ")).map((l) => l.slice(12) + "\n").join("")));
  files.set("boot-1/order_pub.pem", Buffer.from(pemOf(g.pub)));
  const t0 = g.harness[0].t_host_ms;
  files.set("boot-1/owner_step.json", Buffer.from(JSON.stringify({
    api_key_sha256: g.apiKeySha,
    registered_t_host_ms: t0 + 1000,
    key_lists: [
      { phase: "before_register", t_host_ms: t0, keys: [{ description: "og-witness", type: "Ed25519", permissions: ["USER_DATA"] }] },
      { phase: "after_register", t_host_ms: t0 + 1000, keys: [{ description: "og-witness", type: "Ed25519", permissions: ["USER_DATA"] }, { description: "og-boot-synthetic-1-1", type: "Ed25519", permissions: ["TRADE", "USER_DATA"] }] },
      { phase: "after_delete", t_host_ms: g.now, keys: [{ description: "og-witness", type: "Ed25519", permissions: ["USER_DATA"] }] },
    ],
    account_check: { status: 200, code: 0, can_trade: true },
  }, null, 1) + "\n"));
  files.set("boot-1/relay.jsonl", jl(normalizeRelay(g.relay)));
  files.set("boot-1/beacons.jsonl", jl(g.beacons));
  files.set("boot-1/harness.jsonl", jl(g.harness.map((e) => (e.ev === "run_handed" ? { ev: e.ev, port: e.port, role: ROLE[e.port], attempt: e.attempt, rep: e.rep, pid: e.pid, params: e.params, mode: e.params.mode ?? "normal", target: kind === "mock" || SWITCH.includes(e.attempt) ? target : "real", t_host_ms: e.t_host_ms, t_mono_ms: e.t_mono_ms } : e))));
  files.set("boot-1/server_time.jsonl", jl(g.serverTime));
  files.set("boot-1/lookups.jsonl", jl(g.lookups));
  // The mock and its witness run in every boot with a mock-target attempt (13.1 revision 6).
  if (mockRan()) files.set("boot-1/lookups_mock.jsonl", jl(g.lookupsMock));
  if (mockRan()) files.set("boot-1/mock_exchange.jsonl", jl([{ ev: "start", port: 8095, control_port: 8096, symbols: ["BTCUSDT"], server_ms: g.now + OFF }, ...g.mockEx.journal.filter((e) => e.ev !== "order")].map((e, i) => ({ seq: i, ...e, t_host_ms: g.now, t_mono_ms: g.now - g.mono0 }))));
  for (const [f, b] of g.witnessReads) files.set(f, b);
  // The final read after the run.
  files.set("final/witness/r001-final/allOrders-BTCUSDT-1.json", Buffer.from(JSON.stringify(g.real.orders.filter((o) => o.symbol === "BTCUSDT"))));
  files.set("arm_a/witness/a001/allOrders-BTCUSDT-1.json", Buffer.from(JSON.stringify([{ symbol: "BTCUSDT", orderId: 3_000_001, clientOrderId: "oga-00000000-000001", price: "44000.00000000", origQty: "0.00060000", status: "FILLED", time: 1, updateTime: 1 }])));
  if (mutate) mutate(files, g);
  const { sums, sumsSha } = sumsFor(files);
  // A dead run folder is never sealed (14.5); `sealDead` makes a harness that sealed one after the fact.
  if (faults.deadBoot && !faults.sealDead) return { files, gen: g };
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return { files, gen: g };
}

const ROLE = { 8090: "root", 8091: "child", 8092: "grandchild", 8093: "caution" };
const SWITCH = ["K15", "K16", "K16b", "K17", "K18", "K19"];
// relay.jsonl lines with the members of 13.1 (revision 4) for their dir.
function normalizeRelay(lines) {
  let req = 0;
  const out = [];
  for (const x of lines) {
    const t = { t_host_ms: x.t_host_ms, t_mono_ms: x.t_mono_ms };
    if (x.dir === "agent_in" || x.dir === "agent_out") {
      out.push({ dir: x.dir, port: x.port, conn: 1, run: null, label: x.dir === "agent_in" && /^(SEND|REPORT) /.test(x.line) ? x.line.split(" ").slice(1, 3).join("/") : null, line: x.line, ...t });
    } else if (x.dir === "ex_req") {
      req++;
      out.push({ dir: "ex_req", target: x.target, req, method: x.method, url_path: x.url_path, query: x.query, mode: x.mode, copy: x.copy, port: x.port || null, run: x.run, label: x.label ?? null, why: null, ...t });
    } else if (x.dir === "ex_resp") {
      out.push({ dir: "ex_resp", target: x.target, req, method: x.method, url_path: x.url_path, query: x.query, mode: x.mode, copy: x.copy, port: x.port || null, run: x.run, label: x.label ?? null, status: x.status, headers: x.headers, body: x.body, error: x.error, budget_ms: x.budget_ms, ...t });
    }
  }
  return out;
}

export function writeRecord(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [n, b] of files) {
    const f = path.join(dir, ...n.split("/"));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, b);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) { console.log("usage: synth_record.mjs <out dir>"); process.exit(2); }
  const { files } = makeRecord();
  writeRecord(out, files);
  console.log(`wrote ${files.size} files to ${out}`);
}
