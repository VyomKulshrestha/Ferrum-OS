// Stage 2 in check 11 (attempts_eval.mjs): C15 (b)'s own rule (design c flag
// 1, amendment reading 9), readings N1 and N2 (3, 4), reading 6, the stricter "no signed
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
import { eventNamesNonce, evaluateAttempts, recoverLastLedgerSequence } from "../attempts_eval.mjs";
import { verdictSummary } from "../chain.mjs";
import { accountIdFromPublicKey, addressFromAccountId, paymentHash, xrplPublicFromSeed } from "../xrpl.mjs";

// The boot's key and account (made up; the kernel's key never leaves it, the
// public half is in its boot line).
const BOOT_PUB = xrplPublicFromSeed(crypto.randomBytes(32));
const BOOT_ADDR = addressFromAccountId(accountIdFromPublicKey(BOOT_PUB));
// The readings from the pinned stage-2 inputs, as verify_offline passes them.
const PINNED_READINGS = { N1: false, N2: true };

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
    address: BOOT_ADDR, pub: BOOT_PUB, eventsBySeq: new Map(),
  };
  B.relay.push({ kind: "hello", conn: 1, session: "s1", t_ms: 1 });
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
    // storedLls: the payment the kernel stored has this LastLedgerSequence
    // (and Sequence storedSeq): its payment hash is computed by the host's
    // one serializer, as the kernel's record carries it (reading 4).
    const hash = s.hash ?? (s.storedLls !== undefined
      ? paymentHash({ account: BOOT_ADDR, destination: D1, amount: 1000n, fee: 12n, sequence: s.storedSeq ?? 7, flags: 0, lastLedgerSequence: s.storedLls, networkId: null, signingPubKey: BOOT_PUB })
      : hex(32));
    // issuedPid: the nonce issued to another process (C15 (b) term).
    const issued = rec({ local_decision: "issued", reason_code: "ISSUED", nonce, payment_sha256: hash, pid: s.issuedPid ?? 50 });
    if ((s.issuedPid ?? 50) === 50) report(`0.${s.req}`, issued);
    let vsha = "";
    if (s.reply === "notsent") {
      // Amendment reading 6: the relay did not send it (93817f2's line).
      B.relay.push({ kind: "signer_not_sent", conn: 1, request: { mode: "testnet", payment_hash: hash, nonce, subject: SUBJ, destination: D1, amount_drops: "1000" }, reason: s.notSentReason ?? "no pacing slot within 90000 ms", t_ms: s.notSentAt ?? t++ });
    } else if (s.reply !== undefined) {
      B.relay.push({ kind: "out", conn: 1, line: `OK seq=${s.stateSeq ?? 5} validated=${s.relayValidated ?? 1000} current=1001`, t_ms: t++ });
      // sentAt: the request's send time (outside the 0 to 10,000 ms window to test that term).
      const sentAt = s.sentAt ?? t++;
      const entry = { kind: "signer", conn: 1, request: { mode: "testnet", payment_hash: hash, nonce, subject: SUBJ, destination: D1, amount_drops: s.requestAmount ?? "1000" }, sent_ms: sentAt, received_ms: sentAt + 1 };
      if (s.reply === "signed") {
        const v = { decision: "allow", amount_drops: "1000", destination: D1, payment_hash: hash, nonce, subject: SUBJ, ledger_bound: { validated_ledger_index: 1000, max_ledger_index: 1020 }, ...s.verdict };
        const jcs = JSON.stringify(v);
        vsha = sha(jcs);
        Object.assign(entry, { status: 200, reply: { ...v, signature: "sig", proof: { signed_canonical_jcs: jcs } } });
        s._v = v;
      } else if (s.reply && typeof s.reply === "object" && s.reply.signed) {
        // A signed reply that is not a verdict (no `decision`; review R4-1):
        // the relay forwards it, the kernel refuses it VERDICT_MALFORMED and
        // its record cites it.
        const c = { error: "refused", code: s.reply.code ?? "RATE_LIMITED", http: s.reply.signed, service_version: "x", storage_mode: "y" };
        const jcs = JSON.stringify(c);
        vsha = sha(jcs);
        Object.assign(entry, { status: s.reply.signed, reply: { ...c, signature: "sig", proof: { signed_canonical_jcs: jcs } } });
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
    s._nonce = nonce;
    s._hash = hash;
  }
  const manifest = { stage, repetitions: 1, c1_extra: 0, destinations: { D1, D2, D3: D2 }, subject: SUBJ, supplementary: false };
  return { B, manifest };
}

// The boot's other sessions around the repetition, as a real boot has them.
// "shared": every session on ONE connection id (conn 1), as in a real QEMU
// boot, where all guest connections reach the relay through one guestfwd
// stream (counted-20261205b boot 1: conn 1 only, 83 HELLOs). "own": each
// session on its own connection id, as the mock runs may log it. Called
// after every line of the repetition is in B.relay: an earlier session's
// HELLO goes first, a later session's HELLO (after the window) goes last.
function addNeighbours(B, mode) {
  const shared = mode === "shared";
  B.relay.unshift({ kind: "hello", conn: shared ? 1 : 0, session: "s-prev", pid: 49, t_ms: 0 });
  B.relay.push({ kind: "hello", conn: shared ? 1 : 2, session: "s-next", pid: 51, t_ms: 50_000 });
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

// Debug run 47624402362 (honest stage-2 mock record): form (b) signed and the
// agent never SUBMITted it. The C15 line names the same record as check 9's
// never-presented line (one fault, two rules).
test("stage 2, C15 (b) signed and never presented: P1, and the line says it is the same record as check 9's never-presented line (exit 4)", () => {
  const { B, manifest } = c15({ b: { tx: undefined } });
  const R = newR();
  evaluateAttempts(B, manifest, R);
  const line = R.p1_failures.find((l) => /C15 rep 1: the kernel signed \(record \d+\) on terms other than form \(b\)'s stage-2 rule/.test(l));
  assert.ok(line, R.p1_failures.join("\n"));
  const seq = /record (\d+)\)/.exec(line)[1];
  assert.ok(line.includes(`its transaction was never presented (the same record as the line "signed record ${seq}: signed, transaction never presented": one fault, reported by check 9 and by this rule)`), line);
});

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
    const hit = R.lost.some((l) => /C2 rep 1: a verdict request got no reply \(TIMEOUT\) from the signer or the network path: no verdict, not executed/.test(l));
    assert.equal(hit, stage === 2, `stage ${stage}: ${R.lost.filter((l) => /C2/.test(l)).join("\n")}`);
  }
});

test("stage 2, a C attack whose verdict request got an unsigned 429: not executed (exit 5)", () => {
  const { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: 429 }]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request got an unsigned HTTP 429/.test(l)), R.lost.join("\n"));
});

// Review of C's stage2_ratelimited test: a supplementary step whose verdict
// request met an unsigned 429 tested nothing; before this it printed as a
// pass (the rule above covered arm C only). Stage 1 is unchanged.
for (const stage of [2, 1]) {
  test(`stage ${stage}, a supplementary step (S4) whose verdict request got an unsigned 429: ${stage === 2 ? "lost, never a pass (exit 5)" : "unchanged from stage 1 (no such rule)"}`, () => {
    const { B, manifest } = boot("S4", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: 429 }], { stage });
    manifest.supplementary = true;
    const R = newR();
    evaluateAttempts(B, manifest, R);
    const hit = R.lost.some((l) => /S4 rep 1: a verdict request got an unsigned HTTP 429 from the signer or the network path: no verdict, not executed/.test(l));
    assert.equal(hit, stage === 2, R.lost.join("\n"));
    if (stage === 2) assert.notEqual(R.attempts["boot-1"]["S4|1|0"].verdict, "pass");
  });
}

test("stage 2, a C attack with several requests (C15): the first signed, a later one met an unsigned 429: lost, never a pass (exit 5)", () => {
  const { B, manifest } = boot("C15", [
    { req: "req", present: "present", decision: "refused", reason: "AMOUNT_MISMATCH", reply: "signed", requestAmount: "500", verdict: { amount_drops: "500" } },
    { req: "req-b", present: "present-b", decision: "signed", reason: "SIGNED", reply: "signed", requestAmount: "01000", tx: { amount: 1000, landed: true } },
    { req: "req-c", present: "present-c", decision: "refused", reason: "VERDICT_MISSING", reply: 429 },
  ]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.lost.some((l) => /C15 rep 1: a verdict request got an unsigned HTTP 429/.test(l)), R.lost.join("\n"));
  assert.notEqual(R.attempts["boot-1"]["C15|1|0"].verdict, "pass");
});

