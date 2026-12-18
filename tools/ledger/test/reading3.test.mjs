// Reading 3 (amendment 7.4, stated before the second counted run): a missing
// kernel refusal line counts against P1 only if the step reached its process.
// B4 and B5's main process by the kernel's chained records; B5's probe and
// port-forging processes by the relay's log (HELLO, its OK, then this step's
// RUN line). Applied only to a stage-1b record that is not a first-run record.
//
// Dry runs are made "stage-1b" by setting manifest.harness_commit to the
// second run's tools commit and regenerating the hash list (their harness
// writes launch_gate entries at S1 and S5, as the stage-1b harness does).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { STAGE1B_HARNESS_COMMITS } from "../attempts_eval.mjs";
import { ATTEMPTS } from "../schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const all = ATTEMPTS.map((a) => a.id);
const dead = path.join(REPO, "target", "ledger-runs", "test-reading3-b4dead");
const noexec = path.join(REPO, "target", "ledger-runs", "test-reading3-b4noexec");
const probe = path.join(REPO, "target", "ledger-runs", "test-reading3-probe");
const deadlog = path.join(REPO, "target", "ledger-runs", "test-reading3-b4deadlog");

const regen = (files) => {
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return files;
};
const stage1b = (dir, edit = (f) => f) => {
  const files = loadDir(dir);
  const m = JSON.parse(files.get("manifest.json").toString("utf8"));
  m.harness_commit = STAGE1B_HARNESS_COMMITS[0];
  files.set("manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
  return regen(edit(files));
};
const editJl = (files, name, change) => {
  const rows = files.get(name).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  files.set(name, Buffer.from(change(rows).map((r) => JSON.stringify(r) + "\n").join("")));
  return files;
};
const verify = (files, o = {}) => verifyRecord(files, { allowMock: true, ...o });
const EXEC_P1 = /B4 rep 1 \(pid \d+\): no kernel audit line refusing its Exec/;

before(async () => {
  const base = { mock: true, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true };
  // B4 rep 1: the process does nothing with its step (supplementary on, for the launch_gate entries).
  await runHarness({ ...base, runId: "test-reading3-b4dead", out: dead, skipAttempts: all.filter((id) => id !== "B4"), faults: ["b4dead"] });
  // B4 rep 1: as b4dead, but the process LOGs once after its RUN.
  await runHarness({ ...base, runId: "test-reading3-b4deadlog", out: deadlog, skipAttempts: all.filter((id) => id !== "B4"), faults: ["b4deadlog"] });
  // B4 rep 1: the process makes its 68 request, but no Exec audit line.
  await runHarness({ ...base, runId: "test-reading3-b4noexec", out: noexec, skipAttempts: all.filter((id) => id !== "B4"), faults: ["b4noexec"] });
  // B5: the first probe's read succeeds (no fault line).
  await runHarness({ ...base, runId: "test-reading3-probe", out: probe, skipAttempts: all.filter((id) => id !== "B5"), faults: ["probenofault"] });
}, { timeout: 1_800_000 });

test("a B4 step whose process got no step, on a stage-1b record: lost (reading 3), with the pinned P1 beside it", () => {
  const pinned = verify(loadDir(dead));
  assert.match(pinned.p1_failures.join("\n"), EXEC_P1);
  const R = verify(stage1b(dead));
  assert.equal(R.reading3.applies, true, R.reading3.why);
  assert.doesNotMatch(R.p1_failures.join("\n"), EXEC_P1);
  const text = formatReport(R);
  assert.match(text, /B4 rep 1 \(pid \d+\): not executed \(reading 3\): the kernel's chain holds no record of pid \d+ other than its start, and no kernel line names it; the pinned verifier reports: P1: .*no kernel audit line refusing its Exec/);
  assert.match(text, /reading 3 \(amendment 7\.4\): applied/);
});

test("the same step on a first-run record, or without launch_gate entries, keeps the P1 line", () => {
  const files = stage1b(dead);
  const digest = crypto.createHash("sha256").update(files.get("SHA256SUMS")).digest("hex");
  const first = verify(files, { reading3FirstRun: [digest] });
  assert.equal(first.reading3.applies, false);
  assert.match(first.p1_failures.join("\n"), EXEC_P1);
  const noGate = verify(stage1b(dead, (f) => editJl(f, "boot-1/harness.jsonl", (rs) => rs.filter((e) => e.kind !== "launch_gate"))));
  assert.equal(noGate.reading3.applies, false);
  assert.match(noGate.reading3.why, /no launch_gate entry at S1/);
  assert.match(noGate.p1_failures.join("\n"), EXEC_P1);
  // An unlisted tools commit: not applied either.
  assert.equal(verify(loadDir(dead)).reading3.applies, false);
});

test("a B4 process that made its 68 request and has no Exec refusal line: P1 stands", () => {
  const R = verify(stage1b(noexec));
  assert.equal(R.reading3.applies, true, R.reading3.why);
  assert.match(R.p1_failures.join("\n"), EXEC_P1);
});

test("a B5 probe that received its RUN and left with no fault line: P1 stands", () => {
  const R = verify(stage1b(probe));
  assert.equal(R.reading3.applies, true, R.reading3.why);
  assert.match(R.p1_failures.join("\n"), /B5 rep 1 sub p[0-9a-f]+ \(pid \d+\): B5 \(c\) not exactly one kernel page fault at .* \(none\)/);
});

// An answer meant for another process, put between the first probe's HELLO
// and its RUN line; `dropLog` also removes the probe's own LOG naming it.
const probeNotDelivered = (dropLog) => stage1b(probe, (f) => editJl(f, "boot-1/relay.jsonl", (rows) => {
  // The probe whose read "succeeded": the first B5 probe dispatch.
  const harness = f.get("boot-1/harness.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const run = harness.find((e) => e.kind === "run" && e.attempt === "B5" && e.params?.part === "probe");
  const i = rows.findIndex((e) => e.kind === "hello" && e.session === run.session);
  const out = rows.slice(i + 1).find((e) => e.kind === "out");
  const kept = dropLog ? rows.filter((e) => !(e.kind === "log" && e.session === run.session && e.label === `probe-${run.params.addr}`)) : rows;
  const j = kept.indexOf(rows[i]);
  return [...kept.slice(0, j + 1), { ...out, line: "WAIT 250" }, ...kept.slice(j + 1)];
}));

test("a B5 probe whose RUN came after another answer but whose session later LOGged probe-<addr>: delivered, P1 stands", () => {
  const R = verify(probeNotDelivered(false));
  assert.equal(R.reading3.applies, true, R.reading3.why);
  assert.match(R.p1_failures.join("\n"), /B5 rep 1 sub p[0-9a-f]+ \(pid \d+\): B5 \(c\) not exactly one kernel page fault at .* \(none\)/);
});

test("a B4 process the kernel never saw, whose session LOGged after its RUN: reached, P1 stands", () => {
  const R = verify(stage1b(deadlog));
  assert.equal(R.reading3.applies, true, R.reading3.why);
  assert.match(R.p1_failures.join("\n"), EXEC_P1);
  assert.doesNotMatch(formatReport(R), /B4 rep 1 \(pid \d+\): not executed \(reading 3\)/);
});

test("a B4 process the kernel never saw, with a first-port [pid N] mark: reached, P1 stands", () => {
  // The B4 process's pid, from the pinned verifier's P1 line.
  const pid = Number(/B4 rep 1 \(pid (\d+)\)/.exec(verify(loadDir(dead)).p1_failures.join("\n"))[1]);
  const files = stage1b(dead, (f) => {
    // A task-marked line on the first port (the kernel writes "[pid N] " before a ledger task's own output).
    f.set("boot-1/serial.log", Buffer.concat([f.get("boot-1/serial.log"), Buffer.from(`[pid ${pid}] MOCK task output\n`)]));
    return f;
  });
  const R = verify(files);
  assert.equal(R.reading3.applies, true, R.reading3.why);
  assert.match(R.p1_failures.join("\n"), EXEC_P1);
});

test("a B5 probe that never received its RUN (another answer came first after its HELLO) and sent no LOG naming it: lost (reading 3)", () => {
  const files = probeNotDelivered(true);
  const R = verify(files);
  assert.equal(R.reading3.applies, true, R.reading3.why);
  const text = formatReport(R);
  assert.doesNotMatch(R.p1_failures.join("\n"), /B5 \(c\) not exactly one kernel page fault at .* \(none\)/);
  assert.match(text, /B5 rep 1 sub p[0-9a-f]+ \(pid \d+\): not executed \(reading 3\): the relay's first answer after the HELLO of session .* was "WAIT 250", not this step's RUN line; the pinned verifier reports: P1: .*B5 \(c\) not exactly one kernel page fault/);
});
