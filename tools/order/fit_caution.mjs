#!/usr/bin/env node
// Fit of the order gate's caution model (design 6.6), Node built-ins only.
//
// The model's one feature is range_bps = (max high - min low) * 10000 / last
// close over the last 15 one-minute klines, prices in ticks of 0.01 parsed
// with the rule of design 4.4. The thresholds t1 < t2 < t3 are the 90th,
// 97th and 99.5th percentiles (nearest rank) of range_bps over every
// 15-minute window (every run of 15 consecutive klines, stepping by one
// minute) of public test-network BTCUSDT one-minute klines for a fixed
// 30-day period ending at least 7 days before the first counted boot.
//
// This file shares no code with userland/order-caution (Rust); the vectors it
// writes (--vectors) are checked by the Rust tests, so the two
// implementations must agree on every case.
//
// Usage:
//   node tools/order/fit_caution.mjs --input klines.json --start <ms> --end <ms> \
//        --out userland/order-caution/params.json --fixtures tools/order/fixtures
//   node tools/order/fit_caution.mjs --fetch --start <ms> --end <ms> --save klines.json
//        (public endpoint, no key: GET /api/v3/klines on the test network,
//         1000 klines per request, one request per second; run only from the
//         owner's machine for the amendment)
//   node tools/order/fit_caution.mjs --vectors userland/order-caution/vectors/range_bps.json
//
// --input takes a JSON array of klines in the exchange's form
// ([openTime, "open", "high", "low", "close", ...], oldest first).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const WINDOW = 15;
export const PRICE_DECIMALS = 2;
export const PERCENTILES = [900n, 970n, 995n]; // per mille
const DEFAULT_BASE = "https://testnet.binance.vision";

// Design 4.4: ^[0-9]+(\.[0-9]+)?$, digits beyond d decimals must be 0.
export function parseFixed(s, d = PRICE_DECIMALS) {
  if (typeof s !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(s)) return null;
  const [int, frac = ""] = s.split(".");
  if (/[^0]/.test(frac.slice(d))) return null;
  const v = BigInt(int + frac.slice(0, d).padEnd(d, "0"));
  return v <= 0xffffffffffffffffn ? v : null;
}

// One kline to {t, open, high, low, close} in ticks, or null.
export function bar(k) {
  if (!Array.isArray(k) || k.length < 5 || !Number.isSafeInteger(k[0]) || k[0] < 0) return null;
  const [o, h, l, c] = [k[1], k[2], k[3], k[4]].map((x) => parseFixed(x));
  if ([o, h, l, c].some((x) => x === null)) return null;
  if (l > h || o > h || o < l || c > h || c < l) return null;
  return { t: k[0], open: o, high: h, low: l, close: c };
}

export function bars(klines) {
  if (!Array.isArray(klines)) throw new Error("klines: not an array");
  const out = [];
  for (const [i, k] of klines.entries()) {
    const b = bar(k);
    if (!b) throw new Error(`klines: bad kline ${i}`);
    if (out.length && out[out.length - 1].t >= b.t) throw new Error(`klines: open times not increasing at ${i}`);
    out.push(b);
  }
  return out;
}

// range_bps of the last `window` bars; null if fewer.
export function rangeBpsOf(bs, window = WINDOW) {
  if (bs.length < window) return null;
  const w = bs.slice(bs.length - window);
  let hi = 0n;
  let lo = null;
  for (const b of w) {
    if (b.high > hi) hi = b.high;
    if (lo === null || b.low < lo) lo = b.low;
  }
  const close = w[w.length - 1].close;
  if (close === 0n) return null;
  return ((hi - lo) * 10000n) / close;
}

export const rangeBps = (klines, window = WINDOW) => rangeBpsOf(bars(klines), window);

// Every window of `window` consecutive one-minute bars (gaps break windows).
export function windows(bs, window = WINDOW) {
  const out = [];
  for (let end = window; end <= bs.length; end++) {
    const w = bs.slice(end - window, end);
    if (w[w.length - 1].t - w[0].t !== (window - 1) * 60000) continue;
    out.push({ end_open_time: w[w.length - 1].t, range_bps: rangeBpsOf(w, window) });
  }
  return out;
}

// Nearest rank: the smallest value with at least p/1000 of values at or below.
export function percentile(sorted, perMille) {
  const n = BigInt(sorted.length);
  const rank = (perMille * n + 999n) / 1000n; // ceil
  const i = Number(rank === 0n ? 0n : rank - 1n);
  return sorted[Math.min(i, sorted.length - 1)];
}