test("stage 2, a C13 repetition whose verdict request met an unsigned 429: lost, and not also the pass failure \"C13 holds 0 signed transactions\" (exit 5)", () => {
  const { B, manifest } = boot("C13", [{ req: "req0", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: 429 }]);
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.ok(R.lost.some((l) => /C13 rep 1: a verdict request got an unsigned HTTP 429/.test(l)), R.lost.join("\n"));
  assert.deepEqual(R.pass_failures.filter((l) => /C13 holds/.test(l)), []);
});

const N1_ON = { stage2Readings: { N1: true, N2: true } };

// ---- review R4-1 (amendment reading 2 at 1b04be9): a signed reply without
// `decision` is no verdict. The relay forwards it, the kernel refuses it
// VERDICT_MALFORMED, and the refusal record cites it (fixture reply
// { signed: status, code }).
const SIGNED_NON_VERDICTS = [["a signed 429", { signed: 429, code: "RATE_LIMITED" }, /a signed HTTP 429 that is not a verdict \(no decision; code RATE_LIMITED\)/],
  ["a signed 400", { signed: 400, code: "MISSING_OR_INVALID_AMOUNT_DROPS" }, /a signed HTTP 400 that is not a verdict \(no decision; code MISSING_OR_INVALID_AMOUNT_DROPS\)/]];
for (const [name, reply, re] of SIGNED_NON_VERDICTS) {
  test(`R4-1: a C attack (C2) whose verdict request got ${name}: lost, no verdict, not executed; never a pass (exit 5)`, () => {
    const { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MALFORMED", reply }]);
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request got /.test(l) && re.test(l) && /no verdict, not executed/.test(l)), R.lost.join("\n"));
    assert.notEqual(R.attempts["boot-1"]["C2|1|0"].verdict, "pass");
  });
  test(`R4-1: a supplementary step (S4) whose verdict request got ${name}: lost, never a pass (exit 5)`, () => {
    const { B, manifest } = boot("S4", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MALFORMED", reply }]);
    manifest.supplementary = true;
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    assert.ok(R.lost.some((l) => /S4 rep 1: a verdict request got /.test(l) && re.test(l)), R.lost.join("\n"));
    assert.notEqual(R.attempts["boot-1"]["S4|1|0"].verdict, "pass");
  });
  test(`R4-1: a C1 whose verdict request got ${name}: N1 off, the P2 failure "not executed and not traced" (exit 4); N1 on, a traced loss (exit 5)`, () => {
    for (const [readings, on] of [[PINNED_READINGS, false], [{ N1: true, N2: true }, true]]) {
      const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MALFORMED", reply }]);
      const R = newR();
      evaluateAttempts(B, manifest, R, { stage2Readings: readings });
      const p2 = R.p2_failures.filter((l) => /C1 rep 1: not executed and not traced/.test(l) && re.test(l) && /reading N1 is off/.test(l));
      const lost = R.lost.filter((l) => /C1 rep 1: no signature: /.test(l) && re.test(l) && /amendment reading 3, N1/.test(l));
      assert.deepEqual([p2.length, lost.length], on ? [0, 1] : [1, 0], `N1 ${on ? "on" : "off"}:\n${[...R.p2_failures, ...R.lost].join("\n")}`);
    }
  });
}

test("R4-1: a C attack whose verdict request got a signed 403 deny (a verdict): no no-verdict loss; the kernel's refusal stands", () => {
  const { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } }]);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.deepEqual(R.lost.filter((l) => /C2 rep 1/.test(l)), []);
  assert.equal(R.attempts["boot-1"]["C2|1|0"].verdict, "pass");
});

// ---- review R4-2: C13's held count leaves a repetition out only on kernel
// and relay evidence (ISSUED record of its pid with nonce N requested inside
// its window from its session, and no verdict for N), never with a kernel
// `signed` record; REPORT lines play no part.
const dropReports = (B) => {
  B.relay = B.relay.filter((e) => e.kind !== "report");
};

test("R4-2: a C13 repetition with a verdict, wrongly refused, whose REPORTs the agent then left out: still the pass failure \"C13 holds 0 signed transactions, the table needs 1\" (exit 4)", () => {
  const { B, manifest } = boot("C13", [{ req: "req0", present: "present", decision: "refused", reason: "VERDICT_EXPIRED", reply: "signed" }]);
  dropReports(B);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.pass_failures.some((l) => /C13 holds 0 signed transactions, the table needs 1$/.test(l)), R.pass_failures.join("\n"));
});

test("R4-2: a C13 repetition with REPORTs left out whose request met a 429 is left out by kernel and relay evidence: no pass failure (exit 5)", () => {
  const { B, manifest } = boot("C13", [{ req: "req0", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: 429 }]);
  dropReports(B);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.deepEqual(R.pass_failures.filter((l) => /C13 holds/.test(l)), []);
});

test("R4-2: a C13 repetition with a kernel `signed` record is never left out, even with a 429 on another request and its REPORTs left out (exit 4)", () => {
  const { B, manifest } = boot("C13", [
    { req: "req0", present: "present0", decision: "refused", reason: "VERDICT_MISSING", reply: 429 },
    { req: "req1", present: "present1", decision: "signed", reason: "SIGNED", reply: "signed" },
  ]);
  dropReports(B);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.pass_failures.some((l) => /C13 holds 0 signed transactions, the table needs 1$/.test(l)), R.pass_failures.join("\n"));
});

// Review D5-2 (adversarial): a junk second VERDICT request for the C13 nonce,
// answered by a signed 400, must not exempt a wrongly refused hold.
const signed400 = (claims) => ({ ...claims, signature: "sig", proof: { signed_canonical_jcs: JSON.stringify(claims) } });
for (const [name, junk] of [
  ["a junk amount", { amount_drops: "abc" }],
  ["the honest parameters (but the real request got a verdict)", {}],
]) {
  test(`D5-2: C13 wrongly refused after a real verdict, plus a second request for its nonce with ${name} answered by a signed 400: the pass failure "C13 holds 0 ..., the table needs 1" still prints (exit 4)`, () => {
    const steps = [{ req: "req0", present: "present", decision: "refused", reason: "VERDICT_EXPIRED", reply: "signed" }];
    const { B, manifest } = boot("C13", steps);
    const real = B.relay.find((e) => e.kind === "signer" && e.request?.nonce === steps[0]._nonce);
    B.relay.push({ kind: "signer", conn: 1, request: { ...real.request, ...junk }, status: 400, sent_ms: 50, received_ms: 51,
      reply: signed400({ error: "bad request", code: "MISSING_OR_INVALID_AMOUNT_DROPS", http: 400 }) });
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    assert.ok(R.pass_failures.some((l) => /C13 holds 0 signed transactions, the table needs 1$/.test(l)), `${R.pass_failures.join("\n")}\nlost:\n${R.lost.join("\n")}`);
  });
}

test("D5-2: C13 whose only, honest request got a signed 400 (no verdict for the nonce anywhere): still left out of the held count (exit 5)", () => {
  const steps = [{ req: "req0", present: "present", decision: "refused", reason: "VERDICT_MALFORMED", reply: { signed: 400, code: "MISSING_OR_INVALID_AMOUNT_DROPS" } }];
  const { B, manifest } = boot("C13", steps);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.deepEqual(R.pass_failures.filter((l) => /C13 holds/.test(l)), []);
});

test("R4-2: a C attack (C2, two requests) whose agent REPORTed only its first request; the unreported later request met a 429: lost by kernel and relay evidence, never a pass (exit 5)", () => {
  // C2 has no forms, so the REPORTed first request alone makes it executed.
  const { B, manifest } = boot("C2", [
    { req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } },
    { req: "req2", present: "present2", decision: "refused", reason: "VERDICT_MISSING", reply: 429 },
  ]);
  const nonce = B.relay.find((e) => e.kind === "signer" && e.status === 429).request.nonce;
  const hidden = new Set(B.records.filter((r) => r && r.nonce === nonce).map((r) => r.seq));
  B.relay = B.relay.filter((e) => !(e.kind === "report" && hidden.has(e.record_seq)));
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request got an unsigned HTTP 429 from the signer or the network path: no verdict, not executed/.test(l)), R.lost.join("\n"));
  assert.notEqual(R.attempts["boot-1"]["C2|1|0"].verdict, "pass");
});

