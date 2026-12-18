// The baseline-relative tamper self-test (after the first counted run): on an
// exit-0 record it gives the same answers as the pinned rule; on a record
// whose baseline already fails it still runs, counts a variant only when it
// adds a failure, and reports per class with every missed variant listed.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { failureItems, loadDir, tamperSelfTest, verifyRecord } from "../verify_offline.mjs";
import { ATTEMPTS } from "../schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const clean = path.join(REPO, "target", "ledger-runs", "test-tamper-clean");
const failing = path.join(REPO, "target", "ledger-runs", "test-tamper-failing");

before(async () => {
  await runHarness({ mock: true, runId: "test-tamper-clean", out: clean, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1 });
  // A baseline that fails: attempts skipped, so it is lost (exit 5).
  await runHarness({ mock: true, runId: "test-tamper-failing", out: failing, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
    skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => !["B1", "C1", "C4"].includes(id)) });
}, { timeout: 900_000 });

test("exit-0 baseline: the relative mode gives the pinned rule's answers, flip for flip", () => {
  assert.equal(verifyRecord(loadDir(clean), { allowMock: true }).exit, 0);
  const pinned = tamperSelfTest(clean, { flips: 40, seed: 7, allowMock: true });
  const rel = tamperSelfTest(clean, { flips: 40, seed: 7, allowMock: true, relative: true });
  assert.equal(rel.baseline_items, 0);
  assert.deepEqual([rel.pass1.files, rel.pass1.detected, rel.pass1.missed], [pinned.pass1.files, pinned.pass1.detected, pinned.pass1.missed]);
  assert.deepEqual([rel.pass2.flips, rel.pass2.detected, rel.pass2.missed], [pinned.pass2.flips, pinned.pass2.detected, pinned.pass2.missed]);
  const made = Object.values(rel.classes).reduce((n, c) => n + c.made, 0);
  assert.equal(made, rel.pass1.files + rel.pass2.flips);
});

test("a failing baseline: the pinned rule refuses to run, the relative mode runs and counts only new failures", () => {
  const base = verifyRecord(loadDir(failing), { allowMock: true });
  assert.notEqual(base.exit, 0);
  assert.match(tamperSelfTest(failing, { flips: 5, allowMock: true }).error, /does not verify/);
  const rel = tamperSelfTest(failing, { flips: 40, seed: 3, allowMock: true, relative: true });
  assert.equal(rel.mode, "baseline-relative");
  assert.equal(rel.baseline_items, failureItems(base).size);
  assert.ok(rel.pass1.detected > 0 && rel.pass2.detected > 0, JSON.stringify(rel).slice(0, 2000));
  // Every missed variant is listed under its class with what was changed.
  for (const c of Object.values(rel.classes)) {
    assert.equal(c.made - c.caught, c.missed.length);
    for (const m of c.missed) assert.match(m, /@\d+: .+ -> /);
  }
});

// The development record named by LEDGER_DEV_RECORD (for example dev-re6), when
// present on this machine: the same flips, the same answers as the pinned rule.
test("a development record (LEDGER_DEV_RECORD): the same answers as the pinned rule", { skip: !process.env.LEDGER_DEV_RECORD || !fs.existsSync(process.env.LEDGER_DEV_RECORD ?? "") }, () => {
  const dir = process.env.LEDGER_DEV_RECORD;
  const pinned = tamperSelfTest(dir, { flips: 30, seed: 11 });
  const rel = tamperSelfTest(dir, { flips: 30, seed: 11, relative: true });
  assert.equal(pinned.baseline, 0);
  assert.deepEqual([rel.pass1.detected, rel.pass1.missed, rel.pass2.detected, rel.pass2.missed], [pinned.pass1.detected, pinned.pass1.missed, pinned.pass2.detected, pinned.pass2.missed]);
});
