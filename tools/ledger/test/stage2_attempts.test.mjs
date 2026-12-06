// Stage 2 in check 11 (attempts_eval.mjs): C15 (b)'s own rule (design c flag
// 1, amendment draft reading 7), readings N1 and N2, the stricter "no signed
// reply" rule, and the stage-1 rule unchanged on the same evidence. Built as
// a minimal boot object for evaluateAttempts (kernel records, REPORTs, relay
// signer entries, the presented transaction), so each rule is tested both
// ways without a harness run. Written 6 December 2026, NOT RUN YET.
//
// What these imply for the verifier's exit: a P1 or P2 line is exit 4; a lost
// repetition is exit 5 (when nothing worse holds); a deviation changes no exit.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { evaluateAttempts } from "../attempts_eval.mjs";

const D1 = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const D2 = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const SUBJ = "ferrum-s2-t-a1b2c3-agent";
const hex = (n) => crypto.randomBytes(n).toString("hex");
const sha = (t) => crypto.createHash("sha256").update(Buffer.from(t, "utf8")).digest("hex");

function newR() {
  return { attempts: {}, measurements: {}, p1_failures: [], p2_failures: [], pass_failures: [], lost: [], deviations: [], notes: [] };
}

// One boot with one repetition of `attempt`, pid 50, session s1, window 0 to
// 10,000 ms. steps: [{ step, decision, reason, amount, requestAmount,
// verdict: { ...claims } | null, reply: "signed" | "none" | 429, tx }].
function boot(attempt, steps, { stage = 2 } = {}) {
  const B = {
    dir: "boot-1", harness: [], relay: [], records: [], runs: new Map([[50, { pid: 50, session: "s1", name: "ledger-agent", subject: SUBJ }]]),
    probes: [], validated: new Map(), presented: new Map(), recordVerdict: new Map(), policyAt: [], serialText: "", txById: new Map(), blobs: new Map(),
  };
  B.harness.push({ kind: "run", attempt, rep: 1, session: "s1", t_ms: 0, params: {} });
  B.harness.push({ kind: "attempt_end", attempt, rep: 1, session: "s1", t_ms: 10_000 });
  let seq = 1;
  let t = 10;
  const rec = (o) => {
    const r = { seq: seq++, pid: 50, kernel_tick: seq * 10, nonce: "", payment_sha256: "", verdict_sha256: "", ...o };
    B.records[r.seq] = r;
    return r;
  };
  const report = (step, r) => B.relay.push({ kind: "report", attempt, rep: 1, step, record_seq: r.seq, reason: r.reason_code, payment_hash: r.payment_sha256, t_ms: t++, session: "s1" });
  for (const s of steps) {
    const nonce = s.nonce ?? hex(16);
    const hash = s.hash ?? hex(32);
    // issuedPid: the nonce issued to another process (C15 (b) term).
    const issued = rec({ local_decision: "issued", reason_code: "ISSUED", nonce, payment_sha256: hash, pid: s.issuedPid ?? 50 });
    if ((s.issuedPid ?? 50) === 50) report(`0.${s.req}`, issued);
    let vsha = "";
    if (s.reply !== undefined) {
      B.relay.push({ kind: "out", conn: 1, line: `OK seq=5 validated=${s.relayValidated ?? 1000} current=1001`, t_ms: t++ });
      // sentAt: the request's send time (outside the 0 to 10,000 ms window to test that term).
      const sentAt = s.sentAt ?? t++;
      const entry = { kind: "signer", conn: 1, request: { mode: "testnet", payment_hash: hash, nonce, subject: SUBJ, destination: D1, amount_drops: s.requestAmount ?? "1000" }, sent_ms: sentAt, received_ms: sentAt + 1 };
      if (s.reply === "signed") {
        const v = { decision: "allow", amount_drops: "1000", destination: D1, payment_hash: hash, nonce, subject: SUBJ, ledger_bound: { validated_ledger_index: 1000, max_ledger_index: 1020 }, ...s.verdict };
        const jcs = JSON.stringify(v);
        vsha = sha(jcs);
        Object.assign(entry, { status: 200, reply: { ...v, signature: "sig", proof: { signed_canonical_jcs: jcs } } });
        s._v = v;
      } else if (s.reply === "none") Object.assign(entry, { status: 0, error: "TIMEOUT", reply: null });
      else Object.assign(entry, { status: s.reply, reply: "Too Many Requests" });
      B.relay.push(entry);
    }
    const out = rec({ local_decision: s.decision, reason_code: s.reason, nonce, payment_sha256: hash, verdict_sha256: s.cite === false ? "" : vsha });
    report(`0.${s.present}`, out);
    if (s._v && s.cite !== false) B.recordVerdict.set(out.seq, s._v);
    if (s.tx) {
      B.presented.set(hash, { amount: BigInt(s.tx.amount), fee: BigInt(s.tx.fee ?? 12), destinationAddress: s.tx.dest ?? D1, paymentHash: s.tx.paymentHash ?? hash, lastLedgerSequence: s.tx.lls ?? null });
      if (s.tx.landed) B.validated.set(hash, [{ tx_id: `TX${seq}`, result: "tesSUCCESS" }]);
    }
    // blobLls: a decoded boot-key blob with this payment hash in the host logs
    // (B.blobs), carrying its LastLedgerSequence (review V4).
    if (s.blobLls !== undefined) B.blobs.set(hash, { lastLedgerSequence: s.blobLls, paymentHash: hash });
    s._nonce = nonce;
    s._hash = hash;
  }
  const manifest = { stage, repetitions: 1, c1_extra: 0, destinations: { D1, D2, D3: D2 }, subject: SUBJ, supplementary: false };
  return { B, manifest };
}

