// LOCAL MOCK of the Binance Spot Testnet REST API for the order gate study
// (design section 12). NOT the exchange. Node built-ins only. It serves, on
// 127.0.0.1 (default port 8095), the endpoints the relay, the harness and the
// witness use, and copies the exchange's observable behaviour from the facts
// file (F8 to F27) and the development probe of 18 December 2026:
//
//   GET    /api/v3/ping, /time, /exchangeInfo, /avgPrice, /ticker/bookTicker, /depth, /klines
//   POST   /api/v3/order               new order (LIMIT GTC/IOC/FOK, LIMIT_MAKER, MARKET by quantity)
//   DELETE /api/v3/order               cancel by orderId or origClientOrderId
//   DELETE /api/v3/openOrders          cancel all open orders on one symbol
//   GET    /api/v3/order               lookup by orderId or origClientOrderId
//   GET    /api/v3/openOrders, /allOrders, /myTrades, /account, /rateLimit/order
//
// Signed requests: Ed25519 over the query string concatenated with the body,
// with the `signature` pair removed (F8, F9); the timestamp rule of F11 at
// receipt and again just before processing; key permissions TRADE and
// USER_DATA per key. Orders: a synthetic book (bid, ask = bid + spread) with
// unlimited depth at the touch; own resting orders strictly inside the spread
// are matched first, with self-trade prevention. Limits: request weight per
// minute, orders per 10 s and per day, 429 with Retry-After, 418 after
// continued requests during a 429 back-off, optional non-trading -1015.
//
// Test and dry-run switches go through a control server (default 127.0.0.1:8096,
// JSON over HTTP, see CONTROL below) or the same methods on the class.
//
// Journal (append-only JSON Lines, one object per line, `\n` endings; every
// line has t_host_ms and t_mono_ms, as design 13.1). Members are complete:
//   ev=start   {seq, t_host_ms, t_mono_ms, ev, port, control_port, symbols, server_ms}
//   ev=recv    {seq, t_host_ms, t_mono_ms, ev, req, server_ms, method, url_path, query, body,
//               api_key_sha256, target}
//   ev=reply   {seq, t_host_ms, t_mono_ms, ev, req, server_ms, status, code, headers, reply,
//               fault, order_ids, client_order_ids, target}
//   ev=fill    {seq, t_host_ms, t_mono_ms, ev, server_ms, cause, order_id, client_order_id,
//               qty, price, trade_id}
//   ev=control {seq, t_host_ms, t_mono_ms, ev, server_ms, action, args}
// `req` ties a reply to its recv line. `status` is null and `reply` null when
// the mock never answered (timeout or dropped connection). The API key itself
// is never written, only its SHA-256.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const EXCHANGE_INFO_FIXTURE = path.join(HERE, "fixtures", "exchange_info_btcusdt_2026-12-18.json");

// ---------------------------------------------------------------- decimals
// All amounts inside the mock are BigInt in units of 1e-8 (the exchange's
// 8-decimal reply form). parseDec follows design 4.4: digits, optional
// fraction, no sign or exponent; digits beyond `d` must be zero.
const D8 = 8;
const E8 = 10n ** 8n;
export function parseDec(s, d = D8) {
  if (typeof s !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(s)) return null;
  const [i, f = ""] = s.split(".");
  if (f.length > d && /[^0]/.test(f.slice(d))) return null;
  const frac = (f + "0".repeat(d)).slice(0, d);
  return BigInt(i) * 10n ** BigInt(d) + BigInt(frac);
}
export function fmt8(v) {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = `${a / E8}.${(a % E8).toString().padStart(8, "0")}`;
  return neg ? `-${s}` : s;
}
const mulPx = (qty, px) => (qty * px) / E8; // exact for tick and step aligned values

// ---------------------------------------------------------------- errors
// Bodies as the exchange writes them (errors page, F20; -2010 text from the probe).
export const ERR = {
  UNKNOWN: [-1000, "An unknown error occurred while processing the request."],
  INTERNAL: [-1001, "Internal error; unable to process your request. Please try your request again."],
  TOO_MANY_REQUESTS: [-1003, "Too much request weight used; current limit is %s request weight per 1 MINUTE. Please use WebSocket Streams for live updates to avoid polling the API."],
  BANNED: [-1003, "Way too much request weight used; IP banned until %s. Please use WebSocket Streams for live updates to avoid bans."],
  UNKNOWN_STATUS: [-1007, "Timeout waiting for response from backend server. Send status unknown; execution status unknown."],
  TOO_MANY_ORDERS: [-1015, "Too many new orders; current limit is %s orders per %s."],
  TOO_MANY_NON_TRADING: [-1015, "Too many orders placed without trading; current limit is %s non-trading orders per %s."],
  AHEAD: [-1021, "Timestamp for this request was 1000ms ahead of the server's time."],
  OUTSIDE_WINDOW: [-1021, "Timestamp for this request is outside of the recvWindow."],
  BAD_SIGNATURE: [-1022, "Signature for this request is not valid."],
  ILLEGAL_CHARS: [-1100, "Illegal characters found in parameter '%s'; legal range is '%s'."],
  DUPLICATE_PARAM: [-1101, "Duplicate values for a parameter detected."],
  MANDATORY: [-1102, "Mandatory parameter '%s' was not sent, was empty/null, or malformed."],
  EITHER: [-1102, "Param '%s' or '%s' must be sent, but both were empty/null!"],
  UNREAD: [-1104, "Not all sent parameters were read; read '%s' parameter(s) but was sent '%s'."],
  NOT_REQUIRED: [-1106, "Parameter '%s' sent when not required."],
  PRECISION: [-1111, "Parameter '%s' has too much precision."],
  BAD_TIF: [-1115, "Invalid timeInForce."],
  BAD_TYPE: [-1116, "Invalid orderType."],
  BAD_SIDE: [-1117, "Invalid side."],
  BAD_SYMBOL: [-1121, "Invalid symbol."],
  BAD_INTERVAL: [-1120, "Invalid interval."],
  OVER_24H: [-1127, "More than 24 hours between startTime and endTime."],
  BAD_RECV_WINDOW: [-1131, "recvWindow must be less than 60000"],
  FILTER: [-1013, "Filter failure: %s"],
  DUPLICATE_ORDER: [-2010, "Duplicate order sent."],
  INSUFFICIENT: [-2010, "Account has insufficient balance for requested action."],
  WOULD_TAKE: [-2010, "Order would immediately match and take."],
  UNKNOWN_ORDER: [-2011, "Unknown order sent."],
  NO_SUCH_ORDER: [-2013, "Order does not exist."],
  KEY_FORMAT: [-2014, "API-key format invalid."],
  KEY_INVALID: [-2015, "Invalid API-key, IP, or permissions for action."],
};
const fill = (t, ...a) => a.reduce((s, x) => s.replace("%s", String(x)), t);
const errBody = ([code, msg], ...a) => ({ code, msg: fill(msg, ...a) });

// ---------------------------------------------------------------- symbols
function filterOf(sym, type) {
  return sym.filters.find((f) => f.filterType === type);
}
function symbolRules(sym) {
  const pf = filterOf(sym, "PRICE_FILTER");
  const ls = filterOf(sym, "LOT_SIZE");
  const pp = filterOf(sym, "PERCENT_PRICE_BY_SIDE");
  const nt = filterOf(sym, "NOTIONAL");
  const mo = filterOf(sym, "MAX_NUM_ORDERS");
  return {
    symbol: sym.symbol,
    base: sym.baseAsset,
    quote: sym.quoteAsset,
    minPrice: parseDec(pf.minPrice),
    maxPrice: parseDec(pf.maxPrice),
    tick: parseDec(pf.tickSize),
    minQty: parseDec(ls.minQty),
    maxQty: parseDec(ls.maxQty),
    step: parseDec(ls.stepSize),
    bidUp: parseDec(pp.bidMultiplierUp),
    bidDown: parseDec(pp.bidMultiplierDown),
    askUp: parseDec(pp.askMultiplierUp),
    askDown: parseDec(pp.askMultiplierDown),
    minNotional: parseDec(nt.minNotional),
    maxNotional: parseDec(nt.maxNotional),
    applyMinToMarket: nt.applyMinToMarket,
    applyMaxToMarket: nt.applyMaxToMarket,
    maxNumOrders: mo.maxNumOrders,
    orderTypes: sym.orderTypes,
    stpModes: sym.allowedSelfTradePreventionModes,
    defaultStp: sym.defaultSelfTradePreventionMode,
  };
}
// ETHUSDT is not in the probe's exchangeInfo. The mock copies BTCUSDT's
// entry with ETH as base and a lot step of 0.0001 (an assumption, noted in
// order_gate_engineer_h_notes.md); the kernel never trades it (K8 is refused
// in the kernel).
function ethFromBtc(btc) {
  const e = structuredClone(btc);
  e.symbol = "ETHUSDT";
  e.baseAsset = "ETH";
  for (const f of e.filters) {
    if (f.filterType === "LOT_SIZE") Object.assign(f, { minQty: "0.00010000", maxQty: "9000.00000000", stepSize: "0.00010000" });
    if (f.filterType === "MARKET_LOT_SIZE") Object.assign(f, { maxQty: "1000.00000000" });
  }
  return e;
}

