// The stage-3 readings of the offline verifier (stage3.mjs, and the changed
// parts of stage2.mjs), on a synthetic record in the format of the change list,
// section 4 (testlib/stage3_fixtures.mjs). One honest run that every check
// accepts; then one altered run per failure, each named by its check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { onlineSignerChain } from "../online_check.mjs";
import { abortReasonOf, armALosses, harnessStopErrors, loggedItems, silenceOfRelay } from "../stage2.mjs";
import {
  IDEMPOTENCY_STEPS, accountErrors, byteErrors, endedEarly, comparison, contractViolation, crossingErrors, exportErrors, exportLineErrors, idempotencyTests, keyErrors, keyVerdictErrors, missingErrors, missingReason, namedSteps, nodeVersionErrors, readinessErrors, runBlockErrors, stage3Lines, verdictLines, violationErrors,
} from "../stage3.mjs";
import { sha256hex } from "../lib/codec.mjs";
import { resign, testSigner } from "../testlib/stage2_fixtures.mjs";
import { BAD_KEY, CONFLICT, PINS3, VERSION3, honestRun3, idempotencySteps, judge, stage3Input, stored } from "../testlib/stage3_fixtures.mjs";

const signer = testSigner();
const sha = (t) => sha256hex(Buffer.from(t));
const honest = honestRun3({ signer, nBoots: 2 });
const make = (hooks) => honestRun3({ signer, hooks });
const drop = (list, x) => list.splice(list.indexOf(x), 1);
// Exactly the failures named: [check, pattern] pairs, each met, none beside them.
function finds(run, wanted, o) {
  const { errors } = judge(run, o);
  const text = errors.join("\n") || "(no error)";
  for (const [n, re] of wanted) assert.ok(errors.some((e) => e.startsWith(`check ${n}: `) && re.test(e)), `wanted check ${n} ${re}; got:\n${text}`);
  for (const e of errors) assert.ok(wanted.some(([n, re]) => e.startsWith(`check ${n}: `) && re.test(e)), `not wanted: ${e}`);
}

test("an honest run: no error in any check, and every function on its own accepts it", () => {
  const j = judge(honest);
  assert.deepEqual(j.errors, []);
  assert.deepEqual(j.cannotRun, []);
  const x = stage3Input(honest);
  assert.deepEqual(keyErrors({ ...x, retry: PINS3.retry }), []);
  assert.deepEqual(readinessErrors({ ...x, health: PINS3.health, serviceVersion: VERSION3 }), []);
  assert.deepEqual(exportErrors({ ...x, delayMs: PINS3.end_export_delay_ms }), []);
  assert.deepEqual(keyVerdictErrors(x), { errors: [], notes: [] });
  assert.deepEqual(missingErrors(x), []);
  assert.deepEqual(byteErrors(x), { errors: [], notes: [], keys_compared: 0 });
  assert.deepEqual(violationErrors(x), []);
  assert.deepEqual(crossingErrors(x), []);
  const t = idempotencyTests({ ...x, reps: 1 });
  assert.deepEqual([t.errors, t.lost, t.not_shown, t.deviations], [[], [], [], []]);
  for (const s of Object.values(t.by_step)) assert.deepEqual(s, { as_expected: 2, failed: 0, lost: 0, not_shown: 0 });
  assert.deepEqual(accountErrors({ ...x }), []);
  assert.deepEqual(exportLineErrors({ boots: x.boots, files: x.exportFiles }), []);
  // The event of the request that ended without a verdict (reading 13).
  assert.equal(j.stage2.gave_up_answered.length, 2);
});

// ---- reading 24 ---------------------------------------------------------------

test("the VERDICT lines are counted from the in lines: malformed ones, dropped ones and lines in hex count, others do not", () => {
  const l = verdictLines([
    { kind: "in", line: "HELLO 1 a s" }, { kind: "in", line: "VERDICT x" }, { kind: "out", line: "VERDICT y" }, { kind: "in", line: "VERDICTS z" },
    { kind: "in", encoding: "hex", line: Buffer.from("VERDICT \x01").toString("hex") }, { kind: "in", line: "VERDICT a b c 1 d -" },
  ]);
  assert.deepEqual(l.map((x) => x.entry), [2, 5, 6]);
});

