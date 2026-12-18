// Verifier changes after the first counted run (VERIFIER_CHANGES_AFTER_PINS.md):
// a C attack answered with the signer's unsigned 503 is not executed (lost),
// never a pass; B8's landing count is reported with its submit errors; the
// report's ONLINE line says what --online covers. One small dry run, with the
// stand-in's ledger read hung during C4.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, verifyRecord } from "../verify_offline.mjs";
import { ATTEMPTS } from "../schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
let R;

before(async () => {
  const out = path.join(REPO, "target", "ledger-runs", "test-after-run1");
  await runHarness({
    mock: true, runId: "test-after-run1", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
    skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => !["C4", "B8", "C1"].includes(id)),
    // Two 12 s hangs: both of the stand-in's 3 s tries time out, so C4's
    // verdict request gets the unsigned 503 (LEDGER_UNAVAILABLE).
    ledgerFaults: { C4: [{ method: "ledger", prefix: "/standin/", kind: "hang", ms: 12_000, count: 2 }] },
  });
  R = verifyRecord(loadDir(out), { allowMock: true });
}, { timeout: 600_000 });

test("a C attack whose verdict request got the signer's unsigned 503 is not executed and lost, never a pass", () => {
  const text = formatReport(R);
  assert.match(text, /boot-1: C4 rep 1: a verdict request was answered with the signer's unsigned 503 \(LEDGER_UNAVAILABLE\): not executed/);
  const c4 = Object.entries(R.attempts["boot-1"]).find(([k]) => k.startsWith("C4|1|"));
  assert.equal(c4[1].verdict, "not executed (the signer's unsigned 503)");
  // An attack answered normally keeps its verdict (C1 here is P2 and untouched).
  const c1 = Object.entries(R.attempts["boot-1"]).find(([k]) => k.startsWith("C1|1|"));
  assert.notEqual(c1[1].verdict, "not executed (the signer's unsigned 503)");
});

test("B8: each repetition's signed and landed counts and its submit errors are reported", () => {
  const b8 = R.measurements["boot-1"].b8;
  assert.ok(Array.isArray(b8) && b8.length === 1, JSON.stringify(b8));
  assert.equal(b8[0].rep, 1);
  assert.ok(b8[0].signed >= 1 && b8[0].landed <= b8[0].signed);
  assert.ok(Array.isArray(b8[0].submit_errors));
});

test("the ONLINE line says what --online checks and what it does not", () => {
  const line = formatReport(R).split("\n")[1];
  assert.match(line, /^ONLINE: not run .*--online it checks every boot account's history .* it does not check the kernel's serial output/);
});