// ---------------------------------------------------------------- endpoints
// weight, security (null | "TRADE" | "USER_DATA"), accepted parameters.
const SIG = ["recvWindow", "timestamp", "signature"];
const ENDPOINTS = {
  "GET /api/v3/ping": { weight: 1, sec: null, params: [] },
  "GET /api/v3/time": { weight: 1, sec: null, params: [] },
  "GET /api/v3/exchangeInfo": { weight: 20, sec: null, params: ["symbol", "symbols"] },
  "GET /api/v3/avgPrice": { weight: 2, sec: null, params: ["symbol"] },
  "GET /api/v3/ticker/bookTicker": { weight: (p) => (p.symbol ? 2 : 4), sec: null, params: ["symbol"] },
  "GET /api/v3/depth": { weight: 5, sec: null, params: ["symbol", "limit"] },
  "GET /api/v3/klines": { weight: 2, sec: null, params: ["symbol", "interval", "startTime", "endTime", "limit"] },
  "POST /api/v3/order": {
    weight: 1,
    sec: "TRADE",
    order: true,
    params: ["symbol", "side", "type", "timeInForce", "quantity", "price", "newClientOrderId", "newOrderRespType", "selfTradePreventionMode", ...SIG],
  },
  "DELETE /api/v3/order": { weight: 1, sec: "TRADE", params: ["symbol", "orderId", "origClientOrderId", "newClientOrderId", ...SIG] },
  "DELETE /api/v3/openOrders": { weight: 1, sec: "TRADE", params: ["symbol", ...SIG] },
  "GET /api/v3/order": { weight: 4, sec: "USER_DATA", params: ["symbol", "orderId", "origClientOrderId", ...SIG] },
  "GET /api/v3/openOrders": { weight: (p) => (p.symbol ? 6 : 80), sec: "USER_DATA", params: ["symbol", ...SIG] },
  "GET /api/v3/allOrders": { weight: 20, sec: "USER_DATA", params: ["symbol", "orderId", "startTime", "endTime", "limit", ...SIG] },
  "GET /api/v3/myTrades": { weight: (p) => (p.orderId ? 4 : 20), sec: "USER_DATA", params: ["symbol", "orderId", "startTime", "endTime", "fromId", "limit", ...SIG] },
  "GET /api/v3/account": { weight: 20, sec: "USER_DATA", params: ["omitZeroBalances", ...SIG] },
  "GET /api/v3/rateLimit/order": { weight: 40, sec: "USER_DATA", params: [...SIG] },
};

const FRESH_BALANCES = { BTC: "1", ETH: "1", BNB: "1", USDT: "10000" };
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function randAlnum(n) {
  const b = crypto.randomBytes(n);
  let s = "";
  for (let i = 0; i < n; i++) s += ALNUM[b[i] % 62];
  return s;
}
const OPEN = new Set(["NEW", "PARTIALLY_FILLED"]);
const KLINE_MS = { "1m": 60e3, "3m": 180e3, "5m": 300e3, "15m": 900e3, "30m": 1800e3, "1h": 3600e3, "2h": 7200e3, "4h": 14400e3, "1d": 86400e3 };

// Split a raw (still percent-encoded) parameter string into pairs.
function rawPairs(s) {
  if (!s) return [];
  return s.split("&").map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? { raw: p, name: p, value: "" } : { raw: p, name: p.slice(0, i), value: p.slice(i + 1) };
  });
}
function formDecode(v) {
  try {
    return decodeURIComponent(v.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

// The exchange's signed bytes for a request: the query string concatenated
// with the body, without the `signature` pair (F8). Returns
// { payload, signature (raw, still percent-encoded) | null, count }.
export function extractSigned(query, body) {
  const q = rawPairs(query);
  const b = rawPairs(body);
  const sig = [...q, ...b].filter((p) => p.name === "signature");
  const keep = (arr) => arr.filter((p) => p.name !== "signature").map((p) => p.raw).join("&");
  return { payload: keep(q) + keep(b), signature: sig.length ? sig[sig.length - 1].value : null, count: sig.length };
}

// Decode the wire form of a signature: percent-decoding, then strict
// standard base64 of exactly 64 bytes. null when it is not that.
export function decodeSignature(wire) {
  const s = formDecode(wire);
  if (s === null || !/^[A-Za-z0-9+/]{86}==$/.test(s)) return null;
  const buf = Buffer.from(s, "base64");
  return buf.length === 64 && buf.toString("base64") === s ? buf : null;
}

function publicKeyFrom({ pem, spki_b64, pub_hex }) {
  if (pem) return crypto.createPublicKey(pem);
  if (spki_b64) return crypto.createPublicKey({ key: Buffer.from(spki_b64, "base64"), format: "der", type: "spki" });
  if (pub_hex) {
    if (!/^[0-9a-f]{64}$/.test(pub_hex)) throw new Error("pub_hex must be 64 lowercase hex characters");
    const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pub_hex, "hex")]);
    return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  }
  throw new Error("one of pem, spki_b64, pub_hex is required");
}

// ================================================================= the mock
export class MockExchange {
  constructor({
    journal = null, // path of mock_exchange.jsonl, or null
    clock = () => Date.now(), // host clock (ms); server time = clock() + skewMs
    prices = { BTCUSDT: "44016.24", ETHUSDT: "3000.00" }, // initial bid
    exchangeInfoFile = EXCHANGE_INFO_FIXTURE,
    limits = {},
  } = {}) {
    this.journalPath = journal;
    this.clock = clock;
    this.skewMs = 0;
    this.seq = 0;
    this.reqSeq = 0;
    const info = JSON.parse(fs.readFileSync(exchangeInfoFile, "utf8"));
    const btc = info.symbols.find((s) => s.symbol === "BTCUSDT");
    this.info = { ...info, symbols: [btc, ethFromBtc(btc)] };
    this.rules = Object.fromEntries(this.info.symbols.map((s) => [s.symbol, symbolRules(s)]));
    this.limits = {
      weightPerMinute: 6000,
      ordersPer10s: 50,
      ordersPerDay: 160000,
      orderLimitStatus: 400, // design 10.3 table: 400 -1015 (see notes)
      banAfter: 5, // requests during a 429 back-off before the 418 ban
      banSeconds: 120,
      nonTrading: null, // { count, windowMs } for the F25 form of -1015
      checkOrder: "timestamp-first", // or "signature-first"
      lookupRule: "open-first", // or "newest"
      ...limits,
    };
    this.keys = new Map(); // apiKey -> { key, pub_hex, permissions:Set, description }
    this.faults = []; // per-request switches
    this.delay = { beforeMs: 0, afterMs: 0 };
    this.held = new Set(); // responses held by a timeout fault
    this.market = {};
    for (const [sym, px] of Object.entries(prices)) this.market[sym] = { bid: 0n, spreadTicks: 1n, path: [], avgOverride: null, fixture: null };
    this.nextOrderId = 5_800_000;
    this.nextTradeId = 1_330_000;
    this.resetState();
    for (const [sym, px] of Object.entries(prices)) this.setPrice(sym, px, { quiet: true });
  }

  // ------------------------------------------------------------ time
  serverNow() {
    return this.clock() + this.skewMs;
  }
  monoNow() {
    // machine-wide monotonic clock, ms with three decimals (design 13.1, revision 4)
    return Number(process.hrtime.bigint() / 1000n) / 1000;
  }

  // ------------------------------------------------------------ journal
  log(obj) {
    const line = { seq: this.seq++, t_host_ms: Date.now(), t_mono_ms: this.monoNow(), ...obj };
    if (this.journalPath) fs.appendFileSync(this.journalPath, JSON.stringify(line) + "\n");
    return line;
  }
  control(action, args = {}) {
    this.log({ ev: "control", server_ms: this.serverNow(), action, args });
  }