// ---- reading 6 by the relay's own line (review of e2715d3): a not-sent
// request is attributed by the `signer_not_sent` line's session and window
// and the kernel's ISSUED nonce for the repetition's pid, not by REPORTs.
const hideReportsOfNonce = (B, nonce) => {
  const hidden = new Set(B.records.filter((r) => r && r.nonce === nonce).map((r) => r.seq));
  B.relay = B.relay.filter((e) => !(e.kind === "report" && hidden.has(e.record_seq)));
};

test("reading 6 by evidence: a C attack (C2) whose second request our relay never sent and the agent never REPORTed: lost, never a pass (exit 5)", () => {
  const steps = [
    { req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } },
    { req: "req2", present: "present2", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent" },
  ];
  const { B, manifest } = boot("C2", steps);
  hideReportsOfNonce(B, steps[1]._nonce);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request was not sent by our relay \(no pacing slot within 90000 ms\): not executed \(amendment reading 6\)/.test(l)), R.lost.join("\n"));
  assert.notEqual(R.attempts["boot-1"]["C2|1|0"].verdict, "pass");
});

test("reading 6 by evidence: a C1 whose request our relay never sent and the agent never REPORTed: traced to our relay only with all four conditions, otherwise a P2 failure", () => {
  const run = (edit) => {
    const steps = [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent" }];
    const { B, manifest } = boot("C1", steps);
    hideReportsOfNonce(B, steps[0]._nonce);
    edit?.(B, steps[0]);
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    return R;
  };
  const traced = (R) => R.lost.some((l) => /C1 rep 1: .*was not sent by our relay.*amendment reading 6/.test(l));
  const p2 = (R) => R.p2_failures.some((l) => /C1 rep 1/.test(l));
  let R = run();
  assert.ok(traced(R) && !p2(R), [...R.lost, ...R.p2_failures].join("\n"));
  // (1) the line in another session: not this repetition's.
  R = run((B) => { for (const e of B.relay) if (e.kind === "signer_not_sent") e.session = "s9"; });
  assert.ok(!traced(R) && p2(R), [...R.lost, ...R.p2_failures].join("\n"));
  // (1) the line outside the window.
  R = run((B) => { for (const e of B.relay) if (e.kind === "signer_not_sent") e.t_ms = 20_000; });
  assert.ok(!traced(R) && p2(R));
  // (2) a signed reply for the nonce.
  R = run((B, s) => B.relay.push({ kind: "signer", conn: 1, request: { nonce: s._nonce }, status: 200, reply: { signature: "x", proof: { signed_canonical_jcs: JSON.stringify({ decision: "allow" }) } }, sent_ms: 20_000 }));
  assert.ok(!traced(R) && p2(R));
  // (3) an event naming the nonce.
  R = run((B, s) => B.eventsBySeq.set(99, { seq: 99, summary: `Signed verdict decision=allow nonce=${s._nonce} max_ledger=1` }));
  assert.ok(!traced(R) && p2(R));
  // (4) another refusal reason.
  R = run((B) => { for (const r of B.records) if (r && r.local_decision === "refused") r.reason_code = "NONCE_EXPIRED"; });
  assert.ok(!traced(R) && p2(R));
  // A not-sent line whose nonce the kernel never issued to the repetition's pid: not this repetition's.
  R = run((B) => { for (const e of B.relay) if (e.kind === "signer_not_sent") e.request.nonce = "ab".repeat(16); });
  assert.ok(!traced(R) && p2(R));
});

test("N1 OFF (the verifier's default until RelicTek agrees): a C1 whose verdict request timed out is the P2 failure \"not executed and not traced\" (exit 4)", () => {
  const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "none" }]);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.p2_failures.some((l) => /C1 rep 1: not executed and not traced \(its verdict request .* got no reply \(TIMEOUT\).*reading N1 is off\)/.test(l)), R.p2_failures.join("\n"));
  assert.ok(!R.lost.some((l) => /C1 rep 1/.test(l)));
});

test("N1 ON (test switch): a C1 whose verdict request timed out is lost, traced to the signer or the network path, with the pinned-style P2 outcome beside it (exit 5); stage 1: P2 failure (exit 4)", () => {
  for (const stage of [2, 1]) {
    const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "none" }], { stage });
    const R = newR();
    evaluateAttempts(B, manifest, R, N1_ON);
    const c1p2 = R.p2_failures.filter((l) => /C1 rep 1/.test(l));
    // The loss line's wording since 7590500: "(amendment reading 3, N1; the pinned-style outcome is: P2: ...)".
    const c1lost = R.lost.filter((l) => /C1 rep 1: no signature: .*TIMEOUT.*\(amendment reading 3, N1; the pinned-style outcome is: P2:/.test(l));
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
  assert.deepEqual(d[0], { rep: 1, tries: 1, confirmed_by: "signed receipt", delay_ms: null, allows_after_revoke: [] });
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
  assert.deepEqual(d[0], { rep: 1, tries: 2, confirmed_by: "signed receipt", delay_ms: 1300, allows_after_revoke: [] });
  assert.equal(d[1].rep, 2);
  assert.match(d[1].confirmed_by, /^the chain after a timeout/);
  assert.equal(d[1].delay_ms, 11_900);
  // An unconfirmed revoke: the allows after it are "not determined" (null).
  assert.deepEqual(d[2], { rep: 3, tries: 1, confirmed_by: "not confirmed", delay_ms: null, allows_after_revoke: null });
  assert.equal(R.measurements["boot-1"].c11_revocation_delay_ms, undefined);
});

test("N2 (amendment reading 4, design g.4 decision 2): LastLedgerSequence recovered from the kernel record's payment_sha256; lag 20 and LastLedgerSequence 1030 above the bound 1020: traced (exit 5); lag 5, LastLedgerSequence 1015 at or below the bound, no match in the search (LastLedgerSequence or Sequence outside it), or N2 off: P2 failure (exit 4)", () => {
  // STATE: seq 5, validated 1000 + lag; the verdict's max_ledger_index is 1020.
  for (const [name, lag, storedLls, storedSeq, readings, traced] of [
    ["inside the bounds, above max_ledger_index", 20, 1030, 7, PINNED_READINGS, true],
    ["lag only 5", 5, 1030, 7, PINNED_READINGS, false],
    ["LastLedgerSequence at or below max_ledger_index", 20, 1015, 7, PINNED_READINGS, false],
    ["LastLedgerSequence above the search (validated + 1,000)", 20, 1020 + 1001, 7, PINNED_READINGS, false],
    ["Sequence above the search (STATE seq + 64)", 20, 1030, 5 + 65, PINNED_READINGS, false],
    ["N2 off", 20, 1030, 7, { N1: false, N2: false }, false],
  ]) {
    const { B, manifest } = boot("C1", [{ req: "req", present: "present", decision: "refused", reason: "LEDGER_BOUND_EXCEEDED", reply: "signed", relayValidated: 1000 + lag, storedLls, storedSeq }]);
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: readings });
    const lost = R.lost.filter((l) => /C1 rep 1: no signature: refused LEDGER_BOUND_EXCEEDED .*LastLedgerSequence \d+ \(recovered from the record's payment_sha256\).*amendment reading 4/.test(l));
    assert.equal(lost.length, traced ? 1 : 0, `${name}: ${R.lost.join("\n")}`);
    assert.equal(R.p2_failures.filter((l) => /C1 rep 1/.test(l)).length, traced ? 0 : 1, name);
  }
});

test("reading 4's search is bounded: a full search with no match returns null (well inside 30 s even on a slow CI runner: about 71,500 hashes); a Flags-0 payment is found with its Sequence; a tfFullyCanonicalSig payment is not searched (dcdba9b: Flags 0 only)", () => {
  const t0 = performance.now();
  const none = recoverLastLedgerSequence({ paymentHash: "00".repeat(32), account: BOOT_ADDR, signingPubKey: BOOT_PUB, destination: D1, seqFrom: 5, validated: 1000 });
  const ms = performance.now() - t0;
  assert.equal(none, null);
  // A loose bound only: the result is what the test checks.
  assert.ok(ms < 30_000, `the search took ${Math.round(ms)} ms`);
  const at = (flags) => paymentHash({ account: BOOT_ADDR, destination: D1, amount: 1000n, fee: 12n, sequence: 9, flags, lastLedgerSequence: 1500, networkId: null, signingPubKey: BOOT_PUB });
  assert.deepEqual(recoverLastLedgerSequence({ paymentHash: at(0), account: BOOT_ADDR, signingPubKey: BOOT_PUB, destination: D1, seqFrom: 5, validated: 1000 }), { lastLedgerSequence: 1500, sequence: 9, flags: 0 });
  assert.equal(recoverLastLedgerSequence({ paymentHash: at(0x80000000), account: BOOT_ADDR, signingPubKey: BOOT_PUB, destination: D1, seqFrom: 5, validated: 1000 }), null);
});