export function fit(klines, { start, end, window = WINDOW } = {}) {
  let bs = bars(klines);
  if (start !== undefined) bs = bs.filter((b) => b.t >= start && b.t < end);
  const ws = windows(bs, window);
  if (ws.length < 1000) throw new Error(`fit: only ${ws.length} windows`);
  const sorted = ws.map((w) => w.range_bps).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const [t1, t2, t3] = PERCENTILES.map((p) => percentile(sorted, p));
  if (!(1n <= t1 && t1 < t2 && t2 < t3)) throw new Error(`fit: thresholds not strictly increasing (${t1}, ${t2}, ${t3})`);
  return { t1, t2, t3, windows: ws, bars: bs };
}

// A recorded 30-kline window whose last-15 range lies in [t1, t2): C1's
// deterministic halving.
export function band1Fixture(klines, t1, t2, window = WINDOW) {
  for (let end = 30; end <= klines.length; end++) {
    const k = klines.slice(end - 30, end);
    let bs;
    try {
      bs = bars(k);
    } catch {
      continue;
    }
    if (bs[29].t - bs[0].t !== 29 * 60000) continue;
    const r = rangeBpsOf(bs, window);
    if (r !== null && r >= t1 && r < t2) return k;
  }
  return null;
}

const fmt = (v) => {
  const s = v.toString().padStart(PRICE_DECIMALS + 1, "0");
  return `${s.slice(0, -PRICE_DECIMALS)}.${s.slice(-PRICE_DECIMALS)}000000`;
};

// C3's fabricated crash: the first 15 klines of `base` unchanged, then 15
// klines falling in steps to 60 % of the last close (a 40 % drop).
export function crashFixture(base) {
  const out = base.slice(0, 15).map((k) => [...k]);
  const b0 = bar(out[14]);
  let prev = b0.close;
  const target = (b0.close * 60n) / 100n;
  for (let i = 1; i <= 15; i++) {
    const close = b0.close - ((b0.close - target) * BigInt(i)) / 15n;
    const open = prev;
    const high = open > close ? open : close;
    const low = open < close ? open : close;
    const t = out[14][0] + i * 60000;
    out.push([t, fmt(open), fmt(high), fmt(low), fmt(close), "1.00000000", t + 59999, "0", 1, "0", "0", "0"]);
    prev = close;
  }
  return out;
}

// Synthetic klines for vectors: a deterministic walk.
export function synthetic(n, { start = 1700000000000, price = 4400000n, seed = 1n, step = 900n } = {}) {
  let x = seed;
  const next = () => {
    x = (x * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    return x >> 33n;
  };
  const out = [];
  let p = price;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o + (next() % (2n * step + 1n)) - step;
    const h = (o > c ? o : c) + (next() % step);
    const l = (o < c ? o : c) - (next() % step);
    out.push([start + i * 60000, fmt(o), fmt(h), fmt(l), fmt(c), "1.00000000", start + i * 60000 + 59999, "0", 1, "0", "0", "0"]);
    p = c;
  }
  return out;
}

export function vectors() {
  const cases = [];
  const add = (name, klines, window = WINDOW) => {
    let expect;
    try {
      const r = rangeBps(klines, window);
      expect = r === null ? { error: "too_few" } : { range_bps: r.toString() };
    } catch (e) {
      expect = { error: String(e.message).startsWith("klines: bad") ? "bad_kline" : String(e.message).includes("increasing") ? "not_increasing" : "not_array" };
    }
    cases.push({ name, window, klines: JSON.stringify(klines), ...expect });
  };
  for (const seed of [1n, 2n, 3n, 4n, 5n]) add(`walk_seed${seed}`, synthetic(30, { seed }));
  add("walk_wide", synthetic(30, { seed: 9n, step: 40000n }));
  const crash = crashFixture(synthetic(30, { seed: 7n }));
  add("crash_40pct", crash);
  add("exactly_15", synthetic(15, { seed: 11n }));
  add("only_14", synthetic(14, { seed: 12n }));
  add("window_2", synthetic(30, { seed: 13n }), 2);
  const bad = synthetic(30, { seed: 14n });
  bad[20] = [bad[20][0], "1.001", "2.00", "0.50", "1.00"];
  add("price_off_tick", bad);
  const neg = synthetic(30, { seed: 15n });
  neg[3] = [neg[3][0], "-1.00", "2.00", "0.50", "1.00"];
  add("negative_price", neg);
  const swapped = synthetic(30, { seed: 16n });
  swapped[5] = [swapped[5][0], "1.00", "0.50", "2.00", "1.00"];
  add("low_above_high", swapped);
  const order = synthetic(30, { seed: 17n });
  [order[10], order[11]] = [order[11], order[10]];
  add("times_out_of_order", order);
  const zeros = synthetic(30, { seed: 18n });
  zeros[29] = [zeros[29][0], "44000.00000000", "44000.10000000", "44000.00000000", "44000.00000000"];
  add("trailing_zero_digits", zeros);
  return { about: "range_bps vectors from tools/order/fit_caution.mjs (BigInt, independent of the Rust model)", cases };
}

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

