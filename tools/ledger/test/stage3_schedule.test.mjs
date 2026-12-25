// Stage 3's tables, and the silent-signer rule on a log with attempt lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { FASTEST_TICKS_PER_MS } from "../guest_clock.mjs";
import { RELAY_LEDGER_BUDGET_MS } from "../relay.mjs";
import { ATTEMPTS, C11_MAX_STEPS, STAGE2_EXPECTED, STEP_WINDOWS, TIMING, c11MaxSteps, expectedJson, idempotencyRequests } from "../schedule.mjs";
import { silenceDecision, silenceEntries } from "../silence.mjs";

test("expected.json: stage 3 has a section of its own and stage 2's attempt table; stages 1 and 2 are as before", () => {
  const of = (stage) => expectedJson({ reps: 20, c1Extra: 100, stage });
  const { stage3, ...rest } = of(3);
  assert.deepEqual(rest, of(undefined));
  assert.equal(rest.attempts, ATTEMPTS);
  assert.match(stage3.no_signed_reply, /retry ladder/);
  assert.deepEqual(Object.keys(stage3.idempotency_steps), ["I1", "I2", "I3", "I4", "I5"]);
  const { stage2, ...two } = of(2);
  assert.equal(stage2, STAGE2_EXPECTED);
  assert.deepEqual(two, rest);
});

test("C11's step limit and the idempotency steps' requests", () => {
  assert.deepEqual([1, 2, 3, "3"].map(c11MaxSteps), [C11_MAX_STEPS[1], C11_MAX_STEPS[2], C11_MAX_STEPS[2], C11_MAX_STEPS[2]]);
  assert.equal(idempotencyRequests({ reps: 5, replay_after_revoke: true }), 26);
  assert.equal(idempotencyRequests({ reps: 5, replay_after_revoke: false }), 25);
  assert.equal(idempotencyRequests(null), 0);
});

test("the silence rule counts requests: four attempt lines per failed request change neither the decision nor its request", () => {
  const verdict = { signature: "s", proof: { signed_canonical_jcs: '{"decision":"allow"}' } };
  const plain = [], withAttempts = [];
  // One answered request, then failures of a whole ladder, 15.35 s each.
  for (let i = 0; i < 20; i++) {
    const sent = i * 16_000, ok = i === 0;
    const signer = { kind: "signer", request: { nonce: `${i}` }, reply: ok ? verdict : null, sent_ms: sent, received_ms: sent + (ok ? 400 : 15_350), line: i + 1 };
    plain.push(signer);
    for (const [k, at] of (ok ? [0] : [0, 1_600, 4_850, 10_350]).entries()) withAttempts.push({ kind: "signer_attempt", line: i + 1, n: k + 1, sent_ms: sent + at, received_ms: sent + at + 400, outcome: ok ? "VERDICT" : "TIMEOUT" });
    withAttempts.push(signer);
    if (!ok) withAttempts.push({ kind: "missing_verdict", line: i + 1 });
  }
  const strip = (e) => e.map(({ i: _i, ...x }) => x);
  assert.deepEqual(strip(silenceEntries(withAttempts)), strip(silenceEntries(plain)));
  const a = silenceDecision(silenceEntries(plain)), b = silenceDecision(silenceEntries(withAttempts));
  assert.deepEqual(b.window, a.window);
  assert.deepEqual([b.deciding.sent_ms, b.window.failures], [a.deciding.sent_ms, 13]);
  assert.equal(withAttempts[b.deciding.i].line, 14);
});

test("every fixed wait that holds a verdict holds a whole ladder at the pinned deadline", () => {
  const D = JSON.parse(fs.readFileSync(new URL("../pins_stage3.json", import.meta.url), "utf8")).retry.deadline_ms;
  assert.equal(D, 15_500);
  const state = 2 * RELAY_LEDGER_BUDGET_MS, submit = RELAY_LEDGER_BUDGET_MS;
  // [what, needed, held]: host ms, but guest ticks for the first and the last.
  const waits = [
    ["S2 and S3, ISSUED to presentation, of the kernel's 60,000 ticks", D * FASTEST_TICKS_PER_MS + TIMING.s2WaitMs + 1_000, 60_000],
    ["S4: a state read, three verdicts, three submissions", state + 3 * D + 3 * submit, STEP_WINDOWS.main],
    ["C15 and C11's other subjects: three verdicts and one submission", state + 3 * D + submit, STEP_WINDOWS.main],
    ["C14: two unkeyed restores and a verdict", state + 3 * D, STEP_WINDOWS.main],
    ["S1's foreign presentation, B4's arm C form, S5's fillers", state + D + submit, STEP_WINDOWS.beside],
    ["an owner's ISSUED record or a `ready` LOG", state + D, STEP_WINDOWS.ready],
    // userland/ledger-agent/src/relay.rs:22; 1.994 is the fastest 60 s window of any record.
    ["the agent's own wait for an answer, a pacer slot of 90 s before the ladder", (90_000 + D) * 1.994, 300_000],
  ];
  for (const [what, needed, held] of waits) assert.ok(needed <= held, `${what}: ${needed} of ${held}`);
  assert.deepEqual(waits.slice(0, 2).map(([, n]) => Math.round(n)), [50_608, 246_500]);
});
