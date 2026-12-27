// The cases of the second verifier review (27 December 2026, B1 and B3 to B5) on
// the synthetic record of testlib/stage3_fixtures.mjs, judged by checks 0, 6, 7
// and 8 of stages 2 and 3. Each is one the verifier at 3838b485 let through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { STAGE3_CUT_NAMES } from "../testlib/stage3_fixtures.mjs";
import { TOLERANCE_MS, faultMarkErrors } from "../stage3.mjs";
import { testSigner } from "../testlib/stage2_fixtures.mjs";
import { CONFLICT, PINS3, VERSION3, honestRun3, idempotencySteps, judge, stored } from "../testlib/stage3_fixtures.mjs";

const signer = testSigner();
const make = (hooks = {}) => honestRun3({ signer, hooks });
const BUSY = { unsigned: 425, json: { error: "IDEMPOTENCY_IN_FLIGHT", service_version: VERSION3 }, after: "1" };
// One request of boot 1 more, with the path given; `edit` gets it.
function asked(path, edit = () => {}, o = { replay: "true" }) {
  const run = make({ inBoot: (r, n) => {
    r.made[n].x = r.ask(n, { path, ...o });
    r.t += 80_000; // room for a time that is moved
  } });
  edit(run.made[1].x, run);
  return run;
}
// Exactly the failures named, each met: [check, pattern] pairs.
function finds(run, wanted, o) {
  const j = judge(run, o), text = j.errors.join("\n") || "(no error)";
  for (const [n, re] of wanted) assert.ok(j.errors.some((e) => e.startsWith(`check ${n}: `) && re.test(e)), `wanted check ${n} ${re}; got:\n${text}`);
  for (const e of j.errors) assert.ok(wanted.some(([n, re]) => e.startsWith(`check ${n}: `) && re.test(e)), `not wanted: ${e}`);
  return j;
}
const R = PINS3.retry;

// ---- B1: the deadline ------------------------------------------------------------------------

test("B1: a ladder whose last requests were sent after the deadline, with negative time limits, fails", () => {
  // Ten requests, 2,040 ms apart after the first two: the last two leave after 15.5 s.
  const run = asked(["TIMEOUT", ...Array(8).fill({ ...BUSY, after: "2" }), "VERDICT"]);
  const x = run.made[1].x, first = x.attempts[0].sent_ms;
  assert.ok(x.attempts.at(-1).sent_ms - first > 15_500 && x.attempts.at(-1).timeout_ms < 0);
  finds(run, [[0, /attempt (9|10) was sent \d+ ms after the first, with less than 500 ms left of the deadline of 15500 ms/], [0, /attempt (9|10) had a time limit of -\d+ ms/], [0, /attempt (9|10) ended 40 ms after it was sent, its limit was -\d+ ms/]]);
});
test("B1: an attempt sent with less than the pinned 500 ms left fails; one sent with exactly that is accepted", () => {
  // Its wait is held by the pacer, which the gap allows.
  const at = (left) => asked(["TIMEOUT", "VERDICT"], (x) => {
    const [a, b] = x.attempts;
    b.sent_ms = a.sent_ms + R.deadline_ms - left;
    Object.assign(b, { received_ms: b.sent_ms + 40, timeout_ms: left, pacer_wait_ms: b.sent_ms - a.received_ms - 100 });
    x.entry.received_ms = b.received_ms;
  });
  finds(at(500), []);
  finds(at(100), [[0, /attempt 2 was sent 15400 ms after the first, with less than 500 ms left/]]);
});
test("B1: a verdict, and a timeout, that came after the attempt's limit; a few ms of a busy host are allowed", () => {
  const late = (path, by) => asked(path, (x) => {
    const a = x.attempts.at(-1);
    a.received_ms = a.sent_ms + a.timeout_ms + by;
    x.entry.received_ms = a.received_ms;
  });
  for (const path of [["TIMEOUT", "VERDICT"], ["TIMEOUT", "TIMEOUT", "TIMEOUT", "TIMEOUT"]]) {
    finds(late(path, TOLERANCE_MS.late), []);
    finds(late(path, 60_000), [[0, /attempt [24] ended \d+ ms after it was sent, its limit was \d+ ms/]]);
  }
  finds(asked(["VERDICT"], (x) => (x.attempts[0].received_ms = x.attempts[0].sent_ms - 1), {}), [[0, /attempt 1 ended -1 ms after it was sent/]]);
});
test("B1: a wait longer than the pinned one that the pacer does not explain fails", () => {
  const held = (by, pacer) => asked(["TIMEOUT", BUSY, "VERDICT"], (x) => {
    const c = x.attempts[2];
    for (const k of ["sent_ms", "received_ms"]) c[k] += by;
    if (pacer) c.pacer_wait_ms = by;
    x.entry.received_ms = c.received_ms;
  });
  finds(held(3_000, false), [[0, /attempt 3 was sent 4000 ms after attempt 2 ended, the pinned wait is 1000 ms/]]);
  finds(held(3_000, true), []);
});