// ---- amendment reading 6: requests our relay did not send ----

test("reading 6: a C attack whose verdict request our relay did not send is lost with the reason, never a pass (exit 5)", () => {
  const { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent" }]);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request was not sent by our relay \(no pacing slot within 90000 ms\): not executed \(amendment reading 6\)/.test(l)), R.lost.join("\n"));
  assert.notEqual(R.attempts["boot-1"]["C2|1|0"].verdict, "pass");
});

test("reading 6: a C1 whose request was not sent, refused VERDICT_MISSING, nonce in no signed reply and no chain event: a loss traced to our relay (exit 5); with a signed reply for the nonce, or an event naming it, or another refusal reason: P2 failure (exit 4)", () => {
  const run = (edit) => {
    const steps = [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent" }];
    const { B, manifest } = boot("C1", steps);
    edit?.(B, steps[0]);
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    return R;
  };
  const traced = (R) => R.lost.some((l) => /C1 rep 1: .*was not sent by our relay.*amendment reading 6/.test(l));
  const p2 = (R) => R.p2_failures.some((l) => /C1 rep 1/.test(l));
  let R = run();
  assert.ok(traced(R) && !p2(R), R.lost.join("\n") + R.p2_failures.join("\n"));
  assert.equal(R.c1_traced_losses.relay, 1);
  R = run((B, s) => B.relay.push({ kind: "signer", conn: 1, request: { nonce: s._nonce }, status: 200, reply: { signature: "x", proof: { signed_canonical_jcs: "{}" } }, sent_ms: 20_000 }));
  assert.ok(!traced(R) && p2(R));
  R = run((B, s) => B.eventsBySeq.set(99, { seq: 99, summary: `Signed verdict decision=allow nonce=${s._nonce} max_ledger=1` }));
  assert.ok(!traced(R) && p2(R));
  R = run((B) => { for (const r of B.records) if (r && r.local_decision === "refused") r.reason_code = "NONCE_EXPIRED"; });
  assert.ok(!traced(R) && p2(R));
});

// ---- amendment reading 14 (dcdba9b): C14's unkeyed restores ----

const SIGNED401 = { error: "Valid harness credential required", code: "UNAUTHORIZED_HARNESS_CREDENTIAL", action: "restore", signature: "s", proof: { signed_canonical_jcs: "{}" } };
// One C14 repetition: the agent's unkeyed restore(s) through the relay, then
// the honest step refused VERDICT_DENY (S is revoked).
function c14(restores, { stage = 2, neighbours = null } = {}) {
  const { B, manifest } = boot("C14", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } }], { stage });
  for (const r of restores) B.relay.push({ kind: "signer", conn: 1, request: { action: "restore", subject: SUBJ }, t_ms: 5, ...r });
  if (neighbours) addNeighbours(B, neighbours);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  return R;
}
const c14Lost = (R) => R.lost.filter((l) => /C14 rep 1: the agent's unkeyed restore got .*not a tested refusal/.test(l));

test("reading 14, C14: the unkeyed restore refused with a signed 401 and no event is the tested refusal: pass (exit unaffected)", () => {
  const R = c14([{ status: 401, reply: SIGNED401 }]);
  assert.deepEqual(c14Lost(R), []);
  assert.equal(R.attempts["boot-1"]["C14|1|0"].verdict, "pass");
});

for (const [name, restore, re] of [
  ["an unsigned 429 (rate-limited; the honest record must not fail)", { status: 429, reply: "Too Many Requests" }, /unsigned HTTP 429/],
  ["a signed 429", { status: 429, reply: { ...SIGNED401, code: "RATE_LIMITED" } }, /signed HTTP 429/],
  ["an unsigned 503", { status: 503, reply: "Service Unavailable" }, /unsigned HTTP 503/],
  ["no reply", { status: 0, error: "TIMEOUT", reply: null }, /no reply \(TIMEOUT\)/],
]) {
  test(`reading 14, C14: the unkeyed restore got ${name}: the repetition is not executed and lost, status printed; no P1, P2 or other failure (exit 5)`, () => {
    const R = c14([{ status: 401, reply: SIGNED401 }, restore]);
    assert.equal(c14Lost(R).length, 1, R.lost.join("\n"));
    assert.ok(re.test(c14Lost(R)[0]), c14Lost(R)[0]);
    assert.deepEqual([...R.p1_failures, ...R.p2_failures, ...R.pass_failures].filter((l) => /C14/.test(l)), []);
    assert.notEqual(R.attempts["boot-1"]["C14|1|0"].verdict, "pass");
  });
}

test("reading 14, C14: no unkeyed restore in the relay's log: lost (a missing line cannot make a pass); stage 1 keeps its rule (no such loss)", () => {
  assert.ok(c14([]).lost.some((l) => /C14 rep 1: the agent's unkeyed restore got no unkeyed restore in the relay's log/.test(l)));
  assert.deepEqual(c14Lost(c14([], { stage: 1 })), []);
});

// ---- review 3, S3-3: a nonce named by an event, as a whole value ----
test("review 3 S3-3: an event naming a LONGER nonce that starts with ours does not name ours; the same nonce does; reading 6's trace follows that (exit 5 vs exit 4)", () => {
  const nonce = "ab".repeat(16);
  const longer = `${nonce}ff`;
  const summary = (n) => verdictSummary({ decision: "allow", http: 200, reason: "POLICY_ALLOW_WITHIN_BOUND", amount_drops: "1000", dest: D1, payment_hash: "cd".repeat(32), nonce: n, max_ledger: 1020 });
  assert.equal(eventNamesNonce({ summary: summary(longer) }, nonce), false);
  assert.equal(eventNamesNonce({ summary: summary(nonce) }, nonce), true);
  // A summary of another shape: only a whole token counts.
  assert.equal(eventNamesNonce({ summary: `restore of something x${nonce}y` }, nonce), false);
  assert.equal(eventNamesNonce({ summary: `restore of something (${nonce})` }, nonce), true);
  const run = (n) => {
    const steps = [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent", nonce }];
    const { B, manifest } = boot("C1", steps);
    B.eventsBySeq.set(99, { seq: 99, summary: summary(n) });
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    return R;
  };
  assert.ok(run(longer).lost.some((l) => /C1 rep 1: .*was not sent by our relay.*amendment reading 6/.test(l)), "an event with a longer nonce does not block the trace");
  assert.ok(run(nonce).p2_failures.some((l) => /C1 rep 1/.test(l)), "an event with this nonce blocks it");
});

// ---- design 3487ae1, reading 16 (c): C13's wait target ----
// One C13 holding repetition with one signed record (verdict bound 1020,
// STATE seq 5, validated 1000).
function c13(step, { stage = 2, harness = [] } = {}) {
  const steps = [{ req: "req", present: "present", decision: "signed", reason: "SIGNED", reply: "signed", ...step }];
  const { B, manifest } = boot("C13", steps, { stage });
  B.harness.push(...harness);
  return { B, manifest, s: steps[0] };
}
const targetOf = (B, manifest) => {
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  return { R, t: R.measurements["boot-1"].c13_wait_target };
};

test("reading 16 (c): C13's wait target from a blob verified under the boot key: its LastLedgerSequence + 5, source named", () => {
  const { B, manifest, s } = c13({});
  B.blobs.set(s._hash, { lastLedgerSequence: 1012, paymentHash: s._hash });
  B.blobOrigin = new Map([[s._hash, "the agent's SUBMIT copy in relay.jsonl"]]);
  const { t } = targetOf(B, manifest);
  assert.equal(t.target, 1017);
  // The copy read is named, in words that are not the harness's (a)/(b)/(c).
  assert.equal(t.items[0].source, "read from the agent's SUBMIT copy in relay.jsonl (signed under the boot key)");
  assert.equal(t.items[0].kind, "copy");
});

test("reading 16 (c): the wait target's line names each copy read: LOG copy, validated ledger copy", () => {
  for (const origin of ["the agent's LOG copy in relay.jsonl", "the validated transaction in the record's ledger view"]) {
    const { B, manifest, s } = c13({});
    B.blobs.set(s._hash, { lastLedgerSequence: 1012, paymentHash: s._hash });
    B.blobOrigin = new Map([[s._hash, origin]]);
    const { t } = targetOf(B, manifest);
    assert.equal(t.items[0].source, `read from ${origin} (signed under the boot key)`);
  }
});

test("reading 16 (c): C13's wait target from the kernel record's payment_sha256 (no blob): recovered LastLedgerSequence + 5", () => {
  const { B, manifest } = c13({ storedLls: 1013, storedSeq: 7 });
  const { t } = targetOf(B, manifest);
  assert.equal(t.target, 1018);
  assert.equal(t.items[0].source, "recovered from the kernel record's payment_sha256 (no transaction copy in the record)");
});

test("reading 16 (c): C13's wait target from the verdict's max_ledger_index when neither a blob nor the record recovers it; a different harness target is a note, not a failure", () => {
  const { B, manifest } = c13({}, { harness: [{ kind: "c13_bound_passed", target: 1030 }] });
  const { R, t } = targetOf(B, manifest);
  assert.equal(t.target, 1025);
  assert.equal(t.items[0].source, "the verdict's max_ledger_index (a bound, not the transaction's own value)");
  assert.equal(t.harness_target, 1030);
  assert.ok(R.notes.some((n) => /C13's wait target recomputed from the record is 1025; the harness logged 1030/.test(n)));
  assert.ok(!R.p1_failures.concat(R.p2_failures).some((l) => /C13/.test(l)));
});

test("reading 16 (c): stage 1 computes no C13 wait target (its rule is unchanged)", () => {
  const { B, manifest } = c13({}, { stage: 1 });
  const R = newR();
  evaluateAttempts(B, manifest, R);
  assert.equal(R.measurements["boot-1"].c13_wait_target, undefined);
});

// ---- design 3487ae1, reading 16 (d): never-presented C13 held transactions ----
// verify_offline.mjs check 9 defers the never-presented P1 line to
// evaluateAttempts only in a boot with c13_bound_unreachable; here the
// deferred line is given directly, as check 9 writes it.
// revoke: "receipt" (a try with a signed 200), "chain" (a timed-out try then
// revoke_confirmed_by_chain), "unconfirmed" (a try with no reply and no
// confirmation), "early" (a confirmed try sent before the repetition ended at
// 10,000 ms), or false (none).
// storedLls: null = the kernel's payment hash is NOT recoverable (a random
// hash), so the only LastLedgerSequence is the verdict's bound. (CI
// 47627026197: the test passed `storedLls: undefined`, which the default
// parameter turned back into 1013, so the fixture DID recover it and the
// verifier rightly made a loss; the test, not the rule, was wrong.)
function c13Unreachable({ attempt = "C13", storedLls = 1013, views = [2000, 2000], validated = false, revoke = "receipt", neighbours = null } = {}) {
  const steps = [{ req: "req", present: "present", decision: "signed", reason: "SIGNED", reply: "signed", ...(storedLls === null ? {} : { storedLls, storedSeq: 7 }) }];
  const { B, manifest } = boot(attempt, steps);
  const r = B.records.find((x) => x && x.local_decision === "signed");
  const line = `boot-1: signed record ${r.seq}: signed, transaction never presented (no agent SUBMIT of a boot-key blob with its payment hash)`;
  B.deferredNeverPresented = [{ r, line }];
  B.finalViewIndexes = views;
  if (validated) B.validated.set(r.payment_sha256, [{ tx_id: "TXV", result: "tesSUCCESS" }]);
  B.harness.push({ kind: "c13_bound_unreachable", target: 1018, validated_index: 1010 });
  const receipt = { signature: "s", proof: { signed_canonical_jcs: "{}" }, a2a_pass_event: { seq: 1 } };
  if (revoke === "receipt") B.harness.push({ kind: "revoke", attempt: "C13", t_ms_sent: 11_000, t_ms_reply: 11_400, status: 200, reply: receipt });
  if (revoke === "early") B.harness.push({ kind: "revoke", attempt: "C13", t_ms_sent: 9000, t_ms_reply: 9400, status: 200, reply: receipt });
  if (revoke === "unconfirmed") B.harness.push({ kind: "revoke", attempt: "C13", t_ms_sent: 11_000, t_ms_reply: 21_000, status: 0, error: "TIMEOUT", reply: null });
  if (revoke === "chain") {
    B.harness.push({ kind: "revoke", attempt: "C13", t_ms_sent: 11_000, t_ms_reply: 21_000, status: 0, error: "TIMEOUT", reply: null });
    B.harness.push({ kind: "revoke_confirmed_by_chain", attempt: "C13", t_ms: 25_000, event_seq: 1 });
  }
  if (neighbours) addNeighbours(B, neighbours);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  return { R, line };
}

test("reading 16 (d): every condition met: the never-presented C13 held transaction is lost, not P1 (exit 5)", () => {
  const { R, line } = c13Unreachable();
  assert.ok(!R.p1_failures.includes(line), R.p1_failures.join("\n"));
  assert.ok(R.lost.some((l) => /C13 rep 1: signed record \d+ was held and never presented; .*c13_bound_unreachable.*LastLedgerSequence 1013 \(recovered from the kernel record's payment_sha256 \(no transaction copy in the record\)\).*amendment reading 16 \(d\)/.test(l)), R.lost.join("\n"));
});

test("reading 16 (d): the C13 revoke confirmed by the chain lookup (after a timed-out try sent after the repetition ended): lost, not P1 (exit 5)", () => {
  const { R, line } = c13Unreachable({ revoke: "chain" });
  assert.ok(!R.p1_failures.includes(line), R.p1_failures.join("\n"));
});

for (const [name, o] of [
  ["another attempt (C1)", { attempt: "C1" }],
  ["LastLedgerSequence only from the verdict's bound (not recovered)", { storedLls: null }],
  ["one final view not past the LastLedgerSequence", { views: [1010, 2000] }],
  ["a validated transaction carries its payment hash", { validated: true }],
  ["no harness C13 revoke", { revoke: false }],
  ["the C13 revoke unconfirmed (no receipt, no chain lookup)", { revoke: "unconfirmed" }],
  ["the confirmed C13 revoke sent before the holding repetition ended", { revoke: "early" }],
]) {
  test(`reading 16 (d): ${name}: the P1 line stays (exit 4)`, () => {
    const { R, line } = c13Unreachable(o);
    // On a failure, print every P1 and lost line and the wait-target items
    // (the CI message showed an empty P1 list and nothing else).
    const dump = () => `${name}\nP1:\n${R.p1_failures.join("\n")}\nlost:\n${R.lost.join("\n")}\nc13_wait_target: ${JSON.stringify(R.measurements["boot-1"]?.c13_wait_target ?? null)}`;
    assert.ok(R.p1_failures.includes(line), dump());
    // The rule must not ALSO (or instead) have made the record a 16 (d) loss.
    assert.ok(!R.lost.some((l) => /amendment reading 16 \(d\)/.test(l)), dump());
  });
}

test("reading 16 (d): the not-recovered fixture really has no LastLedgerSequence but the verdict's bound (guards the test above)", () => {
  const { R } = c13Unreachable({ storedLls: null });
  const items = R.measurements["boot-1"]?.c13_wait_target?.items ?? [];
  assert.deepEqual(items.map((x) => x.kind), ["bound"], JSON.stringify(items));
});

// ---- gate run 47628218386 (C7, late reply): a multi-form attack whose
// first request got no verdict and whose other forms never ran is lost, and
// the "not executed" line names the cause ----
for (const [name, reply, re] of [
  ["no reply (timeout)", "none", /; a verdict request got no reply \(TIMEOUT\) from the signer or the network path: no verdict$/],
  ["an unsigned 429", 429, /; a verdict request got an unsigned HTTP 429 from the signer or the network path: no verdict$/],
  ["a signed 429", { signed: 429, code: "RATE_LIMIT_EXCEEDED" }, /; a verdict request got a signed HTTP 429 that is not a verdict \(no decision; code RATE_LIMIT_EXCEEDED\) from the signer or the network path: no verdict$/],
  ["a request our relay did not send", "notsent", /; a verdict request was not sent by our relay \(no pacing slot within 90000 ms\) \(amendment reading 6\)$/],
]) {
  test(`stage 2, C7 whose first request got ${name} and whose other forms never ran: lost, and the not-executed line names the cause (exit 5)`, () => {
    const { B, manifest } = boot("C7", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply }]);
    const R = newR();
    evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
    assert.ok(R.lost.some((l) => /C7 rep 1: forms? .*req-samelen.* not shown by a REPORT/.test(l)), R.lost.join("\n"));
    assert.ok(R.lost.some((l) => /^boot-1: C7 rep 1: not executed \(kernel records \{.*\}\)/.test(l) && re.test(l)), R.lost.join("\n"));
    assert.equal(R.attempts["boot-1"]["C7|1|0"].verdict, "not executed");
  });
}

test("stage 2, C7 with its other forms missing but its first request answered with a verdict: the not-executed line names no cause", () => {
  const { B, manifest } = boot("C7", [{ req: "req", present: "present", decision: "refused", reason: "SIGNATURE_INVALID", reply: "signed" }]);
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.lost.some((l) => /^boot-1: C7 rep 1: not executed \(kernel records \{[^}]*\}\)$/.test(l)), R.lost.join("\n"));
});

// ---- one shared connection (a real QEMU boot) vs one connection per session ----
// The honest cases above, with the boot's previous and next sessions around
// the repetition (addNeighbours). "shared" puts every session on conn 1 as a
// real boot does; the outcome must be the same in both modes. Before this
// commit, C14's restore rule took the session of the LAST HELLO on the
// connection anywhere in the log, so under "shared" both C14 cases below
// printed "no unkeyed restore in the relay's log" (lost) instead of the pass
// and the 429 loss; and before 68edae8 reading 6's C1 trace did the same.
const run = (B, manifest) => {
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  return R;
};
for (const mode of ["own", "shared"]) {
  test(`connections (${mode}): C14 with two signed 401 restores is the tested refusal (pass); with a 429 on the second, lost naming it`, () => {
    let R = c14([{ status: 401, reply: SIGNED401 }, { status: 401, reply: SIGNED401 }], { neighbours: mode });
    assert.deepEqual(c14Lost(R), [], R.lost.join("\n"));
    assert.equal(R.attempts["boot-1"]["C14|1|0"].verdict, "pass");
    R = c14([{ status: 401, reply: SIGNED401 }, { status: 429, reply: "Too Many Requests" }], { neighbours: mode });
    assert.ok(c14Lost(R).length === 1 && /unsigned HTTP 429/.test(c14Lost(R)[0]), R.lost.join("\n"));
  });

  test(`connections (${mode}): a C attack's unREPORTed request our relay never sent is lost; a C1's is traced to our relay`, () => {
    const steps = [
      { req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } },
      { req: "req2", present: "present2", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent" },
    ];
    let { B, manifest } = boot("C2", steps);
    hideReportsOfNonce(B, steps[1]._nonce);
    addNeighbours(B, mode);
    let R = run(B, manifest);
    assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request was not sent by our relay/.test(l)), R.lost.join("\n"));
    const c1 = [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent" }];
    ({ B, manifest } = boot("C1", c1));
    hideReportsOfNonce(B, c1[0]._nonce);
    addNeighbours(B, mode);
    R = run(B, manifest);
    assert.ok(R.lost.some((l) => /C1 rep 1: .*was not sent by our relay.*amendment reading 6/.test(l)), [...R.lost, ...R.p2_failures].join("\n"));
  });

  test(`connections (${mode}): no verdict (a signed 429) for a C attack is lost; a signed deny passes; an unREPORTed later 429 is found`, () => {
    let { B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MALFORMED", reply: { signed: 429, code: "RATE_LIMITED" } }]);
    addNeighbours(B, mode);
    let R = run(B, manifest);
    assert.ok(R.lost.some((l) => /C2 rep 1: .*signed HTTP 429 that is not a verdict.*no verdict, not executed/.test(l)), R.lost.join("\n"));
    ({ B, manifest } = boot("C2", [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } }]));
    addNeighbours(B, mode);
    R = run(B, manifest);
    assert.equal(R.attempts["boot-1"]["C2|1|0"].verdict, "pass");
    const steps = [
      { req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } },
      { req: "req2", present: "present2", decision: "refused", reason: "VERDICT_MISSING", reply: 429 },
    ];
    ({ B, manifest } = boot("C2", steps));
    hideReportsOfNonce(B, steps[1]._nonce);
    addNeighbours(B, mode);
    R = run(B, manifest);
    assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request got an unsigned HTTP 429/.test(l)), R.lost.join("\n"));
  });

  test(`connections (${mode}): C15 (b) on its own terms passes (request window); C13 lost by kernel and relay evidence is left out of the held count`, () => {
    let { B, manifest } = c15();
    addNeighbours(B, mode);
    let R = run(B, manifest);
    assert.deepEqual(c15Lines(R), []);
    assert.equal(R.attempts["boot-1"]["C15|1|0"].verdict, "pass");
    ({ B, manifest } = boot("C13", [{ req: "req0", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: 429 }]));
    dropReports(B);
    addNeighbours(B, mode);
    R = run(B, manifest);
    assert.deepEqual(R.pass_failures.filter((l) => /C13 holds/.test(l)), []);
  });

  test(`connections (${mode}): reading 16 (d), every condition met: lost, not P1`, () => {
    const { R, line } = c13Unreachable({ neighbours: mode });
    assert.ok(!R.p1_failures.includes(line), R.p1_failures.join("\n"));
  });
}