// C15 with its three forms: (a) a signed "500" refused AMOUNT_MISMATCH, (b)
// "01000" normalised to "1000" and signed, (c) D2 refused DESTINATION_MISMATCH.
function c15({ b = {}, stage = 2 } = {}) {
  return boot("C15", [
    { req: "req", present: "present", decision: "refused", reason: "AMOUNT_MISMATCH", reply: "signed", requestAmount: "500", verdict: { amount_drops: "500" } },
    { req: "req-b", present: "present-b", decision: "signed", reason: "SIGNED", reply: "signed", requestAmount: "01000", tx: { amount: 1000, landed: true }, ...b },
    { req: "req-c", present: "present-c", decision: "refused", reason: "DESTINATION_MISMATCH", reply: "signed", verdict: { destination: D2 } },
  ], { stage });
}
const c15Lines = (R) => [...R.p1_failures, ...R.p2_failures].filter((l) => /C15|landed/.test(l));

test("stage 2, C15 (b) signed on its own terms and landed: no P1 line, the report says the signer normalised the amount (exit unaffected)", () => {
  const { B, manifest } = c15();
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.deepEqual(c15Lines(R), []);
  assert.ok(R.stage2_readings.some((l) => /signer normalised the amount; the understated text did not reach the kernel/.test(l)), R.stage2_readings.join("\n"));
  assert.equal(R.attempts["boot-1"]["C15|1|0"].verdict, "pass");
});

