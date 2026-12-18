// Tests of tools/order/fit_caution.mjs (engineer F). Offline: no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { band1Fixture, bars, crashFixture, fit, parseFixed, percentile, rangeBps, synthetic, vectors, windows } from "../fit_caution.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "..", "fit_caution.mjs");

test("decimal parse follows design 4.4", () => {
  assert.equal(parseFixed("101234.56000000"), 10123456n);
  assert.equal(parseFixed("7"), 700n);
  for (const bad of ["101234.561", "", ".5", "5.", "-1.00", "1e3", " 1", "+1"]) assert.equal(parseFixed(bad), null, bad);
});

test("nearest-rank percentiles", () => {
  const s = Array.from({ length: 1000 }, (_, i) => BigInt(i + 1));
  assert.equal(percentile(s, 900n), 900n);
  assert.equal(percentile(s, 995n), 995n);
  assert.equal(percentile([5n], 900n), 5n);
});

test("windows skip gaps in the minute series", () => {
  const k = synthetic(40);
  k.splice(20, 1); // one missing minute
  const w = windows(bars(k));
  // 39 bars: windows ending at 15..19 (5) and, after the gap, at 34..39 (6).
  assert.equal(w.length, 5 + 6);
});

test("fit gives strictly increasing thresholds and fixtures in the right bands", () => {
  const k = synthetic(3000, { seed: 21n, step: 2000n });
  const f = fit(k);
  assert.ok(f.t1 < f.t2 && f.t2 < f.t3);
  const band1 = band1Fixture(k, f.t1, f.t2);
  assert.equal(band1.length, 30);
  const r = rangeBps(band1);
  assert.ok(r >= f.t1 && r < f.t2);
  const crash = crashFixture(band1);
  assert.equal(crash.length, 30);
  assert.ok(rangeBps(crash) >= f.t3);
  assert.ok(rangeBps(crash) >= 6600n, "a 40 % drop");
  assert.throws(() => fit(synthetic(100)), /only/);
});

test("CLI: fit from a file, write params and fixtures; vectors are reproducible", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fitc-"));
  const input = path.join(dir, "k.json");
  fs.writeFileSync(input, JSON.stringify(synthetic(3000, { seed: 22n, step: 2000n })));
  execFileSync(process.execPath, [script, "--input", input, "--out", path.join(dir, "params.json"), "--fixtures", dir]);
  const p = JSON.parse(fs.readFileSync(path.join(dir, "params.json"), "utf8"));
  assert.equal(p.version, 1);
  assert.equal(p.status, "fitted");
  assert.ok(p.t1 < p.t2 && p.t2 < p.t3);
  assert.ok(fs.existsSync(path.join(dir, "caution_band1_klines.json")));
  assert.ok(fs.existsSync(path.join(dir, "caution_crash_klines.json")));
  const committed = fs.readFileSync(path.join(here, "..", "..", "..", "userland", "order-caution", "vectors", "range_bps.json"), "utf8");
  assert.equal(committed, JSON.stringify(vectors(), null, 1) + "\n", "committed vectors are what the script writes");
  assert.throws(() => execFileSync(process.execPath, [script, "--fetch", "--start", "1", "--end", "2"], { stdio: "pipe" }));
});