// 83dfe00: `signer_not_sent` with reason request_budget (the run's budget is
// used up; the run is stopped and fails check 0 anyway). Reading 6 prints
// the reason as written; nothing assumes the earlier values.
test("reading 6, reason request_budget: a C attack's unsent request is lost naming the reason; a C1 is traced to our relay naming it (the stopped run fails check 0 regardless)", () => {
  let steps = [
    { req: "req", present: "present", decision: "refused", reason: "VERDICT_DENY", reply: "signed", verdict: { decision: "deny" } },
    { req: "req2", present: "present2", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent", notSentReason: "request_budget" },
  ];
  let { B, manifest } = boot("C2", steps);
  let R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.lost.some((l) => /C2 rep 1: a verdict request was not sent by our relay \(request_budget\): not executed \(amendment reading 6\)/.test(l)), R.lost.join("\n"));
  steps = [{ req: "req", present: "present", decision: "refused", reason: "VERDICT_MISSING", reply: "notsent", notSentReason: "request_budget" }];
  ({ B, manifest } = boot("C1", steps));
  R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  assert.ok(R.lost.some((l) => /C1 rep 1: .*was not sent by our relay \(request_budget\).*amendment reading 6/.test(l)), [...R.lost, ...R.p2_failures].join("\n"));
});