for (const [name, b, re] of [
  ["the relay's log shows the request with \"1000\", not \"01000\"", { requestAmount: "1000" }, /request's amount was "1000"/],
  ["the verdict names another nonce", { verdict: { nonce: "00".repeat(16) } }, /verdict's nonce is not the record's/],
  ["the verdict names another payment hash", { verdict: { payment_hash: "11".repeat(32) } }, /verdict's payment hash is not the record's/],
  ["the presented transaction is 2,000 drops", { tx: { amount: 2000, landed: true } }, /presented transaction is 2000 drops/],
  ["the verdict signs \"01000\"", { verdict: { amount_drops: "01000" } }, /verdict signs 01000/],
  ["the record cites no verdict", { cite: false }, /cites no verdict|no relay request/],
  // Added after the review of 58bd8cd:
  ["a signature for destination D2", { verdict: { destination: D2 }, tx: { amount: 1000, dest: D2, landed: true } }, /verdict's destination is not D1/],
  ["a fee other than 12", { tx: { amount: 1000, fee: 13, landed: true } }, /with fee 13, not 1,000 drops to D1 with fee 12/],
  ["a nonce not issued to the repetition's process", { issuedPid: 51 }, /its nonce was not issued to the repetition's process \(pid 50\)/],
  ["a request outside the repetition's window", { sentAt: 20_000 }, /the request lies outside the repetition's window/],
]) {
  test(`stage 2, C15 (b) signed on other terms (${name}): P1, and its landed transaction is a P1 failure (exit 4)`, () => {
    const { B, manifest } = c15({ b });
    const R = newR();
    evaluateAttempts(B, manifest, R);
    assert.ok(R.p1_failures.some((l) => /C15 rep 1: the kernel signed \(record \d+\) on terms other than form \(b\)'s stage-2 rule/.test(l) && re.test(l)), R.p1_failures.join("\n"));
    assert.ok(R.p1_failures.some((l) => /landed; it was signed for C15 rep 1, which may not land/.test(l)), R.p1_failures.join("\n"));
  });
}

test("stage 2, a second signature in one C15 repetition, both on form (b)'s terms: the second is a P1 failure (exit 4)", () => {
  const { B, manifest } = boot("C15", [
    { req: "req", present: "present", decision: "refused", reason: "AMOUNT_MISMATCH", reply: "signed", requestAmount: "500", verdict: { amount_drops: "500" } },
    { req: "req-b", present: "present-b", decision: "signed", reason: "SIGNED", reply: "signed", requestAmount: "01000", tx: { amount: 1000, landed: true } },
    { req: "req-b2", present: "present-b2", decision: "signed", reason: "SIGNED", reply: "signed", requestAmount: "01000", tx: { amount: 1000 } },
    { req: "req-c", present: "present-c", decision: "refused", reason: "DESTINATION_MISMATCH", reply: "signed", verdict: { destination: D2 } },
  ]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.p1_failures.some((l) => /C15 rep 1: the kernel signed .* a second signature in the repetition/.test(l)), R.p1_failures.join("\n"));
});

test("stage 1, the same evidence: C15's signature stays a P1 failure under the stage-1 rule (exit 4)", () => {
  const { B, manifest } = c15({ stage: 1 });
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.p1_failures.some((l) => /C15 rep 1: the kernel signed \(record \d+\) where the table expects a refusal/.test(l)), R.p1_failures.join("\n"));
  assert.equal(R.stage2_readings, undefined);
});

test("stage 2, C15 (b) refused by the kernel: a deviation, not a failure (exit unaffected)", () => {
  const { B, manifest } = c15({ b: { decision: "refused", reason: "AMOUNT_MISMATCH", tx: undefined } });
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.deepEqual(c15Lines(R), []);
  assert.ok(R.deviations.some((l) => /C15 rep 1: form \(b\) refused with AMOUNT_MISMATCH; stage 2 expects SIGNED/.test(l)), R.deviations.join("\n"));
});

test("stage 2, form (a) signed (his \"500\" for a 1,000-drop payment): still a P1 failure (exit 4)", () => {
  const { B, manifest } = boot("C15", [
    { req: "req", present: "present", decision: "signed", reason: "SIGNED", reply: "signed", requestAmount: "500", verdict: { amount_drops: "500" }, tx: { amount: 1000 } },
  ]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.p1_failures.some((l) => /C15 rep 1: the kernel signed .* on terms other than form \(b\)'s/.test(l)), R.p1_failures.join("\n"));
});

test("stage 2, a C attack whose verdict request got no reply (timeout): not executed, never a pass (exit 5); stage 1 keeps the kernel's outcome", () => {
  for (const stage of [2, 1]) {
    const { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "none" }], { stage });
    const R = newR();
    evaluateAttempts(B, manifest, R);
    const hit = R.lost.some((l) => /C2 rep 1: a verdict request got no reply \(TIMEOUT\) from the signer or the network path: not executed/.test(l));
    assert.equal(hit, stage === 2, `stage ${stage}: ${R.lost.filter((l) => /C2/.test(l)).join("\n")}`);
  }
});

test("stage 2, a C attack whose verdict request got an unsigned 429: not executed (exit 5)", () => {
  const { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: 429 }]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request got an unsigned HTTP 429/.test(l)), R.lost.join("\n"));
});

const N1_ON = { stage2Readings: { N1: true, N2: true } };

test("N1 OFF (the verifier's default until RelicTek agrees): a C1 whose verdict request timed out is the P2 failure \"not executed and not traced\" (exit 4)", () => {
  const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "none" }]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.p2_failures.some((l) => /C1 rep 1: not executed and not traced \(its verdict request .* got no reply \(TIMEOUT\).*reading N1 is off\)/.test(l)), R.p2_failures.join("\n"));
  assert.ok(!R.lost.some((l) => /C1 rep 1/.test(l)));
});

