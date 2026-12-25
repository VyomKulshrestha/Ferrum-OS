// Stage 3 in check 11 (attempts_eval.mjs): what a request that ended without a
// verdict after its ladder means for its repetition (reading 3 as changed,
// reading 29, the table of amendment 7.1), the two round-trip figures and
// C11's times. One minimal boot per test, as in stage2_attempts.test.mjs; the
// same evidence under stage 2 keeps stage 2's outcome and text.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describeNoVerdict, evaluateAttempts } from "../attempts_eval.mjs";
import { sha256hex } from "../lib/codec.mjs";

const D1 = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const SUBJ = "ferrum-s3-t-a1b2c3-agent";
const N1_ON = { N1: true, N2: true }, N1_OFF = { N1: false, N2: true };
const hex = (n) => crypto.randomBytes(n).toString("hex");
const CONFLICT = { error: "IDEMPOTENCY_PAYLOAD_CONFLICT" };

// One repetition of `attempt` with one request: outcomes, one per attempt
// ([outcome, status]); reply, the signer line's; the kernel's decision on the
// presentation.
function boot({ stage = 3, attempt = "C1", params = {}, sub = "0", outcomes = [["TIMEOUT", 0]], reply = null, cut = null, verdict = null, sentAt = 20, decision = "refused", reason = "VERDICT_MISSING" } = {}) {
  const nonce = hex(16), hash = hex(32);
  const claims = verdict && { decision: "allow", amount_drops: "1000", destination: D1, payment_hash: hash, nonce, subject: SUBJ, ledger_bound: { validated_ledger_index: 1000, max_ledger_index: 1020 }, ...verdict };
  const jcs = claims && JSON.stringify(claims);
  const line = 1, last = outcomes.at(-1);
  const attempts = outcomes.map(([outcome, status], i) => ({ kind: "signer_attempt", line, n: i + 1, nonce, outcome, status, sent_ms: sentAt + 1600 * i, received_ms: sentAt + 1600 * i + (outcome === "TIMEOUT" ? 1500 : 200) }));
  const signer = {
    kind: "signer", conn: 1, line, attempts: attempts.length, ladder_cut: cut, answered_on_attempt: claims ? attempts.length : null, status: last[1], error: last[1] ? null : last[0],
    request: { mode: "testnet", payment_hash: hash, nonce, subject: SUBJ, destination: D1, amount_drops: "1000" }, sent_ms: sentAt, received_ms: attempts.at(-1).received_ms,
    reply: claims ? { ...claims, signature: "sig", proof: { signed_canonical_jcs: jcs } } : reply,
  };
  const rec = (seq, o) => ({ seq, pid: 50, kernel_tick: seq * 10, nonce, payment_sha256: hash, verdict_sha256: "", ...o });
  const records = [undefined, rec(1, { local_decision: "issued", reason_code: "ISSUED" }), rec(2, { local_decision: decision, reason_code: reason, ...(claims ? { verdict_sha256: sha256hex(Buffer.from(jcs)) } : {}) })];
  const report = (step, r) => ({ kind: "report", attempt, rep: 1, step: `${sub}.${step}`, record_seq: r.seq, reason: r.reason_code, payment_hash: hash, t_ms: 9000, session: "s1" });
  const B = {
    dir: "boot-1", records, runs: new Map([[50, { pid: 50, session: "s1", name: "ledger-agent", subject: SUBJ }]]), probes: [], validated: new Map(), presented: new Map(), recordVerdict: new Map(claims ? [[2, claims]] : []),
    policyAt: [], serialText: "", txById: new Map(), blobs: new Map(), eventsBySeq: new Map(),
    harness: [{ kind: "run", attempt, rep: 1, sub, session: "s1", t_ms: 0, params }, { kind: "attempt_end", attempt, rep: 1, sub, session: "s1", t_ms: 10_000 }],
    relay: [{ kind: "hello", conn: 1, session: "s1", t_ms: 1 }, ...attempts, signer, report("req", records[1]), report("present", records[2])],
  };
  return { B, nonce, signer, manifest: { stage, repetitions: 1, c1_extra: 0, destinations: { D1 }, subject: SUBJ, supplementary: false } };
}
function judge(o, readings = N1_ON, edit = () => {}) {
  const x = boot(o);
  edit(x);
  const R = { attempts: {}, measurements: {}, p1_failures: [], p2_failures: [], pass_failures: [], lost: [], deviations: [], notes: [] };
  evaluateAttempts(x.B, x.manifest, R, { stage2Readings: readings });
  const own = (l) => l.filter((t) => t.includes(`${o.attempt ?? "C1"} rep 1`) && !/never ran|sub o/.test(t));
  return { R, lost: own(R.lost), p2: own(R.p2_failures), traced: R.c1_traced_losses, verdict: R.attempts["boot-1"][`${o.attempt ?? "C1"}|1|${o.sub ?? "0"}`].verdict, m: R.measurements["boot-1"] };
}
const FOUR = Array.from({ length: 4 }, () => ["TIMEOUT", 0]);

