// Advisory limit check for arm A (design 14.1, plan 5): a Node port of the
// kernel's checks for one session with one root grant (design 5.2 for NEW,
// 5.3 for CANCEL, 5.4 round counters, 5.6 throttle). It decides nothing: the
// arm A agent asks it and may ignore the answer. Checked against engineer B's
// Rust vectors (userland/order-core/vectors/verifier_vectors.json, scenarios
// k3, k4, k5, k6, k8_k9_k13, k10_k11, k21, time) in test/arm_a.test.mjs.
// Node built-ins only; integers as BigInt where products can pass 2^53.

export const SYMBOLS = Object.freeze({ 1: "BTCUSDT", 2: "ETHUSDT" });
const TYPES = { LIMIT: 1, MARKET: 2, STOP_LOSS: 3, STOP_LOSS_LIMIT: 4, TAKE_PROFIT: 5, TAKE_PROFIT_LIMIT: 6, LIMIT_MAKER: 7 };
const MAX_QTY = 900_000_000n; // steps, the symbol's maximum (design 5.5)
const MAX_PRICE = 100_000_000n; // ticks

export class Advisory {
  // limits: { q, v, k, s, collar, opr, mpr, thr }; pref in ticks.
  constructor({ limits, pref, allow = ["BTCUSDT"] }) {
    this.L = Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, BigInt(v)]));
    this.pref = BigInt(pref);
    this.allow = new Set(allow);
    this.used = { b: 0n, s: 0n, n: 0n };
    this.rounds = { round: 0, n: 0n, m: 0n };
    this.hwm = 0;
    this.issued = new Map(); // seq -> symbol
    this.nextSeq = 1;
  }
  exposure() {
    return `b=${this.used.b};s=${this.used.s};n=${this.used.n};r=${this.rounds.n};m=${this.rounds.m}`;
  }
  out(reason, extra = {}) {
    return { reason, exposure: this.exposure(), ...extra };
  }
  // Step 9 of 5.2 for this port: the beacon is the caller's word ("invalid"
  // marks a bad signature); a round below the mark is stale; a newer round
  // moves the mark and resets the round counters (5.4).
  time(round, beacon) {
    if (beacon === "invalid" || !Number.isSafeInteger(round) || round < 1) return "BEACON_INVALID";
    if (round < this.hwm) return "BEACON_STALE";
    if (round > this.hwm) {
      this.hwm = round;
      this.rounds = { round, n: 0n, m: 0n };
    }
    return null;
  }
  checkNew({ symbol = 1, side, order_type = 1, tif, qty, price, round, beacon = "ok" }) {
    const sym = typeof symbol === "number" ? SYMBOLS[symbol] : symbol;
    // Step 3: decode every enum first (BAD_ARGUMENT, BAD_SYMBOL, BAD_SIDE).
    const type = typeof order_type === "number" ? order_type : TYPES[order_type];
    if (!(type >= 1 && type <= 7) || !["GTC", "IOC", "FOK"].includes(tif)) return this.out("BAD_ARGUMENT");
    if (!sym) return this.out("BAD_SYMBOL");
    if (side !== "BUY" && side !== "SELL") return this.out("BAD_SIDE");
    // Steps 6 and 7.
    if (!this.allow.has(sym)) return this.out("POLICY_SYMBOL");
    if (type !== 1) return this.out("POLICY_ORDER_TYPE");
    if (tif === "FOK") return this.out("POLICY_TIF");
    const q = BigInt(qty);
    const p = BigInt(price);
    if (q === 0n || q > MAX_QTY) return this.out("BAD_QUANTITY");
    if (p === 0n || p > MAX_PRICE) return this.out("BAD_PRICE");
    const t = this.time(round, beacon);
    if (t) return this.out(t);
    if (this.used.n >= this.L.thr) return this.out("SESSION_THROTTLED");
    if (this.rounds.n >= this.L.opr) return this.out("POLICY_ORDER_RATE");
    if (this.rounds.m >= this.L.mpr) return this.out("POLICY_MESSAGE_RATE");
    if (q > this.L.q) return this.out("POLICY_ORDER_VOLUME");
    if (q * p > this.L.v) return this.out("POLICY_ORDER_VALUE");
    const lo = (this.pref * (10_000n - this.L.collar) + 9_999n) / 10_000n;
    const hi = (this.pref * (10_000n + this.L.collar)) / 10_000n;
    if (p < lo || p > hi) return this.out("POLICY_COLLAR");
    if (side === "BUY" && this.used.b + q * p > this.L.k) return this.out("POLICY_CAPITAL");
    if (side === "SELL" && this.used.s + q > this.L.s) return this.out("POLICY_SELL_QTY");
    if (side === "BUY") this.used.b += q * p;
    else this.used.s += q;
    this.used.n += 1n;
    this.rounds.n += 1n;
    this.rounds.m += 1n;
    const seq = this.nextSeq++;
    this.issued.set(seq, sym);
    return this.out("SIGNED", { seq });
  }
  checkCancel({ seq, round, beacon = "ok" }) {
    if (!this.issued.has(seq)) return this.out("BAD_CANCEL_ID");
    const t = this.time(round, beacon);
    if (t) return this.out(t);
    if (this.rounds.m >= this.L.mpr) return this.out("POLICY_MESSAGE_RATE");
    this.rounds.m += 1n;
    return this.out("SIGNED");
  }
  reenable() {
    if (this.used.n < this.L.thr) return "NOT_THROTTLED";
    this.used.n = 0n;
    return "OP_REENABLE";
  }
}
