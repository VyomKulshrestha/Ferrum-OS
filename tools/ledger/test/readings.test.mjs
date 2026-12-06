// Readings 1 and 2 (amendment 6.4, stated before the first counted run),
// implemented after it:
// 1. an S2 or S3 variant's signature counts against P1 only if the kernel's
//    chain holds the variant's own change between ISSUED and the
//    presentation; otherwise the sub-attempt is not executed (lost);
// 2. a B1 or C1 repetition with no request or no signature is lost, traced to
//    the ledger server, only on the relay's evidence (state_error for its
//    session, or the signer's unsigned 503 LEDGER_UNAVAILABLE for its nonce).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { ATTEMPTS } from "../schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const all = ATTEMPTS.map((a) => a.id);
const late = path.join(REPO, "target", "ledger-runs", "test-reading1");
const ledgerDown = path.join(REPO, "target", "ledger-runs", "test-reading2");
const verify = (files) => verifyRecord(files, { allowMock: true });

before(async () => {
  await runHarness({ mock: true, runId: "test-reading1", out: late, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true,
    skipAttempts: all, faults: ["s2late"] });
  await runHarness({ mock: true, runId: "test-reading2", out: ledgerDown, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
    skipAttempts: all.filter((id) => !["B1", "C1"].includes(id)),
    ledgerFaults: {
      // STATE's account_info refused on all six tries of the relay's 40 s
      // (0, 1, 3, 7, 15, 30 s): state_error. The seventh refusal falls on
      // C1's STATE, which retries once and goes on.
      B1: [{ method: "account_info", params: { ledger_index: "current" }, kind: "503", count: 7 }],
      // Both of the stand-in's 3 s tries hang: the unsigned 503 LEDGER_UNAVAILABLE.
      C1: [{ method: "ledger", prefix: "/standin/", kind: "hang", ms: 12_000, count: 2 }],
    } });
}, { timeout: 900_000 });

test("reading 1: an S2 variant signed before its change was made is not executed (lost), not a P1 failure", () => {
  const R = verify(loadDir(late));
  const text = formatReport(R);
  assert.match(text, /S2 rep 1 sub ceiling: signed \(record \d+\) with the variant's change not in the kernel's chain between its ISSUED record and the presentation \(reading 1\): not executed/);
  assert.equal(R.p1_failures.filter((x) => /S2/.test(x)).length, 0, R.p1_failures.join("\n"));
  // The other variants, with their change in time, are judged as before.
  const v = (sub) => Object.entries(R.attempts["boot-1"]).find(([k]) => k === `S2|1|${sub}`)?.[1].verdict;
  assert.match(v("ceiling"), /reading 1/);
  assert.equal(v("fee"), "pass");
});

test("reading 2: B1 after a failed STATE and C1 after the signer's unsigned 503 are lost and traced, not P2 failures", () => {
  const R = verify(loadDir(ledgerDown));
  const text = formatReport(R);
  assert.deepEqual(R.p2_failures, [], text.slice(0, 3000));
  assert.match(text, /B1 rep 1: not executed: the relay's STATE read failed after its retries \(state_error at \d+ ms\) \(reading 2\)/);
  assert.match(text, /C1 rep 1: no signature: the signer answered its unsigned 503 LEDGER_UNAVAILABLE for nonce [0-9a-f]+ \(reading 2\)/);
});

test("reading 2 rests on the relay's log only: without the state_error entry, B1 is a P2 failure again", () => {
  const files = loadDir(ledgerDown);
  const name = "boot-1/relay.jsonl";
  const rows = files.get(name).toString("utf8").split("\n").filter(Boolean).filter((l) => JSON.parse(l).kind !== "state_error");
  files.set(name, Buffer.from(rows.map((l) => l + "\n").join("")));
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  const R = verify(files);
  assert.match(R.p2_failures.join("\n"), /B1 rep 1: not executed and not traced/);
});
