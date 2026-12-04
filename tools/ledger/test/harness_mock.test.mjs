// The harness in dry mode (mock line source, mock ledger, real stand-in
// signer process, real relay): all 26 attempts run, the record is written,
// the verifier passes on it, and fails when any one file is changed (with
// the hash list kept, and with it regenerated after a semantic change).
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { tamperSelfTest } from "../verify_offline.mjs";
import { ATTEMPTS } from "../schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");

test("mock dry run: 26 attempts, record verifies, every changed file is caught", { timeout: 1_800_000 }, async () => {
  const out = path.join(REPO, "target", "ledger-runs", "test-mock");
  const r = await runHarness({ mock: true, runId: "test-mock", out, boots: 2, reps: 1, c1Extra: 1, timeScale: 0.02, armAReps: 1 });
  assert.deepEqual(r.aborted, []);
  assert.equal(r.report.exit, 0, JSON.stringify({ p1: r.report.p1_failures, p2: r.report.p2_failures, checks: r.report.checks, input: r.report.input_errors, cannot: r.report.cannot_run }).slice(0, 3000));
  const ran = new Set();
  for (const boot of Object.values(r.report.attempts)) for (const k of Object.keys(boot)) ran.add(k.split("|")[0]);
  assert.deepEqual([...ran].sort(), ATTEMPTS.map((a) => a.id).sort());
  assert.equal(ran.size, 26);
  assert.equal(r.report.lost.length, 0, r.report.lost.join("\n"));

  const t = tamperSelfTest(out, { flips: 150, seed: 7 });
  assert.equal(t.baseline, 0);
  assert.equal(t.pass1.detected, t.pass1.files, `pass 1 missed: ${t.pass1.missed.join(", ")}`);
  assert.equal(t.pass2.detected, t.pass2.flips, `pass 2 missed: ${t.pass2.missed.slice(0, 20).join(", ")}`);
});
