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