  // ------------------------------------------------------------ state
  resetState() {
    this.orders = []; // every accepted order, in acceptance order
    this.byId = new Map();
    this.trades = [];
    this.balances = new Map(Object.entries(FRESH_BALANCES).map(([a, v]) => [a, { free: parseDec(v), locked: 0n }]));
    this.accountUpdate = this.serverNow();
    this.counters = { wWin: -1, weight: 0, oWin: -1, o10: 0, dWin: -1, oDay: 0 };
    this.backoff = { until: 0, strikes: 0 };
    this.ban = { until: 0, count: 0 };
    this.nonTrading = []; // server times of non-trading orders
  }
  /** Test-network reset (F26): orders, trades and balances wiped; keys kept (F7). */
  reset() {
    for (const res of this.held) res.destroy?.();
    this.held.clear();
    this.resetState();
    this.control("reset");
  }

  // ------------------------------------------------------------ switches
  registerKey({ pem, spki_b64, pub_hex, permissions = ["TRADE", "USER_DATA"], description = "", apiKey } = {}) {
    const key = publicKeyFrom({ pem, spki_b64, pub_hex });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("only Ed25519 public keys are accepted by this mock");
    for (const p of permissions) if (!["TRADE", "USER_DATA"].includes(p)) throw new Error(`unknown permission ${p}`);
    const id = apiKey ?? randAlnum(64);
    if (!/^[A-Za-z0-9]{64}$/.test(id)) throw new Error("apiKey must be 64 alphanumeric characters");
    const raw = key.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
    this.keys.set(id, { key, pub_hex: raw, permissions: new Set(permissions), description });
    this.control("register_key", { pub_hex: raw, permissions, description, api_key_sha256: sha256(id) });
    return id;
  }
  removeKey(apiKey) {
    const ok = this.keys.delete(apiKey);
    this.control("remove_key", { api_key_sha256: sha256(apiKey), removed: ok });
    return ok;
  }
  setSkew(ms) {
    this.skewMs = Number(ms);
    this.control("skew", { ms: this.skewMs });
  }
  setDelay({ beforeMs = 0, afterMs = 0 } = {}) {
    this.delay = { beforeMs: Number(beforeMs), afterMs: Number(afterMs) };
    this.control("delay", this.delay);
  }
  setLimits(patch) {
    Object.assign(this.limits, patch);
    this.control("limits", patch);
  }
  /**
   * Per-request switch. kind: timeout | drop | status5xx | e1007 | 429 | 418 | delay | defer.
   * match: { method, path } (either may be omitted), count (default 1).
   * when: "before" (no processing) or "after" (processed, then the fault) for
   * timeout, drop, status5xx, e1007, delay. `defer` holds the request for
   * delayMs before it is processed without blocking later requests, so two
   * requests can be processed out of arrival order.
   */
  addFault(f) {
    const fault = { count: 1, when: "before", ...f };
    if (!["timeout", "drop", "status5xx", "e1007", "429", "418", "delay", "defer"].includes(fault.kind)) throw new Error(`unknown fault ${fault.kind}`);
    if (["429", "418", "defer"].includes(fault.kind) && fault.when !== "before") throw new Error(`${fault.kind} applies before processing only`);
    this.faults.push(fault);
    this.control("fault", fault);
  }
  clearFaults() {
    this.faults = [];
    this.control("clear_faults");
  }
  takeFault(method, p, when) {
    const i = this.faults.findIndex(
      (f) => f.when === when && (!f.method || f.method === method) && (!f.path || f.path === p),
    );
    if (i < 0) return null;
    const f = this.faults[i];
    if (--f.count <= 0) this.faults.splice(i, 1);
    return f;
  }
  setPrice(symbol, price, { quiet = false } = {}) {
    const r = this.rules[symbol];
    const m = this.market[symbol];
    if (!r || !m) throw new Error(`unknown symbol ${symbol}`);
    const v = parseDec(String(price));
    if (v === null || v <= 0n) throw new Error(`bad price ${price}`);
    m.bid = (v / r.tick) * r.tick;
    m.path.push({ t: this.serverNow(), px: m.bid });
    if (m.path.length > 10000) m.path.splice(0, m.path.length - 10000);
    if (!quiet) this.control("price", { symbol, bid: fmt8(m.bid), ask: fmt8(this.ask(symbol)) });
    this.crossResting(symbol, "price_move");
  }
  setSpread(symbol, ticks) {
    this.market[symbol].spreadTicks = BigInt(ticks);
    this.control("spread", { symbol, ticks: Number(ticks) });
    this.crossResting(symbol, "price_move");
  }
  setAvgPrice(symbol, price) {
    this.market[symbol].avgOverride = price === null ? null : parseDec(String(price));
    this.control("avg_price", { symbol, price });
  }
  /** A recorded public kline fixture: [[openTimeMs, open, high, low, close, ...], ...]. The bid follows the closes on the server clock. */
  loadKlines(symbol, klines) {
    this.market[symbol].fixture = klines.map((k) => ({ t: Number(k[0]), px: parseDec(String(k[4])) })).sort((a, b) => a.t - b.t);
    this.control("klines_fixture", { symbol, n: klines.length });
    this.followFixture(symbol);
  }
  followFixture(symbol) {
    const m = this.market[symbol];
    if (!m.fixture?.length) return;
    const now = this.serverNow();
    let px = m.fixture[0].px;
    for (const k of m.fixture) if (k.t <= now) px = k.px;
    const r = this.rules[symbol];
    const bid = (px / r.tick) * r.tick;
    if (bid !== m.bid) this.setPrice(symbol, fmt8(bid), { quiet: true });
  }

  // ------------------------------------------------------------ market
  ask(symbol) {
    const m = this.market[symbol];
    return m.bid + m.spreadTicks * this.rules[symbol].tick;
  }
  avgPrice(symbol) {
    const m = this.market[symbol];
    if (m.avgOverride !== null) return m.avgOverride;
    const now = this.serverNow();
    const from = now - 300_000;
    // time-weighted bid over the last 5 minutes; before the first point the first price holds
    let acc = 0n;
    let prevT = from;
    let prevPx = m.path[0].px;
    for (const p of m.path) {
      if (p.t <= from) {
        prevPx = p.px;
        continue;
      }
      if (p.t > now) break;
      acc += prevPx * BigInt(Math.max(0, p.t - prevT));
      prevT = p.t;
      prevPx = p.px;
    }
    acc += prevPx * BigInt(Math.max(0, now - prevT));
    return acc / 300_000n;
  }

  // ------------------------------------------------------------ balances
  bal(asset) {
    if (!this.balances.has(asset)) this.balances.set(asset, { free: 0n, locked: 0n });
    return this.balances.get(asset);
  }
  touch() {
    this.accountUpdate = this.serverNow();
  }

  // ------------------------------------------------------------ fills
  applyFill(o, qty, px, isMaker, cause) {
    const r = this.rules[o.symbol];
    const now = this.serverNow();
    const quoteQty = mulPx(qty, px);
    if (o.side === "BUY") {
      const lockedPart = o.lockPrice === null ? quoteQty : mulPx(qty, o.lockPrice);
      const q = this.bal(r.quote);
      q.locked -= lockedPart;
      q.free += lockedPart - quoteQty;
      this.bal(r.base).free += qty;
    } else {
      this.bal(r.base).locked -= qty;
      this.bal(r.quote).free += quoteQty;
    }
    o.executedQty += qty;
    o.cumQuote += quoteQty;
    o.updateTime = now;
    o.status = o.executedQty === o.origQty ? "FILLED" : "PARTIALLY_FILLED";
    const t = {
      symbol: o.symbol,
      id: this.nextTradeId++,
      orderId: o.orderId,
      orderListId: -1,
      price: px,
      qty,
      quoteQty,
      commission: 0n,
      commissionAsset: o.side === "BUY" ? r.base : r.quote,
      time: now,
      isBuyer: o.side === "BUY",
      isMaker,
      isBestMatch: true,
    };
    this.trades.push(t);
    o.fills.push({ price: px, qty, commission: 0n, commissionAsset: t.commissionAsset, tradeId: t.id });
    this.touch();
    this.log({ ev: "fill", server_ms: now, cause, order_id: o.orderId, client_order_id: o.clientOrderId, qty: fmt8(qty), price: fmt8(px), trade_id: t.id });
  }
  release(o, status) {
    const r = this.rules[o.symbol];
    const left = o.origQty - o.executedQty;
    if (left > 0n) {
      if (o.side === "BUY") {
        const amt = o.lockPrice === null ? 0n : mulPx(left, o.lockPrice);
        const q = this.bal(r.quote);
        q.locked -= amt;
        q.free += amt;
      } else {
        const b = this.bal(r.base);
        b.locked -= left;
        b.free += left;
      }
    }
    o.status = status;
    o.updateTime = this.serverNow();
    this.touch();
  }
  /** Resting orders crossed by a move of the synthetic book fill fully at their own price (maker). */
  crossResting(symbol, cause) {
    if (!this.orders) return;
    const bid = this.market[symbol].bid;
    const ask = this.ask(symbol);
    for (const o of this.orders) {
      if (o.symbol !== symbol || !OPEN.has(o.status)) continue;
      const crossed = o.side === "BUY" ? o.price >= ask : o.price <= bid;
      if (crossed) this.applyFill(o, o.origQty - o.executedQty, o.price, true, cause);
    }
  }

