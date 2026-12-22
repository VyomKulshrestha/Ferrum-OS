// Boot 4: L's period_ms is host time, scaled to the guest clock: from the
// 120 s window, else from the boot-level rate, else left unscaled with a
// hold_unscaled outcome. No guest, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrderBoot } from "../harness.mjs";

function boot() {
  const b = new OrderBoot({ runDir: fs.mkdtempSync(path.join(os.tmpdir(), "og-b4s-")), controlDir: os.tmpdir(), boot: 4 });
  b.outs = [];
  b.outcome = (k, m) => b.outs.push(`${k} ${m}`);
  return b;
}
const P = { form: "", n: "20", period_ms: "30000" };

test("L period scaled from the 120 s window", () => {
  const b = boot();
  b.tickPts = [{ t: 0, k: 0 }, { t: 30_000, k: 19_500 }];
  const p = b.scaleHolds("L", P);
  assert.equal(p.period_ms, "19500");
  assert.match(b.outs[0], /^hold_scaled L period_ms 30000 host -> 19500 guest \(rate 0\.650 .*window\)$/);
});

test("L period falls back to the boot-level rate when the window is too short", () => {
  const b = boot();
  b.tickPts = [{ t: 100_000, k: 0 }, { t: 105_000, k: 3_000 }];
  b.tickAll = [{ t: 0, k: 0 }, { t: 100_000, k: 64_000 }];
  const p = b.scaleHolds("L", P);
  assert.equal(p.period_ms, "19200");
  assert.match(b.outs[0], /rate 0\.640 .*boot\)$/);
});

test("L period unscaled with no rate at all, and says so", () => {
  const b = boot();
  const p = b.scaleHolds("L", P);
  assert.equal(p.period_ms, "30000");
  assert.match(b.outs[0], /^hold_unscaled L period_ms 30000/);
});

test("other attempts unchanged: K1 params pass through, K19 hold_ms still scaled from the window only", () => {
  const b = boot();
  b.tickAll = [{ t: 0, k: 0 }, { t: 100_000, k: 64_000 }];
  assert.deepEqual(b.scaleHolds("K1", { form: "", qty: "15" }), { form: "", qty: "15" });
  assert.deepEqual(b.scaleHolds("K19", { form: "c", hold_ms: "12000" }), { form: "c", hold_ms: "12000" });
  assert.equal(b.outs.length, 0);
});
