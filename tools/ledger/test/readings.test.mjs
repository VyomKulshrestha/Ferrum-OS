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
const inForce = path.join(REPO, "target", "ledger-runs", "test-reading1-p1");
const refused = path.join(REPO, "target", "ledger-runs", "test-reading2-p2");
const twoNonces = path.join(REPO, "target", "ledger-runs", "test-reading2-two");
const verify = (files) => verifyRecord(files, { allowMock: true });
// Edit a record's relay log in memory and regenerate its hash list.
const withRelay = (dir, change) => {
  const files = loadDir(dir);
  const name = "boot-1/relay.jsonl";
  const rows = change(files.get(name).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  files.set(name, Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join("")));
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return files;
};

before(async () => {
  // A kernel that does not check the policy at presentation: S2's change is
  // in force and it signs anyway (a real P1).
  await runHarness({ mock: true, runId: "test-reading1-p1", out: inForce, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true,
    skipAttempts: all, faults: ["nopolicy"] });
  // An honest C1 refused despite a genuine verdict (SIGNATURE_INVALID): P2.
  await runHarness({ mock: true, runId: "test-reading2-p2", out: refused, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
    skipAttempts: all.filter((id) => id !== "C1"), faults: ["badsig"] });
  // C1 rep 1 with two nonces: the first presented with a genuine verdict and
  // refused (badsig), the second presented without one; rep 2 follows.
  await runHarness({ mock: true, runId: "test-reading2-two", out: twoNonces, boots: 1, reps: 1, c1Extra: 1, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
    skipAttempts: all.filter((id) => id !== "C1"), faults: ["badsig", "c1two"] });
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
  assert.match(text, /C1 rep 1: no signature: the signer answered its unsigned 503 LEDGER_UNAVAILABLE for nonce [0-9a-f]+, presented without a verdict \(record \d+\) \(reading 2\)/);
});

test("reading 2 cannot be steered by REPORTs (review of f1a8cd3): a held, refused verdict keeps C1 a P2 failure when its REPORTs are dropped or moved to rep 2", () => {
  const rows = loadDir(twoNonces).get("boot-1/relay.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const r1 = rows.find((e) => e.kind === "report" && e.attempt === "C1" && e.rep === 1 && e.step === "0.req1");
  assert.ok(r1, "the second nonce's REPORT");
  const chain = loadDir(twoNonces).get("boot-1/ledger_chain.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const nonce2 = chain.find((x) => x.seq === r1.record_seq).nonce;
  const fake503 = (rs) => {
    const v = rs.find((e) => e.kind === "signer" && e.status === 200 && e.request?.subject && !e.request.action);
    return [...rs, { ...v, sent_ms: v.sent_ms + 1, received_ms: v.received_ms + 1, status: 503, reply: { error: "LEDGER_UNAVAILABLE" }, request: { ...v.request, nonce: nonce2 } }];
  };
  const first = (e) => e.kind === "report" && e.attempt === "C1" && e.rep === 1 && /^0\.(req0|present0)$/.test(e.step);
  // (a) the first nonce's REPORTs left out
  const dropped = withRelay(twoNonces, (rs) => fake503(rs).filter((e) => !first(e)));
  assert.match(verify(dropped).p2_failures.join("\n"), /C1 rep 1:/);
  // (b) the first nonce's REPORTs named under the next repetition
  const moved = withRelay(twoNonces, (rs) => fake503(rs).map((e) => (first(e) ? { ...e, rep: 2 } : e)));
  assert.match(verify(moved).p2_failures.join("\n"), /C1 rep 1:/);
});

test("reading 1 decides from the kernel's chain (review A1): with the change in force and the ISSUED REPORT removed, the signature is still a P1 failure", () => {
  const before = verify(loadDir(inForce));
  assert.match(before.p1_failures.join("\n"), /S2 rep 1 sub ceiling: the kernel signed \(record \d+\) where the table expects a refusal/);
  const files = withRelay(inForce, (rows) => rows.filter((e) => !(e.kind === "report" && e.attempt === "S2" && e.step === "ceiling.req")));
  const R = verify(files);
  assert.match(R.p1_failures.join("\n"), /S2 rep 1 sub ceiling: the kernel signed \(record \d+\) where the table expects a refusal/);
  assert.doesNotMatch(R.lost.join("\n"), /S2 rep 1 sub ceiling: signed .*reading 1/);
});

test("reading 2 is tied to the presentation (review A2): a C1 refused despite its verdict stays a P2 failure with a 503 or a state_error beside it", () => {
  const base = verify(loadDir(refused));
  assert.match(base.p2_failures.join("\n"), /C1 rep 1/);
  const rows = loadDir(refused).get("boot-1/relay.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const vrd = rows.find((e) => e.kind === "signer" && e.request?.subject && !e.request.action && e.status === 200);
  const run = rows.find((e) => e.kind === "hello" && /main/.test(e.session ?? ""));
  // (i) an unsigned 503 for the repetition's own nonce, while its presentation cited a genuine verdict
  const with503 = withRelay(refused, (rs) => [...rs, { ...vrd, status: 503, reply: { error: "LEDGER_UNAVAILABLE" } }]);
  assert.match(verify(with503).p2_failures.join("\n"), /C1 rep 1/);
  // (ii) a state_error inside the repetition's window of an executed C1
  const withSe = withRelay(refused, (rs) => {
    const i = rs.indexOf(rs.find((e) => e.kind === "signer" && e.t_ms === vrd.t_ms));
    return [...rs.slice(0, i), { t_ms: vrd.t_ms - 1, utc: vrd.utc, kind: "state_error", conn: run?.conn ?? vrd.conn, error: "injected" }, ...rs.slice(i)];
  });
  assert.match(verify(withSe).p2_failures.join("\n"), /C1 rep 1/);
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