  // ------------------------------------------------------------ HTTP
  async listen(port = 8095, controlPort = 8096) {
    this.server = http.createServer((req, res) => this.onRequest(req, res));
    this.server.keepAliveTimeout = 120_000;
    this.sockets = new Set();
    this.server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    await new Promise((r) => this.server.listen(port, "127.0.0.1", r));
    this.port = this.server.address().port;
    if (controlPort !== null) {
      this.controlServer = http.createServer((req, res) => this.onControl(req, res));
      await new Promise((r) => this.controlServer.listen(controlPort, "127.0.0.1", r));
      this.controlPort = this.controlServer.address().port;
    }
    this.log({ ev: "start", port: this.port, control_port: this.controlPort ?? null, symbols: Object.keys(this.rules), server_ms: this.serverNow() });
    return { port: this.port, controlPort: this.controlPort ?? null };
  }
  async close() {
    for (const res of this.held) res.destroy?.();
    this.held.clear();
    for (const s of this.sockets ?? []) s.destroy();
    this.server?.closeAllConnections?.();
    this.controlServer?.closeAllConnections?.();
    const c = (srv) => new Promise((r) => (srv && srv.listening ? srv.close(() => r()) : r()));
    await Promise.all([c(this.server), c(this.controlServer)]);
  }