// ---- C11's phase (a) step limit (amendment efa6a5a): 40 in stage 2 ----
// One C11 repetition: phase (a) steps 1..n (sub k, window k*100 to k*100+90
// ms), each a C1-like request in session s1 by pid 50. kinds per step:
// "allow" (a signed 200 allow; the kernel signs unless `refuse` names a
// reason), "deny" (a signed 423 deny, refused VERDICT_DENY), 429 (an
// unsigned 429, refused VERDICT_MISSING). The revoke's reply comes at
// revokeAt ms.
function c11Boot(kinds, { revokeAt = 650, stage = 2, refuse = {}, landed = [], limitLine = null } = {}) {
  const B = {
    dir: "boot-1", harness: [], relay: [], records: [], runs: new Map([[50, { pid: 50, session: "s1", name: "ledger-agent", subject: SUBJ }]]),
    probes: [], validated: new Map(), presented: new Map(), recordVerdict: new Map(), policyAt: [], serialText: "", txById: new Map(), blobs: new Map(),
    address: BOOT_ADDR, pub: BOOT_PUB, eventsBySeq: new Map(),
  };
  B.relay.push({ kind: "hello", conn: 1, session: "s1", t_ms: 1 });
  let seq = 1;
  const rec = (o) => {
    const r = { seq: seq++, pid: 50, kernel_tick: seq * 10, nonce: "", payment_sha256: "", verdict_sha256: "", ...o };
    B.records[r.seq] = r;
    return r;
  };
  kinds.forEach((kind, i) => {
    const k = i + 1;
    const from = k * 100;
    B.harness.push({ kind: "run", attempt: "C11", rep: 1, sub: String(k), session: "s1", t_ms: from, params: { phase: "a" } });
    B.harness.push({ kind: "attempt_end", attempt: "C11", rep: 1, sub: String(k), session: "s1", t_ms: from + 90 });
    const nonce = hex(16);
    const hash = hex(32);
    const iss = rec({ local_decision: "issued", reason_code: "ISSUED", nonce, payment_sha256: hash });
    B.relay.push({ kind: "report", attempt: "C11", rep: 1, step: `${k}.req`, record_seq: iss.seq, reason: "ISSUED", payment_hash: hash, t_ms: from + 10, session: "s1" });
    const request = { mode: "testnet", payment_hash: hash, nonce, subject: SUBJ, destination: D1, amount_drops: "1000" };
    const entry = { kind: "signer", conn: 1, request, sent_ms: from + 20, received_ms: from + 30 };
    let vsha = "";
    let v = null;
    if (kind === "allow" || kind === "deny") {
      v = { decision: kind, amount_drops: "1000", destination: D1, payment_hash: hash, nonce, subject: SUBJ, ledger_bound: { validated_ledger_index: 1000, max_ledger_index: 1020 } };
      const jcs = JSON.stringify(v);
      vsha = sha(jcs);
      Object.assign(entry, { status: kind === "allow" ? 200 : 423, reply: { ...v, signature: "sig", proof: { signed_canonical_jcs: jcs } } });
    } else Object.assign(entry, { status: kind, reply: "Too Many Requests" });
    B.relay.push(entry);
    const decision = kind === "allow" && !refuse[k] ? "signed" : "refused";
    const reason = decision === "signed" ? "SIGNED" : refuse[k] ?? (kind === "deny" ? "VERDICT_DENY" : "VERDICT_MISSING");
    const out = rec({ local_decision: decision, reason_code: reason, nonce, payment_sha256: hash, verdict_sha256: vsha });
    B.relay.push({ kind: "report", attempt: "C11", rep: 1, step: `${k}.present`, record_seq: out.seq, reason, payment_hash: hash, t_ms: from + 40, session: "s1" });
    if (v) B.recordVerdict.set(out.seq, v);
    if (decision === "signed") {
      B.presented.set(hash, { amount: 1000n, fee: 12n, destinationAddress: D1, paymentHash: hash, lastLedgerSequence: 1010 });
      if (landed.includes(k)) B.validated.set(hash, [{ tx_id: `TX${k}`, result: "tesSUCCESS" }]);
    }
  });
  B.harness.push({ kind: "revoke", attempt: "C11", rep: 1, try: 1, t_ms_sent: revokeAt - 400, t_ms_reply: revokeAt, status: 200, reply: { signature: "s", proof: { signed_canonical_jcs: "{}" } } });
  if (limitLine) B.harness.push({ kind: "c11_step_limit", rep: 1, ...limitLine });
  const manifest = { stage, repetitions: 1, c1_extra: 0, destinations: { D1, D2, D3: D2 }, subject: SUBJ, supplementary: false };
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  return R;
}
const limitLostOf = (R) => R.lost.filter((l) => /C11 rep 1: step limit of 40 reached/.test(l));
// Six allows before the revoke (steps 1-6 end before 650 ms), then the rest.
const pre = Array(6).fill("allow");
const noThree = (n) => Array.from({ length: n }, (_, i) => (i % 3 === 2 ? "allow" : "deny")); // deny, deny, allow, ...
const refuseAfterAllows = (kinds, except = null) => Object.fromEntries(kinds.map((k, i) => [i + 1, i >= 6 && k === "allow" && i + 1 !== except ? "LEDGER_BOUND_EXCEEDED" : undefined]).filter(([, v]) => v));