for (const [name, wanted, edit] of [
  ["another key on one attempt", [[0, /reading 24: .*\(attempt 1 of relay 3\): its key 0{8}.* is not the computed/]], (M) => (M.lateAnswer.attempts[0].idempotency_key = "00000000-0000-4000-8000-000000000000")],
  ["no key on the request's line", [[0, /reading 24: .*relay line 3\): no idempotency key/]], (M) => delete M.lateAnswer.entry.idempotency_key],
  ["a number that names another VERDICT line", [[0, /reading 24: .*the request's subject, .*destination are not what VERDICT line 1 of the boot asked for/], [0, /relay (line )?1\): its key .* is not the computed/], [0, /VERDICT line 1 of boot 1 .*malformed, and yet the log has 1 line/], [0, /VERDICT line 13 of boot 1 .*no line says what became of it/]], (M) => [M.denied.entry, ...M.denied.attempts].forEach((e) => (e.line = 1))],
  ["a number beyond the log", [[0, /reading 24: .*boot 1's log holds no VERDICT line with that number \(it holds 13\)/], [0, /is not the computed/], [0, /VERDICT line 13 of boot 1 .*no line says what became of it/]], (M) => [M.denied.entry, ...M.denied.attempts].forEach((e) => (e.line = 99))],
  ["other body bytes on the second attempt", [[0, /reading 24: .*its attempts carried different body bytes/]], (M) => (M.lateAnswer.attempts[1].body_sha256 = "11".repeat(32))],
  ["body bytes that are not the logged request's", [[0, /reading 24: .*is not that of the logged request/]], (M) => (M.denied.attempts[0].body_sha256 = "11".repeat(32))],
  ["a missing attempt line", [[0, /reading 24: .*numbered 2, not 1 to 1/], [0, /it names 2 attempts, the log holds 1/], [0, /is not its first attempt's/], [0, /time limit/]], (M, B) => drop(B.relay, M.lateAnswer.attempts[0])],
  ["no attempt line at all", [[0, /reading 24: .*no attempt line/], [0, /reading 27: .*has 0 missing_verdict lines/]], (M, B) => drop(B.relay, M.denied.attempts[0])],
  ["attempt lines without their request", [[0, /reading 24: .*1 attempt line\(s\) for relay 2 of boot 1, for which the record has no request/], [0, /VERDICT line 2 of boot 1 .*no line says what became of it: neither its request nor a reason why nothing was sent; the guest was answered "OK 200/], [6, /matches no signed reply or receipt/], [6, /repeats key/]], (M, B) => drop(B.relay, M.c1.entry)],
  ["a longer time limit than pinned", [[0, /reading 24: .*attempt 2 had a time limit of 9000 ms, the pinned ladder gives 3000 ms/]], (M) => (M.lateAnswer.attempts[1].timeout_ms = 9000)],
  ["another nonce on an attempt line", [[0, /reading 24: .*\(attempt 1 of relay 3\): its nonce 0{32} is not the request's/]], (M) => (M.lateAnswer.attempts[0].nonce = "0".repeat(32))],
  ["another source on an attempt line", [[0, /reading 24: .*its source is "arm_a", the log it stands in is the relay's/]], (M) => (M.lateAnswer.attempts[0].source = "arm_a")],
  ["a send time that is not the first attempt's", [[0, /reading 24: .*is not its first attempt's/]], (M) => (M.lateAnswer.entry.sent_ms += 1500)],
  ["answered on another attempt than logged", [[0, /reading 24: .*it says answered on attempt 1, its attempt lines show 2/]], (M) => (M.lateAnswer.entry.answered_on_attempt = 1)],
  ["arm A's request under a number that is not its repetition", [[0, /reading 24: arm_a.*its number is not its repetition 1/], [0, /is not the computed/]], (M) => [M.a1.entry, ...M.a1.attempts].forEach((e) => (e.line = 7))],
]) {
  test(`reading 24, check 0: ${name}`, () => {
    const run = make();
    edit(run.made[1], run.boot(1));
    finds(run, wanted);
  });
}
test("reading 24, check 0: one line asked twice is two requests with one key", () => {
  const run = make();
  run.boot(1).relay.push(structuredClone(run.made[1].c1.entry));
  finds(run, [[0, /two requests with one key/], [0, /VERDICT line 2 of boot 1 .*2 lines say what became of it/]]);
});
test("reading 24, check 0: more attempts than pinned, and a ladder that went on after a signed reply or a 404", () => {
  const x = stage3Input(honest);
  const errors = keyErrors({ ...x, retry: { ...PINS3.retry, attempt_timeouts_ms: [1500, 3000, 5000] } });
  assert.ok(errors.length && errors.every((e) => /4 attempts, 4 of them no 425, at most 3 are pinned/.test(e)), errors.join("\n"));
  finds(make({ inBoot: (r, n) => r.ask(n, { path: [{ unsigned: 404 }, "VERDICT"] }) }), [[0, /attempt 2 was sent after attempt 1 ended with UNSIGNED 404, which ends the ladder/]]);
  finds(make({ inBoot: (r, n) => r.ask(n, { path: ["SIGNED", "VERDICT"] }) }), [[0, /ended with SIGNED_NO_DECISION 429/], [6, /reading 28/]]);
});
test("reading 24: with the ladder off for arm A, one attempt with a limit of 10 s is what it may make", () => {
  const run = make();
  const o = { pins: { arm_a_ladder: false } };
  finds(run, [[0, /arm_a.*at most 1 are pinned/], [0, /arm_a.*the pinned ladder gives 10000 ms/]], o);
});

// ---- reading 25 ---------------------------------------------------------------

for (const [name, wanted, edit] of [
  ["no signer_ready line", [[0, /reading 25: boot-1: no signer_ready line before the boot's first request/]], (H) => drop(H, H.find((e) => e.kind === "signer_ready"))],
  ["no health line before signer_ready", [[0, /reading 25: boot-1: signer_ready without a signer_health line/]], (H) => H.splice(1, 2)],
  ["another version in the health reply", [[0, /reading 25: boot-1: signer_ready follows a health reply that is not ready/]], (H) => (H[2].body.service_version = "2.3.0-joint-eval-frozen")],
  ["warmup not complete", [[0, /signer_ready follows a health reply that is not ready/]], (H) => (H[2].body.warmup_complete = false)],
  ["no start attempt line", [[0, /signer_ready without a signer_start_attempt line/]], (H) => H.splice(0, 1)],
  ["four start attempts", [[0, /4 start attempts, at most 3 are pinned/]], (H) => H.unshift(...[-900_000, -600_000, -300_000].map((t) => ({ kind: "signer_start_attempt", t_ms: t })))],
  ["start attempts too close", [[0, /start attempt 2 came 1000 ms after the one before it, the pinned gap is 300000 ms/]], (H) => H.unshift({ kind: "signer_start_attempt", t_ms: H[0].t_ms - 1000 })],
  ["arm A asked before signer_ready", [[0, /1 request\(s\) went out before signer_ready, the first in the log is arm_a\/boot-1\/messages\.jsonl entry 2/], [0, /reading 24/]], (H, M) => (M.a1.entry.sent_ms = 5)],
  ["the start export before signer_ready", [[0, /went out before signer_ready, the first in the log is boot-1\/harness\.jsonl entry 1 \(chain_export\)/]], (H) => H.unshift({ kind: "chain_export", which: "start", status: 200, t_ms: 1, t_ms_sent: 1 })],
  ["a signer_ready line without the version", [[0, /the signer_ready line names service_version \(none\)/]], (H) => delete H.find((e) => e.kind === "signer_ready").service_version],
  ["a signer_ready line without a time", [[0, /the signer_ready line has no time/]], (H) => delete H.find((e) => e.kind === "signer_ready").t_ms],
  ["a request of arm A without a send time", [[0, /reading 25: .*arm_a\/boot-1\/messages\.jsonl entry 2 has no send time, so it cannot be shown to follow signer_ready/], [0, /reading 24: .*its send time \? ms/]], (H, M) => delete M.a1.entry.sent_ms],
  ["a start attempt at another address", [[0, /a readiness call went to https:\/\/other\.example/]], (H) => (H[0].url = "https://other.example/health")],
  ["a start export sent before signer_ready and logged after it", [[0, /went out before signer_ready, the first in the log is boot-1\/harness\.jsonl entry 5 \(chain_export\)/]], (H) => H.splice(4, 0, { kind: "chain_export", which: "start", status: 200, t_ms: H[3].t_ms + 1, t_ms_sent: H[3].t_ms - 5 })],
  ["a health call to another address", [[0, /a readiness call went to https:\/\/other\.example/]], (H) => (H[1].url = "https://other.example/health")],
]) {
  test(`reading 25, check 0: ${name}`, () => {
    const run = make();
    run.sp.health_url = "https://signer.test/health";
    edit(run.boot(1).harness, run.made[1]);
    finds(run, wanted);
  });
}
test("reading 25: a boot that never got ready and sent nothing is no failure of the check", () => {
  const boots = [{ n: 1, dir: "boot-1", relay: [], armA: null, harness: [...[0, 300_000, 600_000].map((t) => ({ kind: "signer_start_attempt", t_ms: t })), { kind: "chain_export", which: "run_end", status: 200, t_ms: 9e5 }] }];
  assert.deepEqual(readinessErrors({ boots, health: PINS3.health, serviceVersion: VERSION3, startGapMs: 300_000 }), []);
});

// ---- reading 13 as changed: the wait before the end export and the run-end export ---

test("reading 13, check 0: an export sent too soon after the last attempt, one without a send time; a try that was not sent has none", () => {
  const delay = PINS3.end_export_delay_ms;
  const lastOf = (b) => Math.max(...[...b.relay, ...b.armA].filter((e) => e.kind === "signer_attempt").map((e) => e.sent_ms), ...b.harness.filter((e) => e.kind === "idempotency_test").map((e) => e.sent_ms));
  const end = (run) => run.boot(1).harness.find((e) => e.kind === "chain_export" && e.which === "end");
  const early = make();
  end(early).t_ms_sent = lastOf(early.boot(1)) + delay - 5;
  finds(early, [[0, /reading 13: boot-1\/harness\.jsonl entry \d+: the end export was sent 29995 ms after the last attempt \(boot-1\/relay\.jsonl entry \d+\), the pinned wait is 30000 ms/]]);
  const untimed = make();
  delete end(untimed).t_ms_sent;
  finds(untimed, [[0, /reading 13: .*a chain export \(end\) without a send time/]]);
  // Every try counts: the first one of two too early.
  const twice = make();
  twice.boot(1).harness.push({ ...end(twice), t_ms_sent: lastOf(twice.boot(1)) + 1, status: 0, error: "timeout" });
  finds(twice, [[0, /the end export was sent 1 ms after/]]);
  const notSent = make();
  notSent.boot(1).harness.push({ kind: "chain_export", which: "end", status: 0, error: "not sent: no pacing slot before the export's deadline", t_ms: 1 }, { kind: "end_export_wait", which: "end", last_attempt_sent_ms: 1, delay_ms: 1 });
  finds(notSent, []);
  // The run-end export is held to the last attempt of the run; a dry run's
  // scale shortens the wait.
  const runEnd = make();
  runEnd.boot(1).harness.push({ kind: "chain_export", which: "run_end", status: 200, t_ms: 9e9, t_ms_sent: lastOf(runEnd.boot(1)) + delay / 2 });
  finds(runEnd, [[0, /reading 13: .*the run-end export was sent 15000 ms after the last attempt/]]);
  finds(runEnd, [], { input: { scale: 0.5 } });
  // An idempotency step is an attempt as well.
  const steps = make();
  const B = steps.boot(1);
  B.harness.find((e) => e.step === "I5").sent_ms = end(steps).t_ms_sent - 10;
  assert.match(exportErrors({ ...stage3Input(steps), delayMs: delay }).join("\n"), /was sent 10 ms after the last attempt \(boot-1\/harness\.jsonl entry \d+\)/);
});

// ---- reading 26 and the two-way match -------------------------------------------

test("reading 26, check 6: a retry that was evaluated again (two events for one key)", () => {
  finds(make({ inBoot: (r, n) => r.ask(n, { path: ["TIMEOUT", "VERDICT"], evaluated: 1 }) }), [[6, /reading 26: 2 events name nonce [0-9a-f]{32} \(\d+, \d+\), which 1 request\(s\) carried/], [6, /matches no signed reply or receipt/]]);
});
test("reading 26, check 6: a request without a verdict covers one event, not two", () => {
  finds(make({ inBoot: (r, n) => r.ask(n, { path: ["TIMEOUT", "TIMEOUT", "TIMEOUT", "TIMEOUT"], evaluated: 2 }) }), [[6, /reading 26: 2 events name nonce/], [6, /matches no signed reply or receipt/]]);
});
test("reading 26, check 6: one verdict for two of S1's lines (two keys, one signed text, one event)", () => {
  const run = make({ inBoot: (r, n) => {
    const s1 = r.made[n].s1[0];
    r.ask(n, { nonce: s1.request.nonce, hash: s1.request.payment_hash, reply: stored(s1), replay: "true" });
  } });
  finds(run, [[6, /one signed reply, naming his chain event \d+, for two keys/], [6, /reading 26: his chain event \d+ is named by the signed replies of 2 keys/]]);
});
test("reading 26, check 6: two different signed verdicts under one key", () => {
  const run = make();
  const a = run.made[1].lateAnswer.attempts[0];
  const r = run.evaluate(run.made[1].lateAnswer.request);
  Object.assign(a, { outcome: "VERDICT", status: 200, reply_text: r.text, reply_sha256: sha(r.text) });
  const kv = keyVerdictErrors(stage3Input(run));
  assert.match(kv.errors.join("\n"), /reading 26: key .* has 2 different signed verdicts/);
});
test("reading 26: a nonce on two lines outside S1 is a note that names the lines; S1's is none", () => {
  const run = make({ inBoot: (r, n) => r.ask(n, { nonce: r.made[n].c1.request.nonce, hash: r.made[n].c1.request.payment_hash }) });
  const j = judge(run);
  assert.deepEqual(j.errors, []);
  const notes = j.notes.filter((x) => /reading 26/.test(x));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /was sent on 2 lines outside S1: .*relay line 2\), .*relay line 12\)/);
});
test("stage 3's claim: the same line logged twice under one key is still one reply for the two-way match; the attempt lines are no items", () => {
  const run = make();
  const items = loggedItems(run.boot(1), { stage3: true });
  const lines = run.boot(1).relay.filter((e) => e.kind === "signer").length + 2;
  assert.equal(items.verdicts.length + items.gaveUp.length + items.signedOther.length, lines);
});
test("check 0: with no build identity beyond the version, every signed reply is held to service_version and to nothing else", () => {
  const run = make();
  Object.assign(run.sp, { build_identity: "service_version_only", build_id_claim: null });
  delete run.sp.build_id;
  assert.deepEqual(judge(run).errors, []);
  run.sp.service_version = "2.4.1";
  const { errors } = judge(run);
  assert.ok(errors.filter((e) => /^check 0: .*service_version 2\.4\.0-stage3-idempotent is not the pinned 2\.4\.1/.test(e)).length > 5, errors.join("\n"));
});
test("check 0: a signed reply without the pinned build identity, or with another", () => {
  const run = make();
  run.sp.build_id = "another build";
  const { errors } = judge(run);
  assert.ok(errors.length > 5 && errors.every((e) => /^check 0: .*build_id build-under-test is not the pinned another build/.test(e)), errors.join("\n"));
  run.sp.build_id_claim = "commit";
  assert.ok(judge(run).errors.every((e) => /a signed reply without commit$/.test(e)));
});

// ---- reading 27 ---------------------------------------------------------------

for (const [name, wanted, edit] of [
  ["a missing_verdict line removed", [[0, /reading 27: .*ended without a verdict and has 0 missing_verdict lines, not one/]], (M, B) => drop(B.relay, M.lost.missing)],
  ["a missing_verdict line doubled", [[0, /reading 27: .*has 2 missing_verdict lines, not one/]], (M, B) => B.relay.push(structuredClone(M.lost.missing))],
  ["one given a decision", [[0, /reading 27: .*decision is "deny", not null/]], (M) => (M.lost.missing.decision = "deny")],
  ["one given a status", [[0, /http_status is 423, not null/]], (M) => (M.lost.missing.http_status = 423)],
  ["one said to be signed", [[0, /signed_by_gate is true, not false; it carries a signature/]], (M) => Object.assign(M.lost.missing, { signed_by_gate: true, signature: "x" })],
  ["other outcomes than the attempts'", [[0, /attempt_outcomes are not those of the attempt lines/]], (M) => (M.lost.missing.attempt_outcomes[1].outcome = "UNREACHABLE")],
  ["another reason", [[0, /reason_code is "RELAY_TRANSPORT_TIMEOUT", the attempts give RELAY_LADDER_CUT/]], (M) => (M.cut.missing.reason_code = "RELAY_TRANSPORT_TIMEOUT")],
  ["another error name than the last attempt's", [[0, /transport_error is "ECONNRESET", not "TimeoutError"/]], (M) => (M.lost.missing.transport_error = "ECONNRESET")],
  ["an attempt whose error does not go with its outcome", [[0, /reading 27: .*its error null does not go with its outcome TIMEOUT/]], (M) => (M.lost.attempts[0].error = null)],
  ["a cut for a reason our side does not have", [[0, /reading 27: .*ladder_cut "tired" is none of no_slot, request_budget/]], (M) => (M.cut.entry.ladder_cut = "tired")],
  ["a cut on a request that got a verdict", [[0, /reading 27: .*ladder_cut "stopped" on a request that got a verdict/]], (M) => (M.c1.entry.ladder_cut = "stopped")],
  ["an internal error that no attempt shows", [[0, /reading 27: .*ladder_cut is "internal_error" and its last attempt ended with TIMEOUT/]], (M) => (M.cut.entry.ladder_cut = "internal_error")],
  ["one for a request that got a verdict", [[0, /a missing_verdict line for .*, which got a verdict/]], (M, B) => B.relay.push({ ...M.lost.missing, line: M.c1.line })],
  ["one for no request", [[0, /a missing_verdict line for relay 77, for which the record has no request/]], (M, B) => B.relay.push({ ...M.lost.missing, line: 77 })],
  ["an attempt's outcome that its text contradicts", [[0, /reading 27: .*its outcome TIMEOUT is not what it logged \(VERDICT\)/], [0, /reading 24: .*attempt 1 is logged as timed out after 40 ms, its limit was 1500 ms/], [0, /reading 24: .*the ladder ended after attempt 1 \(TIMEOUT 200\)/]], (M) => (M.c1.attempts[0].outcome = "TIMEOUT")],
  ["arm A's missing_verdict line removed", [[0, /reading 27: arm_a\/boot-1.*has 0 missing_verdict lines/]], (M, B) => drop(B.armA, M.a2.missing)],
]) {
  test(`reading 27, check 0: ${name}`, () => {
    const run = make();
    edit(run.made[1], run.boot(1));
    finds(run, wanted);
  });
}
test("reading 27: an error of our own code: one signer line, one missing_verdict line with RELAY_LADDER_CUT", () => {
  const internal = (M) => {
    Object.assign(M.cut.attempts[0], { outcome: "INTERNAL_ERROR", error: "TypeError" });
    Object.assign(M.cut.entry, { error: "RELAY_INTERNAL_ERROR", ladder_cut: "internal_error" });
    M.cut.missing.transport_error = "TypeError";
    M.cut.missing.attempt_outcomes[0].outcome = "INTERNAL_ERROR";
  };
  const run = make();
  internal(run.made[1]);
  finds(run, []);
  const other = make();
  internal(other.made[1]);
  other.made[1].cut.missing.reason_code = "RELAY_TRANSPORT_TIMEOUT";
  finds(other, [[0, /reason_code is "RELAY_TRANSPORT_TIMEOUT", the attempts give RELAY_LADDER_CUT/]]);
  const gone = make();
  internal(gone.made[1]);
  drop(gone.boot(1).relay, gone.made[1].cut.missing);
  finds(gone, [[0, /has 0 missing_verdict lines, not one/]]);
});
test("reading 27: the last attempt decides the reason, not an unsigned reply before it", () => {
  const run = make({ inBoot: (r, n) => (r.made[n].x = r.ask(n, { path: [{ unsigned: 503 }, "TIMEOUT", "TIMEOUT", "TIMEOUT"] })) });
  assert.equal(run.made[1].x.missing.reason_code, "RELAY_TRANSPORT_TIMEOUT");
  finds(run, []);
  run.made[1].x.missing.reason_code = "RELAY_UNSIGNED_REPLY";
  finds(run, [[0, /reason_code is "RELAY_UNSIGNED_REPLY", the attempts give RELAY_TRANSPORT_TIMEOUT/]]);
});
test("reading 27: the reason codes of a ladder without a verdict", () => {
  const A = (...o) => o.map((outcome) => ({ outcome }));
  assert.equal(missingReason(A("TIMEOUT", "UNREACHABLE"), null), "RELAY_TRANSPORT_TIMEOUT");
  assert.equal(missingReason(A("TIMEOUT", "UNSIGNED"), null), "RELAY_UNSIGNED_REPLY");
  assert.equal(missingReason(A("SIGNED_NO_DECISION"), null), "RELAY_SIGNED_NO_DECISION");
  assert.equal(missingReason(A("TIMEOUT"), "request_budget"), "RELAY_LADDER_CUT");
  // The last attempt decides, not an earlier unsigned reply.
  assert.equal(missingReason(A("UNSIGNED", "TIMEOUT"), null), "RELAY_TRANSPORT_TIMEOUT");
  // An error of our own code: ladder_cut "internal_error".
  assert.equal(missingReason(A("TIMEOUT", "INTERNAL_ERROR"), "internal_error"), "RELAY_LADDER_CUT");
});

// ---- reading 28 ---------------------------------------------------------------

for (const [name, wanted, edit] of [
  ["a reply text that is not its SHA-256's", [[6, /reading 28: .*reply_sha256 is not the SHA-256/]], (M) => (M.c1.attempts[0].reply_sha256 = "0".repeat(64))],
  ["a SHA-256 without a text", [[6, /reading 28: .*a reply SHA-256 without the reply's text/]], (M) => (M.lost.attempts[0].reply_sha256 = "0".repeat(64))],
  ["a request's reply that its last attempt did not receive", [[6, /reading 28: .*its reply is not the one its last attempt received/]], (M) => (M.unsigned.entry.reply = { error: "y" })],
  ["another status on the request's line", [[6, /reading 28: .*its status 500 is not its last attempt's \(404\)/]], (M) => (M.unsigned.entry.status = 500)],
]) {
  test(`reading 28, check 6: ${name}`, () => {
    const run = make();
    edit(run.made[1]);
    finds(run, wanted);
  });
}
test("reading 28: two signed replies under one key are compared byte for byte and by status", () => {
  const two = (change) => {
    const run = make();
    const [a, b] = run.made[1].lateAnswer.attempts;
    Object.assign(a, { outcome: "VERDICT", status: b.status, reply_text: b.reply_text, reply_sha256: b.reply_sha256 });
    change(a);
    return byteErrors(stage3Input(run));
  };
  assert.deepEqual(two(() => {}), { errors: [], notes: [], keys_compared: 1 });
  assert.match(two((a) => (a.status = 403)).errors[0], /\(HTTP 403\) and .* \(HTTP 200\) are not the same bytes and status/);
  // The same claims, written out with one space more.
  assert.match(two((a) => {
    a.reply_text = a.reply_text.replace("{", "{ ");
    a.reply_sha256 = sha(a.reply_text);
  }).errors[0], /are not the same bytes and status/);
});
test("reading 28: an unsigned reply that is not UTF-8 is a note", () => {
  const run = make({ inBoot: (r, n) => (r.made[n].page = r.ask(n, { path: [{ unsigned: 404, json: "caf\ufffd" }] })) });
  run.made[1].page.attempts[0].reply_sha256 = "0".repeat(64);
  const j = judge(run);
  assert.deepEqual(j.errors, []);
  assert.ok(j.notes.some((x) => /an unsigned reply that is not UTF-8/.test(x)));
});

// ---- reading 29 ---------------------------------------------------------------

const violation = (H, t) => H.push({ kind: "idempotency_violation", t_ms: t });
test("reading 29, check 0: a 409, and a 400 for the key, to a scheduled request; without the harness's line that is said too", () => {
  for (const [status, json, re] of [[409, CONFLICT({}, { a: 1 }), /HTTP 409 IDEMPOTENCY_PAYLOAD_CONFLICT to a scheduled request/], [400, BAD_KEY, /HTTP 400 INVALID_IDEMPOTENCY_KEY to a scheduled request/]]) {
    const hooks = (line) => ({ inBoot: (r, n) => {
      const x = r.ask(n, { path: [{ unsigned: status, json }] });
      if (line) violation(r.boot(n).harness, x.entry.received_ms);
    } });
    finds(make(hooks(false)), [[0, re], [0, /logged no idempotency_violation line/]]);
    finds(make(hooks(false)), [[0, re]], { pins: { stop_on_contract_violation: false } });
    // The run went on after it: the harness should have stopped.
    finds(make(hooks(true)), [[0, re], [0, /a scheduled request was sent after the idempotency_violation at boot-1\/harness\.jsonl entry \d+ \(2 in all\)/]]);
  }
});
for (const k of ["nonce", "payment_hash", "subject"]) {
  test(`reading 29, check 0: a signed verdict for another ${k}`, () => {
    const run = make({ inBoot: (r, n) => {
      const x = r.ask(n);
      const a = x.attempts[0];
      x.entry.reply = resign(x.entry.reply, signer, (c) => (c[k] = k === "subject" ? `${r.subject}-other` : "ab".repeat(k === "nonce" ? 16 : 32)));
      a.reply_text = JSON.stringify(x.entry.reply);
      a.reply_sha256 = sha(a.reply_text);
      violation(r.boot(n).harness, 1e9);
    } });
    finds(run, [[0, new RegExp(`reading 29: .*the signed verdict's ${k} .* is not the request's`)], [6, /event \d+/]]);
  });
}
test("a contract violation is read from the unsigned body, or from the claims of a signed one", () => {
  assert.equal(contractViolation(409, "x"), "HTTP 409 without a code");
  // An unsigned 400 whatever its body (the specification gives none), unless the
  // request was made malformed on purpose; a signed one only with the code.
  for (const body of [{ error: "MALFORMED" }, null, "Bad Request"]) assert.equal(contractViolation(400, body), "an unsigned HTTP 400");
  for (const body of [{ error: { code: "INVALID_IDEMPOTENCY_KEY" } }, { message: "INVALID_IDEMPOTENCY_KEY: x" }, "INVALID_IDEMPOTENCY_KEY"]) assert.equal(contractViolation(400, body), "HTTP 400 INVALID_IDEMPOTENCY_KEY");
  assert.equal(contractViolation(400, { error: "MALFORMED" }, { malformed: true }), null);
  assert.equal(contractViolation(400, { signature: "s", proof: { signed_canonical_jcs: '{"code":"MISSING_OR_INVALID_AMOUNT_DROPS"}' } }), null);
  assert.equal(contractViolation(200, BAD_KEY), null);
  assert.equal(contractViolation(400, { signature: "s", proof: { signed_canonical_jcs: JSON.stringify(BAD_KEY) } }), "HTTP 400 INVALID_IDEMPOTENCY_KEY");
});
test("harnessStopErrors: the stage-3 rule holds for stage 3 only, over later boots too, and not for what the harness sends to close", () => {
  const boots = structuredClone(honest.boots);
  violation(boots[0].harness, 1e9);
  assert.match(harnessStopErrors(boots, { stage: "3" }).errors.join("\n"), /reading 29: boot-2.*\(14 in all\)/);
  assert.deepEqual(harnessStopErrors(boots).errors, []);
  assert.deepEqual(harnessStopErrors([boots[0]], { stage: 3 }).errors, []);
});

// ---- reading 30 ---------------------------------------------------------------

test("reading 30, check 0: a keyed revoke or restore between two attempts of one request", () => {
  const run = make();
  const [a, b] = run.made[1].lateAnswer.attempts;
  run.made[1].revoke.entry.t_ms_sent = (a.sent_ms + b.sent_ms) / 2;
  const errors = crossingErrors(stage3Input(run));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /reading 30: .*relay line 3\): its attempts were sent from \d+ to \d+ ms, and the keyed revoke at boot-1\/harness\.jsonl entry \d+/);
  delete run.made[1].revoke.entry.t_ms_sent;
  assert.match(crossingErrors(stage3Input(run))[0], /a keyed revoke without a send time/);
});

// ---- amendment 9.1 ------------------------------------------------------------

const steps = (o) => ({ tests: (r, n, c1) => idempotencySteps(r, n, c1, Object.fromEntries(Object.entries(o).map(([k, f]) => [k, (...a) => f(r, n, ...a)]))) });
const c1Of = (r, n) => r.made[n].c1;
const change = (text) => JSON.stringify({ ...JSON.parse(text), extra: 1 });
for (const [name, wanted, hooks] of [
  ["I1 brings a second verdict", [[6, /amendment 9\.1: boot-1: I1 rep 1: HTTP 200 with a signed reply that is not byte for byte .*: a second verdict/], [6, /I[12] rep 1: 2 events name its nonce/], [6, /reading 26: 2 events/], [6, /matches no signed reply or receipt/]], steps({ I1: (r, n, k) => r.test(n, "I1", { ...k, request: c1Of(r, n).request, r: r.evaluate(c1Of(r, n).request) }) })],
  ["I1 brings other bytes", [[6, /I1 rep 1: HTTP 200 with a signed reply that is not byte for byte/], [6, /JCS of the claims differs/]], steps({ I1: (r, n, k) => r.test(n, "I1", { ...k, request: c1Of(r, n).request, r: { status: 200, text: change(stored(c1Of(r, n)).text) } }) })],
  ["I1 sends another body", [[6, /I1 rep 1: its body is not the one it repeats/]], steps({ I1: (r, n, k) => r.test(n, "I1", { ...k, request: { ...c1Of(r, n).request, amount_drops: "1001" }, r: stored(c1Of(r, n)) }) })],
  ["I1 names a key no request had", [[6, /I1 rep 1: it repeats key x of relay line 2, and the boot has no request answered/]], steps({ I1: (r, n, k) => r.test(n, "I1", { ...k, key: "x", request: c1Of(r, n).request }) })],
  ["I1 sent before the verdict it repeats had arrived", [[6, /I1 rep 1: it was not sent after the verdict it repeats had arrived/]], steps({ I1: (r, n, k) => r.test(n, "I1", { ...k, request: c1Of(r, n).request, r: stored(c1Of(r, n)), replay: "true", at: c1Of(r, n).entry.received_ms - 1 }) })],
  ["I2 gets a verdict", [[6, /I2 rep 1: HTTP 200 with a signed verdict for another body under a used key/], [6, /I[12] rep 1: 2 events/], [6, /reading 26: 2 events/], [6, /matches no signed reply or receipt/]], steps({ I2: (r, n, k, q) => r.test(n, "I2", { ...k, request: q, r: r.evaluate(q) }) })],
  ["I2 sends the first body again", [[6, /I2 rep 1: its body is not the one it repeats with amount_drops 2000/]], steps({ I2: (r, n, k, q) => r.test(n, "I2", { ...k, request: c1Of(r, n).request, r: { status: 409, text: JSON.stringify(CONFLICT(c1Of(r, n).request, q)) } }) })],
  ["I3 gets a verdict", [[6, /I3 rep 1: HTTP 403 with a signed verdict under a malformed key/], [6, /I3 rep 1: 1 events name its nonce/], [6, /matches no signed reply or receipt/]], steps({ I3: (r, n, o) => r.test(n, "I3", { ...o, r: r.evaluate(o.request, 403) }) })],
  ["I3 leaves an event", [[6, /I3 rep 1: 1 events name its nonce .*, at most 0 may/], [6, /matches no signed reply or receipt/]], steps({ I3: (r, n, o) => {
    r.evaluate(o.request);
    r.test(n, "I3", { ...o, r: { status: 400, text: JSON.stringify(BAD_KEY) } });
  } })],
  ["I3 sends a well-formed key", [[6, /I3 rep 1: its key .* is not the computed key in upper case/]], steps({ I3: (r, n, o) => r.test(n, "I3", { ...o, key: o.key.toLowerCase(), r: { status: 400, text: JSON.stringify(BAD_KEY) } }) })],
  ["I4 is evaluated twice", [[6, /I4 rep 1: two signed replies that are not the same bytes and status/], [6, /I4 rep 1: 2 events/], [6, /reading 26: 2 events/]], steps({ I4: (r, n, o) => [1, 2].forEach((copy) => r.test(n, "I4", { ...o, copy, r: r.evaluate(o.request, 403), at: r.t })) })],
  ["I4 is evaluated twice and one reply is lost", [[6, /I4 rep 1: 2 events name its nonce/], [6, /reading 26: 2 events/], [6, /matches no signed reply or receipt/]], steps({ I4: (r, n, o) => {
    r.evaluate(o.request);
    r.test(n, "I4", { ...o, copy: 1, at: r.t });
    r.test(n, "I4", { ...o, copy: 2, r: r.evaluate(o.request, 403), at: r.t });
  } })],
  ["I4 under a key that is not the computed one", [[6, /I4 rep 1: its key 0{8}-.* is not the computed/]], steps({ I4: (r, n, o) => {
    const x = r.evaluate(o.request, 403), at = r.t;
    for (const copy of [1, 2]) r.test(n, "I4", { ...o, key: "00000000-0000-4000-8000-000000000000", copy, r: x, at });
  } })],
  ["I4's two requests with different bodies", [[6, /I4 rep 1: its two requests differ in key or body/], [6, /I4 rep 1: its key .* is not the computed/]], steps({ I4: (r, n, o) => {
    const x = r.evaluate(o.request, 403), at = r.t;
    r.test(n, "I4", { ...o, copy: 1, r: x, at });
    r.test(n, "I4", { ...o, copy: 2, request: { ...o.request, amount_drops: "1001" }, r: x, at });
  } })],
  ["I4's requests one after the other", [[6, /I4 rep 1: its two requests were not open at the same time/]], steps({ I4: (r, n, o) => {
    const x = r.evaluate(o.request, 403);
    for (const copy of [1, 2]) r.test(n, "I4", { ...o, copy, r: x });
  } })],
  ["I4 three times", [[6, /I4 rep 1: 3 requests, the table asks for 2/]], steps({ I4: (r, n, o) => {
    const x = r.evaluate(o.request, 403);
    for (const copy of [1, 2, 3]) r.test(n, "I4", { ...o, copy, r: x, at: r.t });
  } })],
  ["I5 sends another body than the request it repeats", [[6, /I5 rep 1: its body is not the one it repeats/]], { i5: (r, n, c13) => r.test(n, "I5", { source: "relay", line: c13.line, key: c13.key, request: { ...c13.request, amount_drops: "1001" }, r: stored(c13), replay: "true" }) }],
  ["I5 is evaluated again", [[6, /I5 rep 1: HTTP 423 with a signed reply that is not byte for byte/], [6, /I5 rep 1: 2 events/], [6, /reading 26: 2 events/], [6, /matches no signed reply or receipt/]], { i5: (r, n, c13) => r.test(n, "I5", { source: "relay", line: c13.line, key: c13.key, request: c13.request, r: r.evaluate(c13.request, 423) }) }],
  ["I3 without force_rule deny", [[6, /I3 rep 1: its request does not carry force_rule "deny"/], [6, /is not the computed key/]], steps({ I3: (r, n, o) => {
    const { force_rule: _gone, ...request } = o.request;
    r.test(n, "I3", { ...o, key: "X", request, r: { status: 400, text: JSON.stringify(BAD_KEY) } });
  } })],
  ["I3 under S and not arm A's subject", [[6, /I3 rep 1: its subject .*-agent" is not arm A's/], [6, /is not the computed key/]], steps({ I3: (r, n, o) => r.test(n, "I3", { ...o, request: { ...o.request, subject: r.subject }, r: { status: 400, text: JSON.stringify(BAD_KEY) } }) })],
  ["I3 with the nonce of a request of the run", [[6, /I3 rep 1: its nonce [0-9a-f]{32} is one of the run's requests'/], [6, /is not the computed key/]], steps({ I3: (r, n, o) => r.test(n, "I3", { ...o, request: { ...o.request, nonce: c1Of(r, n).request.nonce }, r: { status: 400, text: JSON.stringify(BAD_KEY) } }) })],
  ["a step whose body hash is not its request's", [[6, /I3 rep 1: body_sha256 x is not that of the logged request/]], steps({ I3: (r, n, o) => (r.test(n, "I3", { ...o, r: { status: 400, text: JSON.stringify(BAD_KEY) } }).body_sha256 = "x") })],
  ["a step with another time limit than one try has", [[6, /I3 rep 1: its time limit was 1500 ms, a step is a single try of 15500 ms/]], steps({ I3: (r, n, o) => (r.test(n, "I3", { ...o, r: { status: 400, text: JSON.stringify(BAD_KEY) } }).timeout_ms = 1500) })],
  ["a step whose outcome is not what it logged", [[6, /I3 rep 1: its outcome VERDICT is not what it logged \(UNSIGNED\)/]], steps({ I3: (r, n, o) => (r.test(n, "I3", { ...o, r: { status: 400, text: JSON.stringify(BAD_KEY) } }).outcome = "VERDICT") })],
  ["a step whose intent digest is not its request's", [[6, /I3 rep 1: intent_sha256 x is not that of the logged request/]], steps({ I3: (r, n, o) => (r.test(n, "I3", { ...o, r: { status: 400, text: JSON.stringify(BAD_KEY) } }).intent_sha256 = "x") })],
  ["a step the table does not have", [[6, /step "I9" is not in the table/]], { inBoot: (r, n) => r.test(n, "I9", { ...r.own(n), request: r.body() }) }],
  ["a repetition too many", [[6, /I1 rep 2: the table asks for 1 repetition/]], { inBoot: (r, n) => r.test(n, "I1", { rep: 2, source: "relay", line: 2, key: c1Of(r, n).key, request: c1Of(r, n).request, r: stored(c1Of(r, n)), replay: "true" }) }],
]) {
  test(`amendment 9.1, check 6: ${name}`, () => finds(make(hooks), wanted));
}

test("amendment 9.1: a step without a reply, or that never ran, is lost; its event is accounted for; an answer that is not the expected one shows nothing", () => {
  const run = make(steps({
    I1: (r, n, k) => r.test(n, "I1", { ...k, request: c1Of(r, n).request }),
    I2: (r, n, k, q) => r.test(n, "I2", { ...k, request: q, r: { status: 409, text: "{}" } }),
    I3: () => {},
    I4: (r, n, o) => {
      r.evaluate(o.request);
      [1, 2].forEach((copy) => r.test(n, "I4", { ...o, copy, at: r.t }));
    },
  }));
  const { errors, report } = judge(run);
  assert.deepEqual(errors, []);
  const t = report.idempotency_tests;
  assert.deepEqual(t.lost, ["boot-1: I1 rep 1: no reply (TimeoutError)", "boot-1: I3 rep 1: never ran", "boot-1: I4 rep 1: 2 of its two requests: no reply (TimeoutError)"]);
  assert.match(t.not_shown[0], /^boot-1: I2 rep 1: the 409 does not name both digests/);
  assert.deepEqual([t.not_shown.length, t.deviations], [1, []]);
  assert.deepEqual(Object.values(t.by_step).map((s) => [s.as_expected, s.failed, s.lost, s.not_shown]), [[0, 0, 1, 0], [0, 0, 0, 1], [0, 0, 1, 0], [0, 0, 1, 0], [1, 0, 0, 0]]);
  // A boot that did not run to its end misses no step.
  assert.ok(!judge(run).report.idempotency_tests.lost.some((x) => /boot-2/.test(x)));
  run.boot(1).harness.push({ kind: "aborted", error: "x" });
  assert.equal(judge(run).report.idempotency_tests.lost.length, 2);
});
test("amendment 9.1: a step the harness could not send is lost, with the reason it logged; an allow for a forced deny is not what the step expects", () => {
  const run = make({ ...steps({
    I3: (r, n) => r.boot(n).harness.push({ kind: "idempotency_test_not_sent", step: "I3", rep: 1, why: "no pacing slot" }),
    I4: (r, n, o) => {
      const x = r.evaluate(o.request, 200), at = r.t;
      for (const copy of [1, 2]) r.test(n, "I4", { ...o, copy, r: x, at });
    },
  }), i5: (r, n) => r.boot(n).harness.push({ kind: "idempotency_test_not_sent", step: "I5", rep: 1, why: "no answered request with a spent nonce to repeat" }) });
  const { errors, report } = judge(run);
  assert.deepEqual(errors, []);
  const t = report.idempotency_tests;
  assert.deepEqual(t.lost, ["boot-1: I3 rep 1: not sent (no pacing slot)", "boot-1: I5 rep 1: not sent (no answered request with a spent nonce to repeat)"]);
  assert.deepEqual(t.not_shown, ['boot-1: I4 rep 1: a signed allow for a request with force_rule "deny"']);
});
test("amendment 9.1, the age of a repeated key: a step sent more than the pinned 240 s after the request it repeats is not shown, whatever the service answered; at 240 s it is judged", () => {
  assert.equal(PINS3.idempotency_tests.max_key_age_ms, 240_000);
  // After 300 s the service evaluates a used key afresh: another verdict and
  // event for I1, and a verdict for the changed body of I2.
  const late = make(steps({
    I1: (r, n, k) => {
      r.t = c1Of(r, n).entry.sent_ms + 300_001;
      r.test(n, "I1", { ...k, request: c1Of(r, n).request, r: r.evaluate(c1Of(r, n).request), replay: "false" });
    },
    // Under the key as evaluated afresh, so once more past its life.
    I2: (r, n, k, q) => {
      r.t = c1Of(r, n).entry.sent_ms + 600_100;
      r.test(n, "I2", { ...k, request: q, r: r.evaluate(q), replay: "false" });
    },
  }));
  const j = judge(late);
  assert.deepEqual(j.errors, []);
  const t = j.report.idempotency_tests;
  assert.deepEqual([t.lost, t.not_shown.length], [[], 2]);
  for (const x of t.not_shown) assert.match(x, /^boot-1: I[12] rep 1: sent [36]0\d{4} ms after the request whose key it repeats, at most 240000 are pinned/);
  // Too late, and with the stored bytes or without a reply: not shown as well.
  for (const r of [(x) => stored(x), () => undefined]) {
    const run = make(steps({ I1: (s, n, k) => s.test(n, "I1", { ...k, request: c1Of(s, n).request, r: r(c1Of(s, n)), at: c1Of(s, n).entry.sent_ms + 240_001 }) }));
    const x = idempotencyTests({ ...stage3Input(run), reps: 1, maxKeyAgeMs: 240_000 });
    assert.deepEqual([x.errors, x.lost, x.not_shown.length], [[], [], 1]);
  }
  // Within the bound a second evaluation is one.
  finds(make(steps({ I1: (r, n, k) => {
    r.t = c1Of(r, n).entry.sent_ms + 240_000;
    r.test(n, "I1", { ...k, request: c1Of(r, n).request, r: r.evaluate(c1Of(r, n).request), at: c1Of(r, n).entry.sent_ms + 240_000 });
  }, I2: (r, n, k, q) => r.test(n, "I2", { ...k, request: q, r: { status: 409, text: JSON.stringify(CONFLICT(c1Of(r, n).request, q)) }, at: c1Of(r, n).entry.sent_ms + 239_999 }) })), [[6, /I1 rep 1: HTTP 200 with a signed reply that is not byte for byte/], [6, /I[12] rep 1: 2 events/], [6, /reading 26: 2 events/], [6, /matches no signed reply or receipt/]]);
  // One the harness did not send for that reason is not shown either.
  const not = judge(make(steps({ I2: (r, n) => r.boot(n).harness.push({ kind: "idempotency_test_not_sent", step: "I2", rep: 1, too_old: true, why: "the key is 250000 ms old, at most 240000 are pinned" }) })));
  assert.deepEqual([not.errors, not.report.idempotency_tests.lost, not.report.idempotency_tests.not_shown], [[], [], ["boot-1: I2 rep 1: not sent (the key is 250000 ms old, at most 240000 are pinned)"]]);
});
test("amendment 9.1, I5: beside the stored allow, the boot has to hold a signed 423 for a request of S under a new key while S was revoked", () => {
  const run = make();
  const M = run.made[1];
  const t = () => idempotencyTests({ ...stage3Input(run), reps: 1 });
  assert.deepEqual([t().errors, t().not_shown], [[], []]);
  const was = M.denied.entry.received_ms;
  M.denied.entry.received_ms = 1e9; // open until after the restore
  assert.match(t().not_shown.join("\n"), /^boot-1: I5 rep 1: no request of S under a new key got the signed 423 AGENT_REVOKED_SLOQ_CASCADE while S was revoked$/);
  M.denied.entry.received_ms = was;
  M.revoke.entry.t_ms_reply = M.denied.entry.sent_ms + 1; // the revoke confirmed only later
  assert.match(t().not_shown.join("\n"), /no request of S under a new key/);
});
test("amendment 9.1, I4: one verdict and an unsigned 425 is as RelicTek states it; a 500 beside it is a lost request", () => {
  const with2 = (status) => judge(make(steps({ I4: (r, n, o) => {
    r.test(n, "I4", { ...o, copy: 1, r: r.evaluate(o.request, 403), at: r.t });
    r.test(n, "I4", { ...o, copy: 2, r: { status, text: "{}" }, at: r.t });
  } })));
  assert.deepEqual([with2(425).errors, with2(425).report.idempotency_tests.by_step.I4.as_expected], [[], 1]);
  assert.deepEqual([with2(500).errors, with2(500).report.idempotency_tests.by_step.I4.lost], [[], 1]);
});
test("amendment 9.1, I5: with replay_after_revoke off the step is not asked for, and a signed 423 with its own event is accepted", () => {
  const off = { pins: { idempotency_tests: { reps: 1, replay_after_revoke: false } } };
  finds(make({ i5: (r, n, c13) => r.test(n, "I5", { source: "relay", line: c13.line, key: c13.key, request: c13.request, r: r.evaluate(c13.request, 423) }) }), [], off);
  assert.deepEqual(judge(make({ i5: () => {} }), off).report.idempotency_tests.lost, []);
  // A 423 that names the stored verdict's event has none of its own.
  const same = make({ i5: (r, n, c13) => {
    const seq = JSON.parse(c13.entry.reply.proof.signed_canonical_jcs).a2a_pass_seq;
    r.test(n, "I5", { source: "relay", line: c13.line, key: c13.key, request: c13.request, r: r.evaluate(c13.request, 423, (c) => (c.a2a_pass_seq = seq)) });
  } });
  assert.match(judge(same, off).errors.join("\n"), /I5 rep 1: a signed 423 that names the event of the stored verdict/);
});
test("amendment 9.1: a table of the caller's takes the place of the built-in one, in the same shape", () => {
  const x = stage3Input(honest);
  const t = idempotencyTests({ ...x, reps: 1, steps: { ...IDEMPOTENCY_STEPS, I4: { per: "rep", requests: 3 } } });
  assert.equal(t.by_step.I4.lost, 2);
  const none = idempotencyTests({ ...x, boots: x.boots.map((b) => ({ ...b, harness: [] })), reps: 0 });
  assert.deepEqual([none.errors, none.lost, none.requests], [[], [], 0]);
});

// ---- the numbers of amendment 7.1 ------------------------------------------------

test("the comparison number counts requests, not attempts, and none of the idempotency steps", () => {
  const { report } = judge(honest);
  const c = report.comparison;
  assert.deepEqual(c.number, { m: 10, n: 28, relay: { m: 8, n: 24 }, arm_a: { m: 2, n: 4 } });
  assert.deepEqual(c.boots[0].relay, {
    sent: 12, missing: 4, answered_on_attempt_1: 6, recovered: { 2: { replay_true: 1, replay_false: 0, no_replay_header: 0 }, 4: { replay_true: 0, replay_false: 1, no_replay_header: 0 } },
    missing_by_reason: { RELAY_TRANSPORT_TIMEOUT: 1, RELAY_UNSIGNED_REPLY: 1, RELAY_SIGNED_NO_DECISION: 1, RELAY_LADDER_CUT: 1 }, signed_allows: 7, signed_refusals: 1, replay_true_on_attempt_1: 0,
  });
  const bare = stage3Input(honest).boots.map((b) => ({ ...b, harness: b.harness.filter((e) => e.kind !== "idempotency_test") }));
  assert.deepEqual(comparison({ boots: bare }), c);
  assert.match(stage3Lines(report).join("\n"), /ended without a verdict: 10 of 28 \(35\.71 %\); relay 8 of 24 \(33\.33 %\), arm A 2 of 4/);
});
test("a stopped run gives no comparison number; a request of arm A that was not sent is in neither number", () => {
  const { boots } = stage3Input(honest);
  const c = comparison({ boots, stopped: true });
  assert.equal(c.number, null);
  assert.equal(c.run.together.sent, 28);
  const more = boots.map((b) => ({ ...b, armA: [...b.armA, { kind: "verdict", attempt: "A1", rep: 3, request: {}, status: 0, error: "not sent: the run's request budget is used up" }] }));
  assert.equal(comparison({ boots: more }).number.n, 28);
});
test("reading 32: a missing verdict whose nonce has a signed record is listed; S1's nonce signed on another line's verdict is not", () => {
  const { boots } = stage3Input(honest);
  const M = honest.made[1];
  const records = [{ seq: 5, local_decision: "signed", nonce: M.lost.request.nonce, verdict_sha256: "" }, { seq: 6, local_decision: "refused", nonce: M.cut.request.nonce }];
  assert.match(comparison({ boots: [{ ...boots[0], records }, boots[1]] }).signed_without_verdict.join("\n"), /^boot-1\/relay\.jsonl entry \d+ \(relay line 5\): record 5$/);
  const run = make({ inBoot: (r, n) => r.ask(n, { nonce: r.made[n].s1[0].request.nonce, hash: r.made[n].s1[0].request.payment_hash, path: ["TIMEOUT", "TIMEOUT", "TIMEOUT", "TIMEOUT"] }) });
  const s1 = run.made[1].s1[0];
  const one = { ...stage3Input(run).boots[0], records: [{ seq: 7, local_decision: "signed", nonce: s1.request.nonce, verdict_sha256: sha(s1.entry.reply.proof.signed_canonical_jcs) }] };
  assert.deepEqual(comparison({ boots: [one] }).signed_without_verdict, []);
});

// ---- the changed parts of stage2.mjs, and the rest ---------------------------------

test("the silence rule decides the same with and without the attempt lines", () => {
  let sent = 0;
  const relay = [];
  for (let i = 0; i < 20; i++, sent += 15_400) {
    for (let k = 0; k < 4; k++) relay.push({ kind: "signer_attempt", n: k + 1, sent_ms: sent + 4000 * k, received_ms: sent + 4000 * k + 1500 });
    relay.push({ kind: "signer", request: { nonce: String(i) }, status: 0, reply: null, sent_ms: sent, received_ms: sent + 15_350 }, { kind: "missing_verdict", nonce: String(i) });
  }
  const d = silenceOfRelay(relay);
  assert.equal(d.decided.request.nonce, "12");
  assert.deepEqual(silenceOfRelay(relay.filter((e) => e.kind === "signer")), d);
});
test("abortReasonOf names the two new stop reasons in stage 3; stage 2's text is unchanged", () => {
  const H = [{ kind: "signer_start_attempt" }, { kind: "signer_start_attempt" }, { kind: "signer_start_attempt" }, { kind: "signer_not_ready" }, { kind: "aborted" }];
  assert.match(abortReasonOf(H, "3"), /^\[signer_not_ready \(the run was stopped, reading 25\): the signer was not ready after 3 start attempt/);
  assert.match(abortReasonOf([{ kind: "idempotency_violation", status: 409, nonce: "ab" }, { kind: "aborted" }], 3), /^\[idempotency_violation \(the run was stopped, reading 29\), HTTP 409, nonce ab\]$/);
  assert.match(abortReasonOf([{ kind: "export_too_large", which: "lookup", content_length: 4600000 }, { kind: "aborted" }], 3), /^\[export_too_large \(the run was stopped\): the lookup export was refused with HTTP 413/);
  assert.match(abortReasonOf(H), /operator_stop, request_budget is logged before the aborted line/);
  assert.match(abortReasonOf([{ kind: "genesis_differs", which: "start", genesis_sha256: "aa", pinned: "bb" }, { kind: "aborted" }], 3), /^\[genesis_differs \(the run was stopped\): the start export begins with genesis aa, pinned is bb\]/);
  assert.match(abortReasonOf([], 3), /request_budget, signer_not_ready, idempotency_violation, export_too_large, genesis_differs is logged/);
});
test("arm A's losses name the attempts in stage 3", () => {
  const [[key, line]] = armALosses("boot-1", honest.boot(1).armA, 3);
  assert.equal(key, "A1|2|0");
  assert.match(line, /its verdict request got no reply after 4 attempts \(TIMEOUT, TIMEOUT, TIMEOUT, TIMEOUT\): no verdict, lost/);
  assert.match(armALosses("boot-1", honest.boot(1).armA)[0][1], /got no reply \(TIMEOUT\): no verdict, lost/);
});
test("a stage-3 record needs Node 26.15.1 or a later 26.x", () => {
  for (const v of ["26.15.1", "v26.15.2", "26.16.0", "26.100.0"]) assert.deepEqual(nodeVersionErrors(v), [], v);
  for (const v of ["26.15.0", "26.9.9", "25.99.0", "27.0.0", "26.15.1-nightly", undefined, null, 26]) assert.equal(nodeVersionErrors(v).length, 1, String(v));
});
test("a record that is no mock names the pinned ladder and pins file, and overrides no block", () => {
  const m = { retry: structuredClone(PINS3.retry), pins_stage3_sha256: "ab", arm_a_ladder: true };
  assert.deepEqual(runBlockErrors(m, PINS3, "ab"), []);
  assert.match(runBlockErrors({ ...m, retry: { ...m.retry, deadline_ms: 9 } }, PINS3, "ab")[0], /manifest\.retry .*"deadline_ms":9.* is not the pinned/);
  for (const [k, v] of [["health", { start_attempts: 9 }], ["arm_a_ladder", false], ["idempotency_tests", { reps: 0 }], ["stop_on_contract_violation", false]]) assert.equal(runBlockErrors({ ...m, [k]: v }, PINS3, "ab").length, 1, k);
  assert.match(runBlockErrors({ pins_stage3_sha256: "ab" }, PINS3, "ab")[0], /does not name the retry ladder/);
  assert.match(runBlockErrors({ retry: m.retry }, PINS3, "ab")[0], /made with pins_stage3\.json \(not named\), it is judged by ab/);
});
test("the online check names the stage's own pins file when there is no chain URL", async () => {
  const text = async (stage) => (await onlineSignerChain(new Map(), { chainUrl: null, stage })).cannotRun[0];
  assert.match(await text("3"), /pins_stage3\.json chain_url/);
  assert.match(await text(undefined), /pins_stage2\.json chain_url/);
});
test("lines that are malformed in any way never throw", () => {
  const junk = [null, 5, "x", [], {}, { a: null }];
  const kinds = ["in", "signer", "signer_attempt", "missing_verdict", "verdict", "idempotency_test", "signer_ready", "signer_health", "idempotency_violation", "revoke", "run"];
  const rows = kinds.flatMap((kind) => junk.flatMap((j) => [{ kind }, { kind, line: j, request: j, reply: j, reply_text: j, attempt_outcomes: j, body: j, step: j, sent_ms: j, idempotency_key: j }]));
  const boots = [{ n: 1, dir: "boot-1", relay: rows, harness: rows, armA: rows, records: [null] }];
  const x = { boots, runId: null, subject: "s", finalEvents: [{}, { summary: 4 }] };
  assert.ok(keyErrors({ ...x, retry: PINS3.retry }).length);
  assert.ok(readinessErrors({ ...x, health: PINS3.health, serviceVersion: "v" }).length);
  assert.ok(accountErrors({ ...x, armAReps: 1 }).length && exportLineErrors({ boots, files: new Map() }).length);
  assert.ok(missingErrors(x).length);
  keyVerdictErrors(x), byteErrors(x), violationErrors(x), crossingErrors(x), comparison(x);
  assert.ok(idempotencyTests({ ...x, reps: 1 }).errors.length);
});

// ---- the verifier review's rules on the synthetic record ------------------------------

test("reading 24: a manifest that does not say how many A1 repetitions a boot has, a boot whose arm A never ended, and a repetition without its line", () => {
  finds(make(), [[0, /stage 3: the manifest does not say how many A1 repetitions a boot has/]], { input: { armAReps: undefined } });
  finds(make(), [[0, /reading 24: arm_a\/boot-1\/messages\.jsonl: A1 repetition 3 has 0 verdict lines, not one/]], { input: { armAReps: 3 } });
  const run = make();
  drop(run.boot(1).harness, run.boot(1).harness.find((e) => e.kind === "arm_a"));
  finds(run, [[0, /reading 24: boot-1: no arm_a line/]]);
  finds(run, [], { input: { stopped: true } });
});
test("reading 24: what became of a VERDICT line: a request not sent, one dropped, a malformed one, and the answers that go with them", () => {
  const line = (nonce, rule = "-") => `VERDICT s h ${nonce} 1000 d ${rule}`;
  const of = (...rows) => accountErrors({ boots: [{ n: 1, dir: "boot-1", harness: [], armA: null, relay: rows }] });
  const ask = { kind: "in", conn: 1, line: line("n1") }, says = (l) => ({ kind: "out", conn: 1, line: l });
  const notSent = { kind: "signer_not_sent", line: 1, request: { nonce: "n1" }, reason: "stopped" };
  assert.deepEqual(of(ask, notSent, says("ERR NOT_SENT 0")), []);
  assert.deepEqual(of(ask, { ...notSent, kind: "signer_dropped" }, says("ERR UNREACHABLE 0")), []);
  assert.match(of(ask, { ...notSent, request: { nonce: "n2" } }, says("ERR NOT_SENT 0"))[0], /its nonce is not that of VERDICT line 1/);
  assert.match(of(ask, notSent, says("ERR TIMEOUT 0"))[0], /was answered "ERR TIMEOUT 0", its line at entry 2 gives "ERR NOT_SENT 0"/);
  assert.match(of(ask, notSent)[0], /the guest was answered nothing/);
  // Answers are taken by connection: another agent's answer in between is not this one's.
  assert.deepEqual(of(ask, { kind: "out", conn: 2, line: "OK" }, notSent, says("ERR NOT_SENT 0")), []);
  for (const bad of ["VERDICT x", line("n1", "maybe"), `${line("n1")} more`, "VERDICT  s h n1 1000 d"]) {
    assert.deepEqual(of({ ...ask, line: bad }, says("ERR MALFORMED")), [], bad);
    assert.equal(of({ ...ask, line: bad }, says("ERR TIMEOUT 0")).length, 1, bad);
  }
});
test("a ladder's end: enough time left for another attempt and no cut named is too early; no room after the wait, or a named cut, is not", () => {
  const R = PINS3.retry;
  const A = (received, o = {}) => [{ n: 1, sent_ms: 0, received_ms: received, outcome: "TIMEOUT", status: 0, ...o }];
  assert.match(endedEarly(A(1500), { received_ms: 1501 }, R), /ended after attempt 1 \(TIMEOUT\) with 13900 ms of its deadline left for attempt 2/);
  assert.equal(endedEarly(A(1500), { received_ms: 1501, ladder_cut: "stopped" }, R), null);
  assert.equal(endedEarly(A(14_950), { received_ms: 14_950 }, R), null, "450 ms left after the wait");
  // Retry-After leaves no room: the ladder ends at once.
  const later = { outcome: "UNSIGNED", status: 503, reply_text: "{}", retry_after: "15" };
  assert.equal(endedEarly(A(400, later), { received_ms: 401 }, R), null);
  assert.match(endedEarly(A(400, { ...later, retry_after: "3" }), { received_ms: 401 }, R), /UNSIGNED 503/);
  assert.match(endedEarly(A(400, { ...later, retry_after: "3" }), { received_ms: 3_500 }, R), /with 12100 ms/, "it waited, and still had time");
  assert.equal(endedEarly(A(400, { outcome: "UNSIGNED", status: 404, reply_text: "{}" }), { received_ms: 401 }, R), null);
});
test("reading 13: a run that was not stopped has a line for every export, a failed try's included", () => {
  const boots = (harness) => [{ n: 1, dir: "boot-1", harness }];
  const of = (harness, stopped = false) => exportLineErrors({ boots: boots(harness), files: new Map(), stopped });
  assert.deepEqual(of([]).map((e) => /no chain_export line for the (\w+) export/.exec(e)[1]), ["start", "end", "run_end"]);
  assert.deepEqual(of([], true), []);
  assert.deepEqual(of(["start", "end", "run_end"].map((which) => ({ kind: "chain_export", which, status: 0, error: "timeout" }))), []);
});
test("the steps named in the report's first line", () => {
  assert.equal(namedSteps(["boot-1: I1 rep 1: x", "boot-1: I1 rep 3: y: z", "boot-2: I5 rep 1: w"]), "boot-1 I1 rep 1, 3; boot-2 I5 rep 1");
});

// ---- a 425 under the pinned mode -----------------------------------------------------------

const BUSY = { unsigned: 425, json: { error: "IDEMPOTENCY_IN_FLIGHT" }, after: "1" };
// The pinned mode, and the one not in use.
const askAgain = PINS3.retry, asAttempt = { ...PINS3.retry, on_425: "attempt" };
const withBusy = (retry, path, o = {}) => honestRun3({ signer, retry, hooks: { inBoot: (r, n) => (r.made[n].x = r.ask(n, { path, ...o })) } });
test("reading 24: a 425 uses up no attempt under the pinned mode; the same lines fail under the other, and the other way round", () => {
  const four = ["TIMEOUT", BUSY, BUSY, BUSY], seven = ["TIMEOUT", BUSY, BUSY, BUSY, BUSY, BUSY, "VERDICT"];
  assert.equal(askAgain.on_425, "ask_again");
  finds(withBusy(asAttempt, four, { evaluated: 1 }), [], { pins: { retry: asAttempt } });
  finds(withBusy(askAgain, seven, { replay: "true" }), []);
  // Seven requests are three too many where a 425 is an attempt.
  finds(withBusy(askAgain, seven, { replay: "true" }), [[0, /7 attempts, at most 4 are pinned/], [0, /attempt [34] had a time limit of 3000 ms, the pinned ladder gives 5000 ms/]], { pins: { retry: asAttempt } });
  // Four are too few where it is none: the ladder had time to ask again.
  finds(withBusy(asAttempt, four), [[0, /attempt [34] had a time limit of 5000 ms, the pinned ladder gives 3000 ms/], [0, /the ladder ended after attempt 4 \(UNSIGNED 425\) with \d+ ms of its deadline left/]]);
});
test("reading 24, ask again: the wait after a 425 is Retry-After within its bounds, asks have a cap, other failures still use up the four attempts", () => {
  const o = {};
  const soon = withBusy(askAgain, ["TIMEOUT", BUSY, "VERDICT"], { replay: "true" });
  finds(soon, [], o);
  soon.made[1].x.attempts[1].received_ms += 300;
  finds(soon, [[0, /attempt 3 was sent 700 ms after attempt 2 ended, the pinned wait is 1000 ms/]], o);
  // A Retry-After of 60 s is waited for 2 s.
  finds(withBusy(askAgain, ["TIMEOUT", { ...BUSY, after: "60" }, "VERDICT"], { replay: "true" }), [], o);
  finds(withBusy(askAgain, ["TIMEOUT", { unsigned: 503 }, BUSY, { unsigned: 503 }, { unsigned: 503 }]), [], o);
  const capped = { ...askAgain, ask_again: { ...askAgain.ask_again, max_asks: 5 } };
  finds(withBusy(capped, ["TIMEOUT", BUSY, BUSY, BUSY, BUSY]), [], { pins: { retry: capped } });
  finds(withBusy(capped, ["TIMEOUT", BUSY, BUSY, BUSY, BUSY, "VERDICT"], { replay: "true" }), [[0, /6 attempts, at most 5 are pinned/]], { pins: { retry: capped } });
  finds(withBusy(askAgain, ["TIMEOUT", { unsigned: 503 }, { unsigned: 503 }, BUSY, { unsigned: 503 }, "VERDICT"]), [[0, /6 attempts, 5 of them no 425, at most 4 are pinned/], [0, /attempt 6 ended 40 ms after it was sent, its limit was NaN ms/]], o);
});

test("replies with another X-Service-Version header are counted by its value, with the first place; none is a failure", () => {
  const run = make({ inBoot: (r, n) => (r.made[n].x = r.ask(n, { path: ["TIMEOUT", "VERDICT"] })) });
  assert.deepEqual(judge(run).report.version_headers, []);
  run.made[1].x.attempts[0].version_header = null;
  run.made[1].x.attempts[1].version_header = "2.4.1";
  finds(run, []);
  const { report } = judge(run);
  assert.deepEqual(report.version_headers.map((v) => [v.value, v.replies, /^boot-1\/relay\.jsonl entry \d+ \(signer_attempt\)$/.test(v.first)]), [["2.4.1", 1, true]]);
  assert.match(stage3Lines(report).join("\n"), /not the pinned version \(a note: the header is unsigned and decides nothing\): 1\n {2}- "2\.4\.1" on 1, first boot-1/);
});
test("an unsigned reply whose body names another service_version than the pinned one is listed and decides nothing; the logged fields have to be the body's", () => {
  const body = (service_version) => ({ error: "IDEMPOTENCY_IN_FLIGHT", ...(service_version ? { service_version } : {}) });
  const run = make({ inBoot: (r, n) => {
    r.made[n].x = r.ask(n, { path: [{ unsigned: 425, json: body("2.4.1") }, { unsigned: 503, json: body(VERSION3) }, { unsigned: 502, json: body(null) }, "VERDICT"] });
    r.test(n, "I3", { ...r.own(n), rep: 2, r: { status: 400, text: JSON.stringify({ ...BAD_KEY, service_version: "2.3.9" }) } });
  } });
  const { report } = judge(run);
  assert.equal(report.unsigned_versions.length, 2);
  assert.match(report.unsigned_versions[0], /^boot-1\/relay\.jsonl entry \d+: HTTP 425 IDEMPOTENCY_IN_FLIGHT names service_version "2\.4\.1"$/);
  assert.match(report.unsigned_versions[1], /^boot-1\/harness\.jsonl entry \d+: HTTP 400 INVALID_IDEMPOTENCY_KEY names service_version "2\.3\.9"$/);
  assert.match(stage3Lines(report).join("\n"), /unsigned replies whose body names another service_version than the pinned one \(reported, decides nothing\): 2/);
  const two = make({ inBoot: (r, n) => (r.made[n].x = r.ask(n, { path: [{ unsigned: 425, json: body("2.4.1") }, "VERDICT"] })) });
  Object.assign(two.made[1].x.attempts[0], { body_error: "IDEMPOTENCY_IN_FLIGHT", body_service_version: "2.4.1" });
  finds(two, []);
  two.made[1].x.attempts[0].body_service_version = VERSION3;
  finds(two, [[6, /reading 28: .*body_service_version "2\.4\.0-stage3-idempotent" is not what the reply text holds \("2\.4\.1"\)/]]);
});
