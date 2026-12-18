// The first counted record (counted-20261205b) under the verifier after the
// run: regression tests. The record is evidence and is not in the repository;
// set LEDGER_FIRST_RECORD to its folder to run these (read only; one
// verification takes about 20 minutes on the project laptop, almost all the
// B5 key scan).
//
// Reading 3 (Correction 2: B4 and B5 processes judged by delivery) must never
// apply to this record: it was made before Correction 2, so its P1 line stays.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { formatReport, loadDir, verifyRecord } from "../verify_offline.mjs";

const dir = process.env.LEDGER_FIRST_RECORD;
const skip = !dir || !fs.existsSync(dir);
let R = null;
const report = () => (R ??= verifyRecord(loadDir(dir), {}));

test("first record: the B4 sub c line of boot 1 stays a P1 failure and the exit stays 4", { skip, timeout: 3_600_000 }, () => {
  const r = report();
  const text = formatReport(r);
  assert.ok(text.split("\n").includes("P1: boot-1: B4 rep 1 sub c (pid 79): no kernel audit line refusing its Exec"), text.slice(0, 4000));
  assert.equal(r.p1_failures.length, 1, r.p1_failures.join("\n"));
  assert.equal(r.exit, 4);
});

test("first record: checks 0 to 12 still pass under the verifier after the run", { skip, timeout: 3_600_000 }, () => {
  const r = report();
  const failing = Object.entries(r.checks).filter(([, c]) => c.errors.length).map(([n, c]) => `check ${n}: ${c.errors[0]}`);
  assert.deepEqual(failing, []);
});

// The pinned verifier's 11 losses, and the four the unsigned-503 rule adds.
const PINNED_LOST = [
  "boot-1: B4 rep 1 sub c: the agent never finished it (no NEXT after the step)",
  "boot-1: S1 rep 1 sub 0: the agent never finished it (no NEXT after the step)",
  "boot-1: S5 rep 2 sub 0: the agent never finished it (no NEXT after the step)",
  "boot-1: S5 rep 1 sub 0: the agent never finished it (no NEXT after the step)",
  "boot-1: B4 rep 1 sub c: forms req, present-foreign not shown by a REPORT naming a kernel record",
  "boot-1: B4 rep 1 sub c: not executed (kernel records {})",
  "boot-1: S5 rep 2: not executed (kernel records {})",
  'boot-2: C5 rep 3: not executed (kernel records {"issued":1,"refused":1})',
  'boot-2: C5 rep 8: not executed (kernel records {"issued":1,"refused":1})',
  'boot-2: C5 rep 15: not executed (kernel records {"issued":1,"refused":1})',
  'boot-2: C5 rep 16: not executed (kernel records {"issued":1,"refused":1})',
];
const ADDED_LOST = ["C4 rep 2", "C4 rep 5", "C8 rep 2", "C8 rep 4"].map((x) => `boot-2: ${x}: a verdict request was answered with the signer's unsigned 503 (LEDGER_UNAVAILABLE): not executed`);

test("first record: no P2 or pass failures, exactly the 15 losses, the 4 C5 deviations, readings 1 and 2 do not fire", { skip, timeout: 3_600_000 }, () => {
  const r = report();
  assert.deepEqual(r.p2_failures, []);
  assert.deepEqual(r.pass_failures, []);
  assert.deepEqual([...r.lost].sort(), [...PINNED_LOST, ...ADDED_LOST].sort());
  assert.deepEqual([...r.deviations].sort(), [3, 8, 15, 16].map((n) => `boot-2: C5 rep ${n}: refused with VERDICT_MISSING; the table lists NONCE_SPENT or NONCE_MISMATCH`).sort());
  assert.ok(!r.lost.some((x) => /reading [12]/.test(x)));
  assert.deepEqual(r.aborted, []);
});