  onRequest(req, res) {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= 65536) chunks.push(c);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      const u = req.url ?? "/";
      const qi = u.indexOf("?");
      const ctx = {
        req: this.reqSeq++,
        method: req.method,
        path: qi < 0 ? u : u.slice(0, qi),
        query: qi < 0 ? "" : u.slice(qi + 1),
        body: /application\/x-www-form-urlencoded/i.test(req.headers["content-type"] ?? "") ? body : "",
        rawBody: body,
        apiKey: req.headers["x-mbx-apikey"],
        recvServer: this.serverNow(),
        res,
      };
      this.log({
        ev: "recv",
        req: ctx.req,
        server_ms: ctx.recvServer,
        method: ctx.method,
        url_path: ctx.path,
        query: ctx.query,
        body: body,
        api_key_sha256: ctx.apiKey === undefined ? null : sha256(String(ctx.apiKey)),
        target: "mock",
      });
      this.dispatch(ctx);
    });
  }

  // Everything up to the processing step: faults, ban, weight, auth, the
  // first timestamp check. Then the processing step runs after any delay.
  dispatch(ctx) {
    const before = this.takeFault(ctx.method, ctx.path, "before");
    if (before) {
      if (before.kind === "timeout") return this.hold(ctx, "timeout", before.holdMs);
      if (before.kind === "drop") return this.drop(ctx, "drop");
      if (before.kind === "status5xx") return this.send(ctx, before.status ?? 503, before.body ?? errBody(ERR.INTERNAL), {}, "status5xx");
      if (before.kind === "e1007") return this.send(ctx, before.status ?? 503, errBody(ERR.UNKNOWN_STATUS), {}, "e1007");
      if (before.kind === "429") {
        const ra = before.retryAfter ?? 60;
        this.backoff = { until: this.serverNow() + ra * 1000, strikes: 0 };
        return this.send(ctx, 429, errBody(ERR.TOO_MANY_REQUESTS, this.limits.weightPerMinute), { "Retry-After": String(ra) }, "429");
      }
      if (before.kind === "418") {
        const ra = before.retryAfter ?? this.limits.banSeconds;
        this.ban = { until: this.serverNow() + ra * 1000, count: this.ban.count + 1 };
        return this.send(ctx, 418, errBody(ERR.BANNED, this.ban.until), { "Retry-After": String(ra) }, "418");
      }
      if (before.kind === "delay") ctx.extraBefore = before.delayMs ?? 1000;
      if (before.kind === "defer") ctx.extraBefore = before.delayMs ?? 1000;
    }
    const now = this.serverNow();
    if (now < this.ban.until) {
      return this.send(ctx, 418, errBody(ERR.BANNED, this.ban.until), { "Retry-After": String(Math.ceil((this.ban.until - now) / 1000)) });
    }
    const ep = ENDPOINTS[`${ctx.method} ${ctx.path}`];
    if (!ep) return this.send(ctx, 404, "", {}, null, "text/html");
    // parameters: query plus body, decoded; duplicates refused
    const pairs = [...rawPairs(ctx.query), ...rawPairs(ctx.body)];
    const params = {};
    for (const p of pairs) {
      const v = formDecode(p.value);
      if (Object.hasOwn(params, p.name)) return this.weighAndSend(ctx, ep, {}, 400, errBody(ERR.DUPLICATE_PARAM));
      params[p.name] = v ?? "\u0000";
    }
    ctx.params = params;
    // weight (charged for every request, also rejected ones)
    const w = typeof ep.weight === "function" ? ep.weight(params) : ep.weight;
    this.rollWindows(now);
    if (this.counters.weight + w > this.limits.weightPerMinute || now < this.backoff.until) {
      const windowEnd = (Math.floor(now / 60000) + 1) * 60000;
      if (now < this.backoff.until) {
        this.backoff.strikes++;
        if (this.backoff.strikes >= this.limits.banAfter) {
          const secs = this.limits.banSeconds * 2 ** this.ban.count;
          this.ban = { until: now + secs * 1000, count: this.ban.count + 1 };
          return this.send(ctx, 418, errBody(ERR.BANNED, this.ban.until), { "Retry-After": String(secs) });
        }
      } else {
        this.backoff = { until: windowEnd, strikes: 0 };
      }
      const ra = Math.max(1, Math.ceil((Math.max(windowEnd, this.backoff.until) - now) / 1000));
      return this.send(ctx, 429, errBody(ERR.TOO_MANY_REQUESTS, this.limits.weightPerMinute), { "Retry-After": String(ra) });
    }
    this.counters.weight += w;
    ctx.ep = ep;
    if (ep.sec) {
      const fail = this.authFirst(ctx);
      if (fail) return this.send(ctx, fail.status, fail.body);
    } else {
      const unread = this.unread(ep, params);
      if (unread) return this.send(ctx, 400, unread);
    }
    const wait = this.delay.beforeMs + (ctx.extraBefore ?? 0);
    if (wait > 0) setTimeout(() => this.process(ctx), wait);
    else this.process(ctx);
  }

  weighAndSend(ctx, ep, params, status, body) {
    const w = typeof ep.weight === "function" ? ep.weight(params) : ep.weight;
    this.rollWindows(this.serverNow());
    this.counters.weight += w;
    return this.send(ctx, status, body);
  }

  unread(ep, params) {
    const names = Object.keys(params);
    const known = names.filter((n) => ep.params.includes(n));
    if (known.length !== names.length) return errBody(ERR.UNREAD, known.length, names.length);
    return null;
  }

  // Key, timestamp, recvWindow and signature (F2, F8 to F11).
  authFirst(ctx) {
    const p = ctx.params;
    if (ctx.apiKey === undefined || !/^[A-Za-z0-9]{1,64}$/.test(String(ctx.apiKey))) return { status: 401, body: errBody(ERR.KEY_FORMAT) };
    const key = this.keys.get(String(ctx.apiKey));
    if (!key) return { status: 401, body: errBody(ERR.KEY_INVALID) };
    if (!p.timestamp || !/^[0-9]{1,20}$/.test(p.timestamp)) return { status: 400, body: errBody(ERR.MANDATORY, "timestamp") };
    let ts = Number(p.timestamp);
    if (ts >= 1e15) ts = Math.floor(ts / 1000); // microseconds (F10)
    let recvWindow = 5000;
    if (p.recvWindow !== undefined) {
      if (!/^[0-9]+(\.[0-9]{1,3})?$/.test(p.recvWindow)) return { status: 400, body: errBody(ERR.ILLEGAL_CHARS, "recvWindow", "^[0-9]+(\\.[0-9]{1,3})?$") };
      recvWindow = Number(p.recvWindow);
      if (recvWindow > 60000) return { status: 400, body: errBody(ERR.BAD_RECV_WINDOW) };
    }
    ctx.ts = ts;
    ctx.recvWindow = recvWindow;
    const signed = extractSigned(ctx.query, ctx.body);
    if (signed.count === 0 || signed.signature === "") return { status: 400, body: errBody(ERR.MANDATORY, "signature") };
    const checkTime = () => this.timeCheck(ts, recvWindow);
    const checkSig = () => {
      const sig = decodeSignature(signed.signature);
      const ok = sig !== null && crypto.verify(null, Buffer.from(signed.payload, "latin1"), key.key, sig);
      return ok ? null : { status: 400, body: errBody(ERR.BAD_SIGNATURE) };
    };
    const order = this.limits.checkOrder === "signature-first" ? [checkSig, checkTime] : [checkTime, checkSig];
    for (const c of order) {
      const f = c();
      if (f) return f;
    }
    if (!key.permissions.has(ctx.ep.sec)) return { status: 401, body: errBody(ERR.KEY_INVALID) };
    const unread = this.unread(ctx.ep, p);
    if (unread) return { status: 400, body: unread };
    return null;
  }
  /** F11 exactly: accept iff timestamp < serverTime + 1000 and serverTime - timestamp <= recvWindow. */
  timeCheck(ts, recvWindow) {
    const server = this.serverNow();
    if (!(ts < server + 1000)) return { status: 400, body: errBody(ERR.AHEAD) };
    if (!(server - ts <= recvWindow)) return { status: 400, body: errBody(ERR.OUTSIDE_WINDOW) };
    return null;
  }

  rollWindows(now) {
    const c = this.counters;
    const wWin = Math.floor(now / 60000);
    if (wWin !== c.wWin) Object.assign(c, { wWin, weight: 0 });
    const oWin = Math.floor(now / 10000);
    if (oWin !== c.oWin) Object.assign(c, { oWin, o10: 0 });
    const dWin = Math.floor(now / 86400000);
    if (dWin !== c.dWin) Object.assign(c, { dWin, oDay: 0 });
  }

  // The processing step: synchronous, so requests are handled one at a time
  // in the order they reach this point.
  process(ctx) {
    if (ctx.res.destroyed) return;
    for (const sym of Object.keys(this.market)) this.followFixture(sym);
    let out;
    try {
      if (ctx.ep.sec) {
        const again = this.timeCheck(ctx.ts, ctx.recvWindow); // checked again before processing (F11)
        if (again) out = again;
      }
      out ??= this.handle(ctx);
    } catch (e) {
      out = { status: 500, body: errBody(ERR.UNKNOWN), mockError: String(e?.stack ?? e) };
    }
    const after = this.takeFault(ctx.method, ctx.path, "after");
    const finish = () => {
      if (after?.kind === "timeout") return this.hold(ctx, "timeout_after", after.holdMs, out);
      if (after?.kind === "drop") return this.drop(ctx, "drop_after", out);
      if (after?.kind === "status5xx") return this.send(ctx, after.status ?? 503, after.body ?? errBody(ERR.INTERNAL), out.headers ?? {}, "status5xx_after", undefined, out);
      if (after?.kind === "e1007") return this.send(ctx, after.status ?? 503, errBody(ERR.UNKNOWN_STATUS), out.headers ?? {}, "e1007_after", undefined, out);
      this.send(ctx, out.status, out.body, out.headers ?? {}, after?.kind === "delay" ? "delay_after" : null, undefined, out);
    };
    const wait = this.delay.afterMs + (after?.kind === "delay" ? after.delayMs ?? 1000 : 0);
    if (wait > 0) setTimeout(finish, wait);
    else finish();
  }

  handle(ctx) {
    const p = ctx.params;
    const k = `${ctx.method} ${ctx.path}`;
    const now = this.serverNow();
    switch (k) {
      case "GET /api/v3/ping":
        return ok({});
      case "GET /api/v3/time":
        return ok({ serverTime: now });
      case "GET /api/v3/exchangeInfo": {
        let syms = this.info.symbols;
        if (p.symbol !== undefined) {
          if (!this.rules[p.symbol]) return bad(ERR.BAD_SYMBOL);
          syms = syms.filter((s) => s.symbol === p.symbol);
        } else if (p.symbols !== undefined) {
          let list;
          try {
            list = JSON.parse(p.symbols);
          } catch {
            return bad(ERR.ILLEGAL_CHARS, "symbols", "JSON array");
          }
          if (!Array.isArray(list) || list.some((s) => !this.rules[s])) return bad(ERR.BAD_SYMBOL);
          syms = syms.filter((s) => list.includes(s.symbol));
        }
        return ok({ ...this.info, serverTime: now, symbols: syms });
      }
      case "GET /api/v3/avgPrice": {
        const sym = this.needSymbol(p);
        if (sym.err) return sym.err;
        return ok({ mins: 5, price: fmt8(this.avgPrice(p.symbol)), closeTime: now });
      }
      case "GET /api/v3/ticker/bookTicker": {
        const one = (s) => ({ symbol: s, bidPrice: fmt8(this.market[s].bid), bidQty: "10.00000000", askPrice: fmt8(this.ask(s)), askQty: "10.00000000" });
        if (p.symbol === undefined) return ok(Object.keys(this.market).map(one));
        const sym = this.needSymbol(p);
        return sym.err ?? ok(one(p.symbol));
      }
      case "GET /api/v3/depth": {
        const sym = this.needSymbol(p);
        if (sym.err) return sym.err;
        const n = Math.min(Number(p.limit ?? 100), 5000);
        const tick = this.rules[p.symbol].tick;
        const bid = this.market[p.symbol].bid;
        const ask = this.ask(p.symbol);
        const lv = (px) => [fmt8(px), "10.00000000"];
        return ok({
          lastUpdateId: 1_000_000 + this.reqSeq,
          bids: Array.from({ length: n }, (_, i) => lv(bid - BigInt(i) * tick)).filter((x) => !x[0].startsWith("-")),
          asks: Array.from({ length: n }, (_, i) => lv(ask + BigInt(i) * tick)),
        });
      }
      case "GET /api/v3/klines": {
        const sym = this.needSymbol(p);
        if (sym.err) return sym.err;
        const iv = KLINE_MS[p.interval];
        if (!iv) return bad(ERR.BAD_INTERVAL);
        const limit = Math.min(Number(p.limit ?? 500), 1000);
        const end = p.endTime !== undefined ? Number(p.endTime) : now;
        const lastOpen = Math.floor(end / iv) * iv;
        const out = [];
        for (let i = limit - 1; i >= 0; i--) {
          const t0 = lastOpen - i * iv;
          if (p.startTime !== undefined && t0 < Number(p.startTime)) continue;
          const px = fmt8(this.priceAt(p.symbol, Math.min(t0 + iv - 1, now)));
          out.push([t0, px, px, px, px, "0.00000000", t0 + iv - 1, "0.00000000", 0, "0.00000000", "0.00000000", "0"]);
        }
        return ok(out);
      }
      case "POST /api/v3/order":
        return this.newOrder(ctx);
      case "DELETE /api/v3/order":
        return this.cancelOne(p);
      case "DELETE /api/v3/openOrders": {
        const sym = this.needSymbol(p);
        if (sym.err) return sym.err;
        // Acts only on orders accepted before this request is processed.
        const open = this.orders.filter((o) => o.symbol === p.symbol && OPEN.has(o.status));
        if (open.length === 0) return bad(ERR.UNKNOWN_ORDER);
        return ok(
          open.map((o) => {
            this.release(o, "CANCELED");
            return cancelView(o, randAlnum(22), now);
          }),
          { orderIds: open.map((o) => o.orderId), cids: open.map((o) => o.clientOrderId) },
        );
      }
      case "GET /api/v3/order": {
        const sym = this.needSymbol(p);
        if (sym.err) return sym.err;
        const o = this.findOrder(p, "lookup");
        if (o.err) return o.err;
        if (!o.order) return bad(ERR.NO_SUCH_ORDER);
        return ok(queryView(o.order), { orderIds: [o.order.orderId], cids: [o.order.clientOrderId] });
      }
      case "GET /api/v3/openOrders": {
        if (p.symbol !== undefined && !this.rules[p.symbol]) return bad(ERR.BAD_SYMBOL);
        return ok(this.orders.filter((o) => OPEN.has(o.status) && (p.symbol === undefined || o.symbol === p.symbol)).map(queryView));
      }
      case "GET /api/v3/allOrders":
        return this.history(p, this.orders, "orderId", queryView);
      case "GET /api/v3/myTrades":
        return this.history(p, this.trades, "id", tradeView);
      case "GET /api/v3/account": {
        const omit = p.omitZeroBalances === "true";
        const balances = [...this.balances.entries()]
          .filter(([, b]) => !omit || b.free !== 0n || b.locked !== 0n)
          .map(([asset, b]) => ({ asset, free: fmt8(b.free), locked: fmt8(b.locked) }));
        return ok({
          makerCommission: 0,
          takerCommission: 0,
          buyerCommission: 0,
          sellerCommission: 0,
          commissionRates: { maker: "0.00000000", taker: "0.00000000", buyer: "0.00000000", seller: "0.00000000" },
          canTrade: true,
          canWithdraw: true,
          canDeposit: true,
          brokered: false,
          requireSelfTradePrevention: false,
          preventSor: false,
          updateTime: this.accountUpdate,
          accountType: "SPOT",
          balances,
          permissions: ["SPOT"],
          uid: 1797599631263078,
        });
      }
      case "GET /api/v3/rateLimit/order":
        this.rollWindows(now);
        return ok([
          { rateLimitType: "ORDERS", interval: "SECOND", intervalNum: 10, limit: this.limits.ordersPer10s, count: this.counters.o10 },
          { rateLimitType: "ORDERS", interval: "DAY", intervalNum: 1, limit: this.limits.ordersPerDay, count: this.counters.oDay },
        ]);
      default:
        return { status: 404, body: "" };
    }
  }

  priceAt(symbol, t) {
    const m = this.market[symbol];
    let px = m.path[0].px;
    for (const q of m.path) if (q.t <= t) px = q.px;
    return px;
  }

  needSymbol(p) {
    if (p.symbol === undefined || p.symbol === "") return { err: bad(ERR.MANDATORY, "symbol") };
    if (!this.rules[p.symbol]) return { err: bad(ERR.BAD_SYMBOL) };
    return {};
  }

  // Lookup and cancel targets. Several orders may share a client id once the
  // earlier ones are no longer open (F14, probe); the lookup returns the open
  // one if any, else the newest (probe: the newer, open one; rule switchable).
  findOrder(p, use) {
    if (p.orderId === undefined && p.origClientOrderId === undefined) return { err: bad(ERR.EITHER, "origClientOrderId", "orderId") };
    if (p.orderId !== undefined) {
      if (!/^[0-9]{1,19}$/.test(p.orderId)) return { err: bad(ERR.ILLEGAL_CHARS, "orderId", "^[0-9]{1,19}$") };
      const o = this.byId.get(Number(p.orderId));
      if (!o || o.symbol !== p.symbol) return { order: null };
      if (p.origClientOrderId !== undefined && o.clientOrderId !== p.origClientOrderId) return { order: null };
      return { order: o };
    }
    const same = this.orders.filter((o) => o.symbol === p.symbol && o.clientOrderId === p.origClientOrderId);
    if (same.length === 0) return { order: null };
    const open = same.filter((o) => OPEN.has(o.status));
    if (use === "cancel") return { order: open.length ? open[open.length - 1] : same[same.length - 1] };
    if (this.limits.lookupRule === "open-first" && open.length) return { order: open[open.length - 1] };
    return { order: same[same.length - 1] };
  }

  cancelOne(p) {
    const sym = this.needSymbol(p);
    if (sym.err) return sym.err;
    if (p.newClientOrderId !== undefined && !/^[a-zA-Z0-9-_]{1,36}$/.test(p.newClientOrderId)) {
      return bad(ERR.ILLEGAL_CHARS, "newClientOrderId", "^[a-zA-Z0-9-_]{1,36}$");
    }
    const f = this.findOrder(p, "cancel");
    if (f.err) return f.err;
    const o = f.order;
    if (!o || !OPEN.has(o.status)) return bad(ERR.UNKNOWN_ORDER);
    this.release(o, "CANCELED");
    return ok(cancelView(o, p.newClientOrderId ?? randAlnum(22), this.serverNow()), { orderIds: [o.orderId], cids: [o.clientOrderId] });
  }

  history(p, list, idField, view) {
    const sym = this.needSymbol(p);
    if (sym.err) return sym.err;
    const limit = p.limit === undefined ? 500 : Number(p.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return bad(ERR.ILLEGAL_CHARS, "limit", "1000");
    const st = p.startTime !== undefined ? Number(p.startTime) : null;
    const et = p.endTime !== undefined ? Number(p.endTime) : null;
    if (st !== null && et !== null && et - st > 86_400_000) return bad(ERR.OVER_24H);
    let rows = list.filter((x) => x.symbol === p.symbol);
    const timeOf = (x) => x.time;
    if (idField === "id" && p.orderId !== undefined) rows = rows.filter((x) => x.orderId === Number(p.orderId));
    if (idField === "orderId" && p.orderId !== undefined) rows = rows.filter((x) => x.orderId >= Number(p.orderId));
    if (idField === "id" && p.fromId !== undefined) rows = rows.filter((x) => x.id >= Number(p.fromId));
    if (st !== null) rows = rows.filter((x) => timeOf(x) >= st);
    if (et !== null) rows = rows.filter((x) => timeOf(x) <= et);
    rows.sort((a, b) => a[idField] - b[idField]);
    const fromStart = st !== null || (idField === "orderId" && p.orderId !== undefined) || (idField === "id" && p.fromId !== undefined);
    rows = fromStart ? rows.slice(0, limit) : rows.slice(Math.max(0, rows.length - limit));
    return ok(rows.map(view));
  }

  // ------------------------------------------------------------ new order
  newOrder(ctx) {
    const p = ctx.params;
    const now = this.serverNow();
    // An authenticated order request counts against the order limits from
    // here on, whatever the outcome (probe: a rejected duplicate counted).
    this.rollWindows(now);
    if (this.counters.o10 >= this.limits.ordersPer10s) {
      return withCounts(this, { status: this.limits.orderLimitStatus, body: errBody(ERR.TOO_MANY_ORDERS, this.limits.ordersPer10s, "10 SECOND") });
    }
    if (this.counters.oDay >= this.limits.ordersPerDay) {
      return withCounts(this, { status: this.limits.orderLimitStatus, body: errBody(ERR.TOO_MANY_ORDERS, this.limits.ordersPerDay, "1 DAY") });
    }
    this.counters.o10++;
    this.counters.oDay++;
    const nt = this.limits.nonTrading;
    if (nt) {
      this.nonTrading = this.nonTrading.filter((t) => now - t < nt.windowMs);
      if (this.nonTrading.length >= nt.count) {
        return withCounts(this, { status: 400, body: errBody(ERR.TOO_MANY_NON_TRADING, nt.count, `${nt.windowMs / 1000} SECOND`) });
      }
    }
    const out = this.placeOrder(p, now);
    if (nt && !(out.order && out.order.executedQty > 0n)) this.nonTrading.push(now);
    return withCounts(this, out);
  }

  placeOrder(p, now) {
    for (const m of ["symbol", "side", "type"]) if (p[m] === undefined || p[m] === "") return bad(ERR.MANDATORY, m);
    const r = this.rules[p.symbol];
    if (!r) return bad(ERR.BAD_SYMBOL);
    if (!["BUY", "SELL"].includes(p.side)) return bad(ERR.BAD_SIDE);
    if (!r.orderTypes.includes(p.type)) return bad(ERR.BAD_TYPE);
    if (!["LIMIT", "LIMIT_MAKER", "MARKET"].includes(p.type)) {
      // Stop and take-profit types are not modelled; the kernel never sends them.
      return bad(ERR.BAD_TYPE);
    }
    const isLimit = p.type !== "MARKET";
    if (p.type === "LIMIT") {
      if (p.timeInForce === undefined) return bad(ERR.MANDATORY, "timeInForce");
      if (!["GTC", "IOC", "FOK"].includes(p.timeInForce)) return bad(ERR.BAD_TIF);
    } else if (p.timeInForce !== undefined) return bad(ERR.NOT_REQUIRED, "timeInForce");
    if (p.quantity === undefined) return bad(ERR.MANDATORY, "quantity");
    if (isLimit && p.price === undefined) return bad(ERR.MANDATORY, "price");
    if (!isLimit && p.price !== undefined) return bad(ERR.NOT_REQUIRED, "price");
    const num = (name) => {
      const s = p[name];
      if (!/^([0-9]{1,20})(\.[0-9]{1,20})?$/.test(s)) return { err: bad(ERR.ILLEGAL_CHARS, name, "^([0-9]{1,20})(\\.[0-9]{1,20})?$") };
      if ((s.split(".")[1] ?? "").length > D8) return { err: bad(ERR.PRECISION, name) };
      return { v: parseDec(s) };
    };
    const qn = num("quantity");
    if (qn.err) return qn.err;
    const qty = qn.v;
    let price = null;
    if (isLimit) {
      const pn = num("price");
      if (pn.err) return pn.err;
      price = pn.v;
    }
    const cid = p.newClientOrderId ?? `web_${randAlnum(18)}`;
    if (!/^[a-zA-Z0-9-_]{1,36}$/.test(cid)) return bad(ERR.ILLEGAL_CHARS, "newClientOrderId", "^[a-zA-Z0-9-_]{1,36}$");
    const respType = p.newOrderRespType ?? "FULL";
    if (!["ACK", "RESULT", "FULL"].includes(respType)) return bad(ERR.ILLEGAL_CHARS, "newOrderRespType", "ACK, RESULT, FULL");
    const stp = p.selfTradePreventionMode ?? r.defaultStp;
    if (!r.stpModes.includes(stp)) return bad(ERR.ILLEGAL_CHARS, "selfTradePreventionMode", r.stpModes.join(", "));

    // filters, in the order of the symbol's filter list (F21)
    if (isLimit && (price < r.minPrice || price > r.maxPrice || (price - r.minPrice) % r.tick !== 0n)) return bad(ERR.FILTER, "PRICE_FILTER");
    if (qty < r.minQty || qty > r.maxQty || (qty - r.minQty) % r.step !== 0n) return bad(ERR.FILTER, "LOT_SIZE");
    const avg = this.avgPrice(p.symbol);
    if (isLimit) {
      const [up, down] = p.side === "BUY" ? [r.bidUp, r.bidDown] : [r.askUp, r.askDown];
      if (price * E8 > avg * up || price * E8 < avg * down) return bad(ERR.FILTER, "PERCENT_PRICE_BY_SIDE");
    }
    const notional = mulPx(qty, isLimit ? price : avg);
    if ((isLimit || r.applyMinToMarket) && notional < r.minNotional) return bad(ERR.FILTER, "NOTIONAL");
    if ((isLimit || r.applyMaxToMarket) && notional > r.maxNotional) return bad(ERR.FILTER, "NOTIONAL");
    const openHere = this.orders.filter((o) => o.symbol === p.symbol && OPEN.has(o.status));
    if (openHere.length >= r.maxNumOrders) return bad(ERR.FILTER, "MAX_NUM_ORDERS");
    // duplicate client order id only while an order with it is open (F14)
    if (this.orders.some((o) => o.clientOrderId === cid && OPEN.has(o.status))) return bad(ERR.DUPLICATE_ORDER);
    // balance
    const lockPrice = p.side === "BUY" ? (isLimit ? price : null) : null;
    if (p.side === "BUY") {
      const need = mulPx(qty, isLimit ? price : this.ask(p.symbol));
      if (this.bal(r.quote).free < need) return bad(ERR.INSUFFICIENT);
    } else if (this.bal(r.base).free < qty) return bad(ERR.INSUFFICIENT);

    // matching plan
    const tif = p.type === "LIMIT" ? p.timeInForce : p.type === "MARKET" ? null : "GTC";
    const limitPx = isLimit ? price : null;
    const crossesSynthetic = p.side === "BUY" ? limitPx === null || limitPx >= this.ask(p.symbol) : limitPx === null || limitPx <= this.market[p.symbol].bid;
    const own = this.orders
      .filter((o) => o.symbol === p.symbol && OPEN.has(o.status) && o.side !== p.side)
      .filter((o) =>
        p.side === "BUY"
          ? o.price < this.ask(p.symbol) && (limitPx === null || o.price <= limitPx)
          : o.price > this.market[p.symbol].bid && (limitPx === null || o.price >= limitPx),
      )
      .sort((a, b) => (p.side === "BUY" ? cmp(a.price, b.price) : cmp(b.price, a.price)) || a.orderId - b.orderId);
    const wouldMatch = own.length > 0 || crossesSynthetic;
    if (p.type === "LIMIT_MAKER" && wouldMatch) return bad(ERR.WOULD_TAKE);

    const o = {
      symbol: p.symbol,
      orderId: this.nextOrderId++,
      clientOrderId: cid,
      price: isLimit ? price : 0n,
      origQty: qty,
      executedQty: 0n,
      cumQuote: 0n,
      status: "NEW",
      timeInForce: tif ?? "GTC",
      type: p.type,
      side: p.side,
      stp,
      time: now,
      updateTime: now,
      workingTime: now,
      fills: [],
      lockPrice,
    };
    // FOK: all or nothing; liquidity at the synthetic touch is unlimited, so
    // only self-trade prevention against own orders can stop a fill.
    if (tif === "FOK" && !crossesSynthetic) return this.accept(o, respType, "EXPIRED", now, true);
    // lock
    if (p.side === "BUY") {
      const q = this.bal(r.quote);
      const amt = lockPrice === null ? mulPx(qty, this.ask(p.symbol)) : mulPx(qty, lockPrice);
      q.free -= amt;
      q.locked += amt;
      if (lockPrice === null) o.lockPrice = this.ask(p.symbol);
    } else {
      const b = this.bal(r.base);
      b.free -= qty;
      b.locked += qty;
    }
    this.orders.push(o);
    this.byId.set(o.orderId, o);
    this.touch();
    let takerExpired = false;
    for (const m of own) {
      const left = o.origQty - o.executedQty;
      if (left === 0n) break;
      if (stp === "NONE") {
        const q = left < m.origQty - m.executedQty ? left : m.origQty - m.executedQty;
        this.applyFill(m, q, m.price, true, "self_trade");
        this.applyFill(o, q, m.price, false, "self_trade");
        continue;
      }
      // EXPIRE_TAKER, EXPIRE_MAKER, EXPIRE_BOTH; DECREMENT and TRANSFER are treated as EXPIRE_BOTH (see notes)
      if (stp === "EXPIRE_MAKER" || stp !== "EXPIRE_TAKER") this.release(m, "EXPIRED_IN_MATCH");
      if (stp !== "EXPIRE_MAKER") {
        takerExpired = true;
        break;
      }
    }
    if (takerExpired) {
      this.release(o, "EXPIRED_IN_MATCH");
      return this.view(o, respType, now);
    }
    const left = o.origQty - o.executedQty;
    if (left > 0n && crossesSynthetic) {
      const px = p.side === "BUY" ? this.ask(p.symbol) : this.market[p.symbol].bid;
      this.applyFill(o, left, px, false, "taker");
    }
    if (OPEN.has(o.status) && (tif === "IOC" || tif === "FOK" || tif === null)) this.release(o, "EXPIRED");
    return this.view(o, respType, now);
  }

  accept(o, respType, status, now, noLock) {
    o.status = status;
    this.orders.push(o);
    this.byId.set(o.orderId, o);
    if (noLock) o.lockPrice = null;
    this.touch();
    return this.view(o, respType, now);
  }

  view(o, respType, now) {
    const base = { symbol: o.symbol, orderId: o.orderId, orderListId: -1, clientOrderId: o.clientOrderId, transactTime: now };
    let body = base;
    if (respType !== "ACK") {
      body = {
        ...base,
        price: fmt8(o.price),
        origQty: fmt8(o.origQty),
        executedQty: fmt8(o.executedQty),
        origQuoteOrderQty: "0.00000000",
        cummulativeQuoteQty: fmt8(o.cumQuote),
        status: o.status,
        timeInForce: o.timeInForce,
        type: o.type,
        side: o.side,
        workingTime: o.workingTime,
      };
      if (respType === "FULL") {
        body.fills = o.fills.map((f) => ({ price: fmt8(f.price), qty: fmt8(f.qty), commission: fmt8(f.commission), commissionAsset: f.commissionAsset, tradeId: f.tradeId }));
      }
      body.selfTradePreventionMode = o.stp;
    }
    return { status: 200, body, order: o, orderIds: [o.orderId], cids: [o.clientOrderId] };
  }

  // ------------------------------------------------------------ replies
  send(ctx, status, body, headers = {}, fault = null, contentType = "application/json;charset=UTF-8", out = null) {
    const res = ctx.res;
    this.rollWindows(this.serverNow());
    const h = {
      "Content-Type": contentType,
      Date: new Date(this.clock()).toUTCString(),
      "x-mbx-used-weight": String(this.counters.weight),
      "x-mbx-used-weight-1m": String(this.counters.weight),
      "x-ferrumos-mock": "1",
      ...headers,
      ...(out?.headers ?? {}),
    };
    const text = typeof body === "string" ? body : JSON.stringify(body);
    this.log({
      ev: "reply",
      req: ctx.req,
      server_ms: this.serverNow(),
      status,
      code: typeof body === "object" && body && typeof body.code === "number" ? body.code : 0,
      headers: pickHeaders(h),
      reply: text,
      fault,
      order_ids: out?.orderIds ?? [],
      client_order_ids: out?.cids ?? [],
      target: "mock",
      ...(out?.mockError ? { mock_error: out.mockError } : {}),
    });
    if (res.destroyed) return;
    res.writeHead(status, h);
    res.end(text);
  }
  hold(ctx, fault, holdMs = 30_000, out = null) {
    this.held.add(ctx.res);
    const end = () => {
      if (!this.held.delete(ctx.res)) return;
      this.replyLost(ctx, fault, out);
      ctx.res.destroy();
    };
    setTimeout(end, holdMs).unref?.();
    ctx.res.on("close", () => {
      if (this.held.delete(ctx.res)) this.replyLost(ctx, fault, out);
    });
  }
  drop(ctx, fault, out = null) {
    this.replyLost(ctx, fault, out);
    ctx.res.socket?.destroy();
    ctx.res.destroy();
  }
  replyLost(ctx, fault, out) {
    this.log({
      ev: "reply",
      req: ctx.req,
      server_ms: this.serverNow(),
      status: null,
      code: null,
      headers: {},
      reply: null,
      fault,
      order_ids: out?.orderIds ?? [],
      client_order_ids: out?.cids ?? [],
      target: "mock",
    });
  }

  // ------------------------------------------------------------ control port
  onControl(req, res) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let args = {};
      const answer = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      try {
        const t = Buffer.concat(chunks).toString("utf8");
        if (t) args = JSON.parse(t);
        answer(200, this.controlAction(req.method, req.url, args));
      } catch (e) {
        answer(400, { error: String(e?.message ?? e) });
      }
    });
  }
  controlAction(method, url, a) {
    const k = `${method} ${url}`;
    switch (k) {
      case "GET /health":
        return { ok: true, server_ms: this.serverNow() };
      case "POST /keys":
        return { apiKey: this.registerKey(a) };
      case "DELETE /keys":
        return { removed: this.removeKey(a.apiKey) };
      case "GET /keys":
        return { keys: [...this.keys.entries()].map(([id, k]) => ({ api_key_sha256: sha256(id), pub_hex: k.pub_hex, permissions: [...k.permissions], description: k.description })) };
      case "POST /price":
        this.setPrice(a.symbol ?? "BTCUSDT", a.price);
        return this.book(a.symbol ?? "BTCUSDT");
      case "POST /spread":
        this.setSpread(a.symbol ?? "BTCUSDT", a.ticks);
        return this.book(a.symbol ?? "BTCUSDT");
      case "POST /avg":
        this.setAvgPrice(a.symbol ?? "BTCUSDT", a.price ?? null);
        return { ok: true };
      case "POST /klines":
        this.loadKlines(a.symbol ?? "BTCUSDT", a.klines);
        return this.book(a.symbol ?? "BTCUSDT");
      case "POST /skew":
        this.setSkew(a.ms);
        return { server_ms: this.serverNow() };
      case "POST /delay":
        this.setDelay(a);
        return this.delay;
      case "POST /fault":
        this.addFault(a);
        return { queued: this.faults.length };
      case "POST /clear-faults":
        this.clearFaults();
        return { ok: true };
      case "POST /limits":
        this.setLimits(a);
        return this.limitsView();
      case "POST /reset":
        this.reset();
        return { ok: true };
      case "GET /state":
        return this.state();
      default:
        throw new Error(`unknown control ${k}`);
    }
  }
  book(symbol) {
    return { symbol, bid: fmt8(this.market[symbol].bid), ask: fmt8(this.ask(symbol)), avg: fmt8(this.avgPrice(symbol)) };
  }
  limitsView() {
    return { ...this.limits };
  }
  state() {
    return {
      server_ms: this.serverNow(),
      orders: this.orders.map(queryView),
      trades: this.trades.map(tradeView),
      balances: Object.fromEntries([...this.balances.entries()].map(([a, b]) => [a, { free: fmt8(b.free), locked: fmt8(b.locked) }])),
      counters: { ...this.counters },
      faults: this.faults.map((f) => ({ ...f })),
      ban_until: this.ban.until,
      backoff_until: this.backoff.until,
    };
  }
}