// ---- B5: a ladder that stopped --------------------------------------------------------------------

test("B5: one attempt and then nothing, with the end of the ladder logged late: fails, for a timeout and for a 425; a named cut does not", () => {
  for (const path of [["TIMEOUT"], [BUSY]]) for (const end of [null, 15_100]) {
    const x = (cut) => asked(path, ({ entry, attempts }) => end && (entry.received_ms = attempts[0].sent_ms + end), { cut });
    finds(x(null), [[0, /the ladder ended after attempt 1 \((TIMEOUT|UNSIGNED 425)\) with \d+ ms of its deadline left for attempt 2, and names no cut by our side/]]);
    finds(x("woke_late"), []);
  }
});
test("the ladder's cuts are the ones the verifier knows", () => {
  for (const c of STAGE3_CUT_NAMES) finds(asked(["TIMEOUT"], () => {}, { cut: c }), []);
});

// ---- B4: the marks of a development fault --------------------------------------------------------------

test("B4: a short timeout with a mark on its attempt line alone fails, whatever the kind of the record; declared, it is accepted", () => {
  const short = (mark) => asked(["TIMEOUT", "VERDICT"], (x) => {
    const [a, b] = x.attempts;
    a.received_ms = a.sent_ms + 50;
    b.sent_ms = a.received_ms + 100;
    b.received_ms = b.sent_ms + 40;
    x.entry.received_ms = b.received_ms;
    if (mark) a.dev_fault = mark;
  });
  const timedOut = [0, /attempt 1 is logged as timed out after 50 ms, its limit was 1500 ms/];
  finds(short(null), [timedOut]);
  const mark = [0, /relay\.jsonl entry \d+: a signer_attempt line marked with the development fault "give_up_before_reply" \(nonce [0-9a-f]{32}\), which the manifest does not declare/];
  finds(short("give_up_before_reply"), [timedOut, mark]);
  const run = short("give_up_before_reply"), nonce = run.made[1].x.request.nonce;
  const f = { fault: "give_up_before_reply", boot: 1, attempt: "C1", rep: 1, nonce };
  finds(run, [], { input: { devFaults: [f] } });
  // Another kind, boot or nonce declares nothing for this line.
  for (const o of [{ fault: "cut_after_send" }, { boot: 2 }, { nonce: "0".repeat(32) }]) finds(run, [timedOut, mark], { input: { devFaults: [{ ...f, ...o }] } });
  finds(run, [[0, /counted run: boot-1\/relay\.jsonl entry \d+: a signer_attempt line marked/]], { input: { devFaults: [f], counted: true } });
});
test("B4: a mark on any line of any log has to be declared, and stands only where the fault is made", () => {
  const nonce = "ab".repeat(16), f = { fault: "give_up_before_reply", boot: 1, attempt: "C1", rep: 1, nonce };
  const of = (log, e, o = {}) => faultMarkErrors({ boots: [{ n: 1, dir: "boot-1", relay: [], harness: [], armA: null, [log]: [e] }], devFaults: [f], ...o });
  const kind = "give_up_before_reply";
  const good = [["relay", { kind: "signer", request: { nonce }, dev_fault: kind }], ["relay", { kind: "signer_attempt", n: 1, nonce, dev_fault: kind }], ["relay", { kind: "dev_fault_late_reply", nonce, fault: kind }], ["harness", { kind: "dev_fault", ...f }]];
  for (const [log, e] of good) {
    assert.deepEqual(of(log, e), []);
    assert.equal(of(log, e, { devFaults: [] }).length, 1, JSON.stringify(e));
    assert.equal(of(log, e, { counted: true }).length, 1);
  }
  for (const [log, e] of [["relay", { ...good[1][1], n: 2 }], ["armA", { ...good[1][1] }], ["armA", { kind: "verdict", request: { nonce }, dev_fault: kind }], ["harness", { kind: "idempotency_test", request: { nonce }, dev_fault: kind }], ["harness", { kind: "dev_fault", ...f, rep: 2 }], ["relay", { kind: "missing_verdict", nonce, dev_fault: kind }]]) assert.equal(of(log, e).length, 1, `${log} ${JSON.stringify(e)}`);
});