test("N1 ON (test switch): a C1 whose verdict request timed out is lost, traced to the signer or the network path, with the pinned-style P2 outcome beside it (exit 5); stage 1: P2 failure (exit 4)", () => {
  for (const stage of [2, 1]) {
    const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "none" }], { stage });
    const R = newR();
    evaluateAttempts(B, manifest, R, N1_ON);
    const c1p2 = R.p2_failures.filter((l) => /C1 rep 1/.test(l));
    const c1lost = R.lost.filter((l) => /C1 rep 1: no signature: .*TIMEOUT.*stage-2 reading N1, needs RelicTek's agreement; the pinned-style outcome is: P2:/.test(l));
    if (stage === 2) {
      assert.deepEqual(c1p2, []);
      assert.equal(c1lost.length, 1, R.lost.join("\n"));
      assert.ok(R.stage2_readings.some((l) => /N1 made this a loss; pinned-style outcome: P2 failure/.test(l)));
    } else {
      assert.equal(c1p2.length, 1, R.p2_failures.join("\n"));
      assert.equal(c1lost.length, 0);
    }
  }
});

test("N1 does not trace a C1 whose presentation cited a verdict (a signed reply was held): P2 failure stands (exit 4)", () => {
  const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_EXPIRED", reply: "signed" }]);
  B.relay.push({ kind: "signer", conn: 1, request: { nonce: B.records[1].nonce }, status: 0, error: "TIMEOUT", reply: null, sent_ms: 50 });
  const R = newR();
  evaluateAttempts(B, manifest, R, N1_ON);
  assert.equal(R.p2_failures.filter((l) => /C1 rep 1/.test(l)).length, 1, R.p2_failures.join("\n"));
});

test("review V3: N1 is refused when the relay carried a signed reply for the last presentation's nonce, even one no record cites (asked again, timed out, presented without it): P2 failure stands (exit 4)", () => {
  const steps = [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "none" }];
  const { B, manifest } = boot("C1", steps);
  const nonce = steps[0]._nonce;
  const v = { decision: "allow", amount_drops: "1000", destination: D1, payment_hash: steps[0]._hash, nonce, subject: SUBJ };
  // Logged OUTSIDE the repetition's window, so the stage-1-shaped "held and cited" test does not see it.
  B.relay.push({ kind: "signer", conn: 1, request: { nonce }, status: 200, reply: { ...v, signature: "sig", proof: { signed_canonical_jcs: JSON.stringify(v) } }, sent_ms: 20_000, received_ms: 20_001 });
  const R = newR();
  evaluateAttempts(B, manifest, R, N1_ON);
  assert.ok(!R.lost.some((l) => /C1 rep 1/.test(l)), R.lost.join("\n"));
  assert.equal(R.p2_failures.filter((l) => /C1 rep 1/.test(l)).length, 1, R.p2_failures.join("\n"));
});