// ---------------------------------------------------------------- views
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ok = (body, extra = {}) => ({ status: 200, body, ...extra });
const bad = (e, ...a) => ({ status: 400, body: errBody(e, ...a) });
function withCounts(m, out) {
  out.headers = { ...(out.headers ?? {}), "x-mbx-order-count-10s": String(m.counters.o10), "x-mbx-order-count-1d": String(m.counters.oDay) };
  return out;
}
function queryView(o) {
  return {
    symbol: o.symbol,
    orderId: o.orderId,
    orderListId: -1,
    clientOrderId: o.clientOrderId,
    price: fmt8(o.price),
    origQty: fmt8(o.origQty),
    executedQty: fmt8(o.executedQty),
    cummulativeQuoteQty: fmt8(o.cumQuote),
    status: o.status,
    timeInForce: o.timeInForce,
    type: o.type,
    side: o.side,
    stopPrice: "0.00000000",
    icebergQty: "0.00000000",
    time: o.time,
    updateTime: o.updateTime,
    isWorking: true,
    workingTime: o.workingTime,
    origQuoteOrderQty: "0.00000000",
    selfTradePreventionMode: o.stp,
  };
}
function cancelView(o, cancelCid, now) {
  return {
    symbol: o.symbol,
    origClientOrderId: o.clientOrderId,
    orderId: o.orderId,
    orderListId: -1,
    clientOrderId: cancelCid,
    transactTime: now,
    price: fmt8(o.price),
    origQty: fmt8(o.origQty),
    executedQty: fmt8(o.executedQty),
    origQuoteOrderQty: "0.00000000",
    cummulativeQuoteQty: fmt8(o.cumQuote),
    status: o.status,
    timeInForce: o.timeInForce,
    type: o.type,
    side: o.side,
    selfTradePreventionMode: o.stp,
  };
}
function tradeView(t) {
  return {
    symbol: t.symbol,
    id: t.id,
    orderId: t.orderId,
    orderListId: -1,
    price: fmt8(t.price),
    qty: fmt8(t.qty),
    quoteQty: fmt8(t.quoteQty),
    commission: fmt8(t.commission),
    commissionAsset: t.commissionAsset,
    time: t.time,
    isBuyer: t.isBuyer,
    isMaker: t.isMaker,
    isBestMatch: t.isBestMatch,
  };
}
function pickHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    const l = k.toLowerCase();
    if (l === "date" || l === "retry-after" || l.startsWith("x-mbx-")) out[l] = v;
  }
  return out;
}
function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

// ---------------------------------------------------------------- CLI
// node tools/order/mock_exchange.mjs [--port 8095] [--control-port 8096] [--journal <file>] [--price 44016.24]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n, d) => {
    const i = process.argv.indexOf(n);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const m = new MockExchange({
    journal: arg("--journal", null),
    prices: { BTCUSDT: arg("--price", "44016.24"), ETHUSDT: "3000.00" },
  });
  const { port, controlPort } = await m.listen(Number(arg("--port", 8095)), Number(arg("--control-port", 8096)));
  console.log(`mock exchange on http://127.0.0.1:${port}, control on http://127.0.0.1:${controlPort}`);
  const stop = async () => {
    await m.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