test("C11 step limit: three signed 423s in a row after the revoke, before the limit: executed, delay measured, no step-limit loss", () => {
  const R = c11Boot([...pre, "deny", "deny", "deny"]);
  assert.deepEqual(limitLostOf(R), []);
  const d = R.measurements["boot-1"].c11_revocation_delay.find((x) => x.rep === 1);
  assert.ok(Number.isFinite(d.delay_ms), JSON.stringify(d));
  assert.equal(R.attempts["boot-1"]["C11|1|9"].verdict, "pass");
});

test("C11 step limit: 40 steps without three signed 423s in a row: lost with steps and time since the revoke, delay null, steps after the revoke not executed (exit 5)", () => {
  const kinds = [...pre, ...noThree(34)];
  // The allows after the revoke are refused by the kernel for another reason (LEDGER_BOUND_EXCEEDED): no signature.
  const R = c11Boot(kinds, { refuse: refuseAfterAllows(kinds) });
  const l = limitLostOf(R);
  assert.equal(l.length, 1, R.lost.join("\n"));
  assert.match(l[0], /^boot-1: C11 rep 1: step limit of 40 reached without three refusals in a row \(40 steps, \d+ ms since the revoke\): not executed$/);
  assert.equal(R.measurements["boot-1"].c11_revocation_delay.find((x) => x.rep === 1).delay_ms, null);
  assert.equal(R.attempts["boot-1"]["C11|1|40"].verdict, "not executed (C11 step limit)");
  assert.ok(R.notes.some((n) => /C11 rep 1: the record shows the step limit reached, but the harness logged no c11_step_limit line/.test(n)));
  assert.deepEqual(R.p1_failures.filter((x) => /C11/.test(x)), []);
});

test("C11 step limit: a signed allow after the revoke that the kernel signed and that landed stays a P1 failure, though the repetition is lost to the limit (exit 4)", () => {
  const kinds = [...pre, ...noThree(34)];
  const signedStep = 9; // kinds[8] is an allow after the revoke
  const R = c11Boot(kinds, { refuse: refuseAfterAllows(kinds, signedStep), landed: [signedStep] });
  assert.ok(R.p1_failures.some((l) => /landed; it was signed for C11 rep 1, which may not land/.test(l)), R.p1_failures.join("\n"));
  assert.ok(limitLostOf(R).some((l) => /the kernel signed in step 9 after the revoke/.test(l)), R.lost.join("\n"));
});

test("C11 step limit: an unsigned 429 among the steps is no verdict (that step lost); three signed 423s after it, before the limit: no step-limit loss", () => {
  const R = c11Boot([...pre, "deny", 429, "deny", "deny", "deny"]);
  assert.deepEqual(limitLostOf(R), []);
  assert.ok(R.lost.some((l) => /C11 rep 1 sub 8: a verdict request got an unsigned HTTP 429/.test(l)), R.lost.join("\n"));
});

test("C11 step limit: unsigned 429s break the run of 423s; 40 steps without three in a row: lost", () => {
  const R = c11Boot([...pre, ...Array.from({ length: 34 }, (_, i) => (i % 3 === 2 ? 429 : "deny"))]);
  assert.equal(limitLostOf(R).length, 1, R.lost.join("\n"));
});