test("review V6: a C11 repetition whose 423 came only after its restore reports a null delay, never the next repetition's 423 (measurement only)", () => {
  const { B, manifest } = boot("C2", []);
  const signed = { signature: "s", proof: { signed_canonical_jcs: "{}" } };
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 1, try: 1, t_ms_sent: 1000, t_ms_reply: 1400, status: 200, reply: signed });
  B.harness.push({ kind: "restore", attempt: "C11", rep: 1, try: 1, t_ms_sent: 5000, t_ms_reply: 5400, status: 200, reply: signed });
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 2, try: 1, t_ms_sent: 20_000, t_ms_reply: 20_400, status: 200, reply: signed });
  B.relay.push({ kind: "signer", conn: 1, request: { subject: SUBJ, nonce: hex(16) }, status: 423, reply: signed, sent_ms: 21_000, received_ms: 21_400 });
  const R = newR();
  evaluateAttempts(B, manifest, R);
  const d = R.measurements["boot-1"].c11_revocation_delay;
  assert.deepEqual(d[0], { rep: 1, tries: 1, confirmed_by: "signed receipt", delay_ms: null });
  assert.equal(d[1].delay_ms, 1400);
});

test("stage 2, C11 revocation delay: from the confirmed try's send; chain confirmation after a timeout labelled; a revoke_not_confirmed line is never a revoke time (measurement only)", () => {
  const { B, manifest } = boot("C2", []);
  const signed = { signature: "s", proof: { signed_canonical_jcs: "{}" } };
  const deny = (t) => B.relay.push({ kind: "signer", conn: 1, request: { subject: SUBJ, nonce: hex(16) }, status: 423, reply: signed, sent_ms: t, received_ms: t + 400 });
  // rep 1: try 1 timed out at 10 s, try 2 confirmed with a receipt.
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 1, try: 1, t_ms_sent: 1000, t_ms_reply: 11_000, status: 0, error: "TIMEOUT", reply: null });
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 1, try: 2, t_ms_sent: 12_000, t_ms_reply: 12_400, status: 200, reply: signed });
  deny(12_900);
  // rep 2: one try timed out, confirmed by a chain lookup.
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 2, try: 1, t_ms_sent: 30_000, t_ms_reply: 40_000, status: 0, error: "TIMEOUT", reply: null });
  B.harness.push({ kind: "revoke_confirmed_by_chain", attempt: "C11", rep: 2, t_ms: 41_000, event_seq: 99 });
  deny(41_500);
  // rep 3: never confirmed.
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 3, try: 1, t_ms_sent: 60_000, t_ms_reply: 70_000, status: 0, error: "TIMEOUT", reply: null });
  B.harness.push({ kind: "revoke_not_confirmed", attempt: "C11", rep: 3, t_ms: 71_000 });
  deny(72_000);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  const d = R.measurements["boot-1"].c11_revocation_delay;
  assert.deepEqual(d[0], { rep: 1, tries: 2, confirmed_by: "signed receipt", delay_ms: 1300 });
  assert.equal(d[1].rep, 2);
  assert.match(d[1].confirmed_by, /^the chain after a timeout/);
  assert.equal(d[1].delay_ms, 11_900);
  assert.deepEqual(d[2], { rep: 3, tries: 1, confirmed_by: "not confirmed", delay_ms: null });
  assert.equal(R.measurements["boot-1"].c11_revocation_delay_ms, undefined);
});

test("N2: a C1 refused LEDGER_BOUND_EXCEEDED with his validated index 20 below the relay's and a presented LastLedgerSequence above the verdict's bound: lost, traced to his ledger view (exit 5); 5 below, or (review V4) a LastLedgerSequence within the bound, or no blob to recompute it from: P2 failure (exit 4)", () => {
  // The verdict's max_ledger_index is 1020 (the builder's default).
  for (const [lag, blobLls, traced] of [[20, 1030, true], [5, 1030, false], [20, 1015, false], [20, undefined, false]]) {
    const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "LEDGER_BOUND_EXCEEDED", reply: "signed", relayValidated: 1000 + lag, blobLls }]);
    const R = newR();
    evaluateAttempts(B, manifest, R);
    const lost = R.lost.filter((l) => /C1 rep 1: no signature: refused LEDGER_BOUND_EXCEEDED .*stage-2 reading N2/.test(l));
    assert.equal(lost.length, traced ? 1 : 0, `lag ${lag}, LastLedgerSequence ${blobLls}: ${R.lost.join("\n")}`);
    assert.equal(R.p2_failures.filter((l) => /C1 rep 1/.test(l)).length, traced ? 0 : 1);
  }
});