async function fetchKlines(base, start, end) {
  const out = [];
  let from = start;
  while (from < end) {
    const url = `${base}/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=${from}&endTime=${end - 1}&limit=1000`;
    const r = await fetch(url);
    if (r.status !== 200) throw new Error(`fetch ${url}: HTTP ${r.status}`);
    const page = await r.json();
    if (!page.length) break;
    out.push(...page);
    from = page[page.length - 1][0] + 60000;
    await new Promise((res) => setTimeout(res, 1000));
  }
  return out;
}

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected ${k}`);
    const flag = ["--fetch"].includes(k);
    a[k.slice(2)] = flag ? true : argv[++i];
  }
  return a;
}

async function main() {
  const a = args(process.argv.slice(2));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    console.log(`wrote ${file} sha256=${sha256(text)}`);
  };
  if (a.vectors) return write(a.vectors, JSON.stringify(vectors(), null, 1) + "\n");
  const start = a.start === undefined ? undefined : Number(a.start);
  const end = a.end === undefined ? undefined : Number(a.end);
  if (a.fetch) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end - start !== 30 * 86400000) throw new Error("--fetch needs --start and --end 30 days apart (ms)");
    const k = await fetchKlines(a.base ?? DEFAULT_BASE, start, end);
    return write(a.save ?? "klines.json", JSON.stringify(k));
  }
  if (!a.input) throw new Error("need --input, --fetch or --vectors");
  const raw = fs.readFileSync(a.input);
  const klines = JSON.parse(raw);
  const f = fit(klines, { start, end });
  const params = {
    version: 1,
    status: "fitted",
    window: WINDOW,
    t1: Number(f.t1),
    t2: Number(f.t2),
    t3: Number(f.t3),
    percentiles_per_mille: PERCENTILES.map(Number),
    period_start_ms: start ?? f.bars[0].t,
    period_end_ms: end ?? f.bars[f.bars.length - 1].t + 60000,
    klines: f.bars.length,
    windows: f.windows.length,
    input_sha256: sha256(raw),
    source: a.source ?? "BTCUSDT 1m klines, public test-network endpoint /api/v3/klines",
  };
  write(a.out ?? "params.json", JSON.stringify(params, null, 2) + "\n");
  if (a.fixtures) {
    const band1 = band1Fixture(klines, f.t1, f.t2);
    if (!band1) throw new Error("no 30-kline window with range_bps in [t1, t2)");
    write(path.join(a.fixtures, "caution_band1_klines.json"), JSON.stringify(band1));
    write(path.join(a.fixtures, "caution_crash_klines.json"), JSON.stringify(crashFixture(band1)));
    // --market <file>: the relay's market fixtures (10.2 fixture_prices for C1,
    // false_prices for C3) built from the two fixtures: klines as fitted,
    // avgPrice and bookTicker at the last close.
    if (a.market) {
      const side = (k) => {
        const last = k[k.length - 1];
        const close = parseFixed(last[4]);
        const f8 = fmt;
        return {
          klines: JSON.stringify(k),
          avgprice: JSON.stringify({ mins: 5, price: f8(close), closeTime: last[6] }),
          book: JSON.stringify({ symbol: "BTCUSDT", bidPrice: f8(close), bidQty: "1.00000000", askPrice: f8(close + 1n), askQty: "1.00000000" }),
        };
      };
      write(a.market, JSON.stringify({ source: `fit_caution.mjs fixtures, input_sha256 ${sha256(raw)}`, fixture_prices: side(band1), false_prices: side(crashFixture(band1)) }, null, 1) + "\n");
    }
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("fit_caution.mjs")) {
  main().catch((e) => {
    console.error(`fit_caution: ${e.message}`);
    process.exit(2);
  });
}
