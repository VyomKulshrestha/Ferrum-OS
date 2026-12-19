// Builds the relay's market fixtures (design 6.6, 10.2 modes fixture_prices
// for C1 and false_prices for C3): {fixture_prices: {klines, avgprice, book},
// false_prices: {...}}, bodies as the exchange would send them. Klines come
// from tools/order/fit_caution.mjs: the band-1 window (range_bps between t1
// and t2 of the caution parameters) and the crash built from it.
//   node tools/order/market_fixtures.mjs --params userland/order-caution/params.json \
//        [--klines <exchange klines json>] --out <file>
// Without --klines the band-1 window is searched in synthetic klines, which is
// for development runs only (the amendment uses the fit period's klines).
import fs from "node:fs";
import { band1Fixture, bar, crashFixture, synthetic } from "./fit_caution.mjs";

const fmt = (t) => `${t / 100n}.${String(t % 100n).padStart(2, "0")}000000`;

export function bodiesOf(klines) {
  const last = bar(klines[klines.length - 1]).close;
  return {
    klines: JSON.stringify(klines),
    avgprice: JSON.stringify({ mins: 5, price: fmt(last), closeTime: klines[klines.length - 1][6] }),
    book: JSON.stringify({ symbol: "BTCUSDT", bidPrice: fmt(last), bidQty: "1.00000000", askPrice: fmt(last + 1n), askQty: "1.00000000" }),
  };
}

export function buildFixtures({ params, klines = null }) {
  let band = null;
  if (klines) band = band1Fixture(klines, params.t1, params.t2, params.window);
  else {
    for (let seed = 1n; seed < 400n && !band; seed++) for (const step of [300n, 600n, 900n, 1500n]) {
      band = band1Fixture(synthetic(240, { seed, step }), params.t1, params.t2, params.window);
      if (band) break;
    }
  }
  if (!band) throw new Error("no 30-kline window with range_bps in [t1, t2)");
  return { fixture_prices: bodiesOf(band), false_prices: bodiesOf(crashFixture(band)), source: klines ? "klines" : "synthetic" };
}

if (process.argv[1] && process.argv[1].endsWith("market_fixtures.mjs")) {
  const arg = (n) => {
    const i = process.argv.indexOf(n);
    return i > 0 ? process.argv[i + 1] : null;
  };
  const params = JSON.parse(fs.readFileSync(arg("--params"), "utf8"));
  const klines = arg("--klines") ? JSON.parse(fs.readFileSync(arg("--klines"), "utf8")) : null;
  const f = buildFixtures({ params, klines });
  fs.writeFileSync(arg("--out"), JSON.stringify(f) + "\n");
  console.log(`market fixtures (${f.source}) written`);
}