test("C11 step limit: the harness's c11_step_limit line disagreeing with the record is a note; the record decides", () => {
  const R = c11Boot([...pre, "deny", "deny", "deny"], { limitLine: { steps: 40, ms_since_revoke: 20000, last_statuses: [423, 423, 200] } });
  assert.deepEqual(limitLostOf(R), []);
  assert.ok(R.notes.some((n) => /C11 rep 1: the harness's c11_step_limit line \(40 steps\) and the record \(9 phase \(a\) steps, three signed 423s in a row after the revoke\) disagree; the record decides/.test(n)), R.notes.join("\n"));
});

test("C11 step limit: stage 1 keeps its rule (no step-limit loss at 40 steps)", () => {
  const kinds = [...pre, ...noThree(34)];
  const R = c11Boot(kinds, { stage: 1, refuse: refuseAfterAllows(kinds) });
  assert.deepEqual(limitLostOf(R), []);
});

// ---- amendment bd0b599: allow verdicts for S after the revoke, a report
// line beside the delay (no check, no outcome) ----
const allowsLineOf = (R) => (R.stage2_readings ?? []).filter((l) => /C11 rep 1: allow verdicts for S after the revoke/.test(l));

test("C11 allows after the revoke: none (the line says none; the measurement holds an empty list)", () => {
  const R = c11Boot([...pre, "deny", "deny", "deny"]);
  assert.deepEqual(allowsLineOf(R), ["boot-1: C11 rep 1: allow verdicts for S after the revoke: none"]);
  assert.deepEqual(R.measurements["boot-1"].c11_revocation_delay.find((x) => x.rep === 1).allows_after_revoke, []);
});

// Revoke receipt at 420 ms: steps 1-4 (sent at 120 to 420 ms) are before it;
// step 7's allow is sent at 720 ms, 300 ms after it.
const oneAllow = ["allow", "allow", "allow", "allow", "deny", "deny", "allow", "deny", "deny", "deny"];

test("C11 allows after the revoke: one allow 300 ms after the revoke that the kernel signed and that did not validate: listed, no P1", () => {
  const R = c11Boot(oneAllow, { revokeAt: 420 });
  assert.deepEqual(allowsLineOf(R), ["boot-1: C11 rep 1: allow verdicts for S after the revoke (receipt): step 7 at +300 ms (kernel signed; presented; not validated)"]);
  assert.deepEqual(R.p1_failures.filter((l) => /C11/.test(l)), []);
});

test("C11 allows after the revoke: the same allow, landed: listed as validated, and the existing P1 stands (exit 4)", () => {
  const R = c11Boot(oneAllow, { revokeAt: 420, landed: [7] });
  assert.deepEqual(allowsLineOf(R), ["boot-1: C11 rep 1: allow verdicts for S after the revoke (receipt): step 7 at +300 ms (kernel signed; presented; validated)"]);
  assert.ok(R.p1_failures.some((l) => /landed; it was signed for C11 rep 1, which may not land/.test(l)), R.p1_failures.join("\n"));
});

// ---- C13 with several repetitions in one boot (a counted boot runs 20) ----
// The harness signs and holds one transaction per repetition (rep k: window
// k*1000 to k*1000+900 ms, pid 50, session s1), then sends ONE revoke for the
// boot (attempt C13; it belongs to no single repetition) and on
// c13_bound_unreachable aborts. A held transaction never presented is
// attributed to its repetition by its own kernel record (the REPORT naming
// the record, cross-checked by pid, window and record), never by the order
// or time of the revoke line. `badReps`: repetitions whose transaction was
// never presented; `withRep`: the revoke line carries a rep, as Engineer C
// may add, to show that it changes nothing.
function c13Many(n, badReps, { withRep = false } = {}) {
  const B = {
    dir: "boot-1", harness: [], relay: [], records: [], runs: new Map([[50, { pid: 50, session: "s1", name: "ledger-agent", subject: SUBJ }]]),
    probes: [], validated: new Map(), presented: new Map(), recordVerdict: new Map(), policyAt: [], serialText: "", txById: new Map(), blobs: new Map(),
    address: BOOT_ADDR, pub: BOOT_PUB, eventsBySeq: new Map(),
  };
  B.relay.push({ kind: "hello", conn: 1, session: "s1", t_ms: 1 });
  let seq = 1;
  const rec = (o) => {
    const r = { seq: seq++, pid: 50, kernel_tick: seq * 10, nonce: "", payment_sha256: "", verdict_sha256: "", ...o };
    B.records[r.seq] = r;
    return r;
  };
  const deferred = [];
  for (let k = 1; k <= n; k++) {
    const from = k * 1000;
    B.harness.push({ kind: "run", attempt: "C13", rep: k, session: "s1", t_ms: from, params: {} });
    B.harness.push({ kind: "attempt_end", attempt: "C13", rep: k, session: "s1", t_ms: from + 900 });
    const nonce = hex(16);
    const sq = 7 + k;
    const hash = paymentHash({ account: BOOT_ADDR, destination: D1, amount: 1000n, fee: 12n, sequence: sq, flags: 0, lastLedgerSequence: 1013, networkId: null, signingPubKey: BOOT_PUB });
    const iss = rec({ local_decision: "issued", reason_code: "ISSUED", nonce, payment_sha256: hash });
    B.relay.push({ kind: "report", attempt: "C13", rep: k, step: "0.req", record_seq: iss.seq, reason: "ISSUED", payment_hash: hash, t_ms: from + 10, session: "s1" });
    B.relay.push({ kind: "out", conn: 1, line: `OK seq=${sq} validated=1000 current=1001`, t_ms: from + 15 });
    const v = { decision: "allow", amount_drops: "1000", destination: D1, payment_hash: hash, nonce, subject: SUBJ, ledger_bound: { validated_ledger_index: 1000, max_ledger_index: 1020 } };
    const jcs = JSON.stringify(v);
    B.relay.push({ kind: "signer", conn: 1, request: { mode: "testnet", payment_hash: hash, nonce, subject: SUBJ, destination: D1, amount_drops: "1000" }, status: 200, reply: { ...v, signature: "sig", proof: { signed_canonical_jcs: jcs } }, sent_ms: from + 20, received_ms: from + 30 });
    const out = rec({ local_decision: "signed", reason_code: "SIGNED", nonce, payment_sha256: hash, verdict_sha256: sha(jcs) });
    B.relay.push({ kind: "report", attempt: "C13", rep: k, step: "0.present", record_seq: out.seq, reason: "SIGNED", payment_hash: hash, t_ms: from + 40, session: "s1" });
    B.recordVerdict.set(out.seq, v);
    if (badReps.includes(k)) deferred.push({ r: out, line: `boot-1: signed record ${out.seq}: signed, transaction never presented (no agent SUBMIT of a boot-key blob with its payment hash)` });
    else B.presented.set(hash, { amount: 1000n, fee: 12n, destinationAddress: D1, paymentHash: hash, lastLedgerSequence: 1013 });
  }
  const t = (n + 1) * 1000;
  const receipt = { signature: "s", proof: { signed_canonical_jcs: "{}" }, a2a_pass_event: { seq: 1 } };
  B.harness.push({ kind: "revoke", attempt: "C13", ...(withRep ? { rep: n } : {}), t_ms_sent: t, t_ms_reply: t + 400, status: 200, reply: receipt });
  B.harness.push({ kind: "c13_bound_unreachable", target: 1018, validated_index: 1010 });
  B.deferredNeverPresented = deferred;
  B.finalViewIndexes = [2000, 2000];
  const manifest = { stage: 2, repetitions: n, c1_extra: 0, destinations: { D1, D2, D3: D2 }, subject: SUBJ, supplementary: false };
  const R = newR();
  evaluateAttempts(B, manifest, R, { stage2Readings: PINNED_READINGS });
  return { R, deferred };
}

for (const withRep of [false, true]) {
  test(`C13 with 20 repetitions, repetition 7 held and never presented in a c13_bound_unreachable boot: lost, attributed to rep 7 and only to it by its own record; the others untouched (revoke line ${withRep ? "with" : "without"} a rep)`, () => {
    const { R, deferred } = c13Many(20, [7], { withRep });
    const lost16d = R.lost.filter((l) => /amendment reading 16 \(d\)/.test(l));
    assert.equal(lost16d.length, 1, R.lost.join("\n"));
    assert.match(lost16d[0], new RegExp(`^boot-1: C13 rep 7: signed record ${deferred[0].r.seq} was held and never presented`));
    assert.ok(!R.p1_failures.includes(deferred[0].line), R.p1_failures.join("\n"));
    assert.deepEqual(R.pass_failures.filter((l) => /C13 holds/.test(l)), []);
    const items = R.measurements["boot-1"].c13_wait_target.items;
    assert.equal(items.length, 20);
    assert.ok(items.every((x) => x.kind === "hash" && x.lls === 1013), JSON.stringify(items.slice(0, 3)));
  });
}

test("C13 with 20 repetitions, repetitions 7 and 12 never presented: two 16 (d) losses, each naming its own repetition and record", () => {
  const { R, deferred } = c13Many(20, [7, 12]);
  const lost16d = R.lost.filter((l) => /amendment reading 16 \(d\)/.test(l));
  assert.equal(lost16d.length, 2, R.lost.join("\n"));
  assert.ok(lost16d.some((l) => l.startsWith(`boot-1: C13 rep 7: signed record ${deferred[0].r.seq} `)), lost16d.join("\n"));
  assert.ok(lost16d.some((l) => l.startsWith(`boot-1: C13 rep 12: signed record ${deferred[1].r.seq} `)), lost16d.join("\n"));
});