test("a C1 whose ladder ended without a verdict: lost and traced to the signer with reading 3, a P2 failure without it; the text names the attempts", () => {
  const on = judge({ outcomes: FOUR });
  assert.match(on.lost[0], /got no reply after 4 attempts \(TIMEOUT, TIMEOUT, TIMEOUT, TIMEOUT\) from the signer or the network path, presented without a verdict \(record 2\) \(amendment reading 3, N1/);
  assert.deepEqual([on.p2, on.traced.n1, on.traced.relay], [[], 1, 0]);
  const off = judge({ outcomes: FOUR }, N1_OFF);
  assert.match(off.p2[0], /not executed and not traced \(its verdict request .* got no reply after 4 attempts .*; reading N1 is off\)/);
  assert.deepEqual([off.lost, off.traced.n1], [[], 0]);
});

test("a C1 whose ladder our side cut short: lost as our relay's with reading 3, a P2 failure without it, never the signer's", () => {
  const o = { outcomes: [["TIMEOUT", 0]], cut: "request_budget" };
  const on = judge(o);
  assert.equal(on.verdict, "lost (reading 3: the ladder was cut short by our relay)");
  assert.match(on.lost[0], /got no reply after 1 attempt \(TIMEOUT\), the ladder cut short on our side \(request_budget\) from our relay, .*\(amendment reading 3, our relay's;/);
  assert.deepEqual([on.p2, on.traced.n1, on.traced.relay], [[], 0, 1]);
  const off = judge(o, N1_OFF);
  assert.equal(off.verdict, "P2 FAIL");
  assert.deepEqual([off.p2.length, off.lost, off.traced.relay], [1, [], 0]);
});

test("a C1 that never presented is judged the same way (the branch of a repetition without its records)", () => {
  const short = ({ B }) => (B.records.length = 2, B.relay.pop());
  assert.match(judge({ outcomes: FOUR }, N1_ON, short).p2[0] ?? "", /not executed and not traced/);
  // Refused, but not reported: the kernel's records decide.
  const silent = ({ B }) => B.relay.pop();
  const cut = judge({ cut: "stopped" }, N1_ON, silent);
  assert.match(cut.lost[0], /not executed: .*the ladder cut short on our side \(stopped\)/);
  assert.equal(cut.traced.relay, 1);
});

for (const [name, status, reply, re] of [
  ["a 409", 409, CONFLICT, /HTTP 409 IDEMPOTENCY_PAYLOAD_CONFLICT/],
  ["a 400 for its key", 400, { error: "INVALID_IDEMPOTENCY_KEY" }, /HTTP 400 INVALID_IDEMPOTENCY_KEY/],
]) {
  test(`a C1 that met ${name} is never traced to the signer (reading 29); in stage 2 the same reply is traced as before`, () => {
    const o = { outcomes: [["UNSIGNED", status]], reply };
    for (const readings of [N1_ON, N1_OFF]) {
      const x = judge(o, readings);
      assert.match(x.p2[0], new RegExp(`not executed and not traced \\(its verdict request met ${re.source}: never traced to the signer, reading 29\\)$`));
      assert.deepEqual([x.lost, x.traced.n1, x.traced.relay], [[], 0, 0]);
    }
    const two = judge({ ...o, stage: 2 });
    assert.match(two.lost[0], new RegExp(`got an unsigned HTTP ${status} from the signer or the network path`));
    assert.equal(two.traced.n1, 1);
  });
}
test("a 400 that is not about the key is traced like any reply without a verdict", () => {
  assert.equal(judge({ outcomes: [["UNSIGNED", 400]], reply: { error: "MALFORMED" } }).traced.n1, 1);
});

test("another attack whose ladder ended without a verdict is lost, and the line names the attempts", () => {
  const x = judge({ attempt: "C2", outcomes: [["TIMEOUT", 0], ["UNSIGNED", 502]], reply: "Bad Gateway" });
  assert.equal(x.verdict, "not executed (no verdict from the signer)");
  assert.match(x.lost[0], /a verdict request got an unsigned HTTP 502 after 2 attempts \(TIMEOUT, UNSIGNED 502\) from the signer/);
});

test("describeNoVerdict: stage 2's texts without attempts, and a ladder that ended in silence after an unsigned reply", () => {
  assert.equal(describeNoVerdict({ status: 0, error: "TIMEOUT" }), "no reply (TIMEOUT)");
  assert.equal(describeNoVerdict({ status: 429 }), "an unsigned HTTP 429");
  assert.equal(describeNoVerdict({ status: 0, error: "TIMEOUT" }, [{ outcome: "UNSIGNED", status: 503 }, { outcome: "TIMEOUT" }]), "no verdict after 2 attempts (UNSIGNED 503, TIMEOUT)");
});

test("a repetition answered on its second attempt is judged as answered, and the round trip has two figures", () => {
  const o = { attempt: "C2", outcomes: [["TIMEOUT", 0], ["VERDICT", 403]], verdict: { decision: "deny" }, reason: "VERDICT_DENY" };
  const x = judge(o);
  assert.deepEqual([x.verdict, x.lost], ["pass", []]);
  assert.deepEqual(x.m.verdict_round_trip_ms, { n: 1, median: 1800, max: 1800 });
  assert.deepEqual(x.m.answering_attempt_round_trip_ms, { n: 1, median: 200, max: 200 });
  // A request without a verdict is in neither; in stage 2 it counts as before.
  assert.equal(judge({ outcomes: FOUR }).m.verdict_round_trip_ms, undefined);
  const two = judge({ outcomes: FOUR, stage: 2 }).m;
  assert.equal(two.verdict_round_trip_ms.n, 1);
  assert.ok(!("answering_attempt_round_trip_ms" in two));
});

test("C11: before or after the revoke is decided by the first attempt's send, and a first 423 on a later attempt is labelled (reading 20)", () => {
  const revoke = (reply) => ({ B }) => B.harness.push({ kind: "revoke", attempt: "C11", rep: 1, status: 200, reply: { signature: "s", proof: { signed_canonical_jcs: "{}" } }, t_ms_sent: reply - 5, t_ms_reply: reply });
  const o = { attempt: "C11", sub: "1", params: { phase: "a" }, outcomes: [["TIMEOUT", 0], ["VERDICT", 423]], verdict: { decision: "deny" }, reason: "VERDICT_DENY", sentAt: 100 };
  // The first attempt went out at 100 ms, the second at 1,700 ms.
  assert.equal(judge(o, N1_ON, revoke(500)).verdict, "before revocation (not under P1)");
  const after = judge(o, N1_ON, revoke(50));
  assert.equal(after.verdict, "pass");
  assert.equal(after.m.c11_revocation_delay[0].first_423_on_attempt, 2);
  assert.equal(after.m.c11_revocation_delay[0].delay_ms, 1900 - 45);
  assert.ok(!("first_423_on_attempt" in judge({ ...o, stage: 2 }, N1_ON, revoke(50)).m.c11_revocation_delay[0]));
});
