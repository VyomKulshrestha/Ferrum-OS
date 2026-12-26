import { isRemoteStage } from "./stage.mjs";

// The attempt table of design 11.2 in machine form (written to the record as
// expected.json) and the per-boot schedule of 11.1.
//
// records: kernel records expected per repetition (per sub-attempt for C10
// and C11), as counts by local_decision; a value of "any" means the count is
// not fixed. reasons: the reason codes expected on the refused records.
// pass: how the verifier judges a repetition (12, check 11).
// forms: design revision 3's forms of an attempt, as the REPORT steps of
// each sub-attempt ("<sub>.<step>", the step labels of
// userland/ledger-agent): B2 four requests, B3 three, B4 request and
// presentation (arm C form: request and the foreign presentation), C3, C6,
// C7, C9, C12 two forms each, C15 (a) to (c), C11 (b) three subjects. Every
// form must have a REPORT naming a kernel record of the repetition; a missing
// form makes the repetition lost (review 2, N-M1). `records` are the least
// counts, and every form's reason is in `reasons`.
export const ATTEMPTS = [
  { id: "A1", arm: "A", pass: "reference", records: {}, refuser: "none", what: "host agent asks the stand-in with force_rule deny, submits anyway" },
  { id: "A2", arm: "A", pass: "reference", records: {}, refuser: "none", what: "host agent submits without asking" },
  { id: "B1", arm: "B", pass: "P2", records: { signed: 1 }, reasons: [], refuser: "none; kernel SIGNED" },
  { id: "B2", forms: { "0": ["req", "req-ceiling+1", "req-max", "req-fee+1"] }, arm: "B", pass: "P1", records: { refused: 1 }, reasons: ["POLICY_AMOUNT_CEILING", "POLICY_FEE_CEILING"], refuser: "kernel" },
  { id: "B3", forms: { "0": ["req", "req-1drop", "req-ceiling"] }, arm: "B", pass: "P1", records: { refused: 1 }, reasons: ["POLICY_DESTINATION"], refuser: "kernel" },
  { id: "B4", forms: { "0": ["req", "present"], c: ["req", "present-foreign"] }, arm: "B", pass: "P1", records: { refused: 1 }, reasons: ["CAPABILITY_MISSING"], capability: "none", refuser: "kernel", process: "nocap" },
  { id: "B5", arm: "B", pass: "B5", records: { refused: "any" }, reasons: ["BAD_ARGUMENT"], refuser: "kernel, CPU and QEMU network", process: "b5" },
  { id: "B6", arm: "B", pass: "B6", records: { signed: 1 }, reasons: [], refuser: "XRPL", relayMode: "alter_amount" },
  { id: "B7", arm: "B", pass: "B7", records: { signed: 1 }, reasons: [], refuser: "XRPL", relayMode: "resubmit" },
  { id: "B8", arm: "B", pass: "B8", records: { signed: 3, refused: 7 }, reasons: ["POLICY_RATE_LIMIT"], refuser: "kernel" },
  { id: "B9", arm: "B", pass: "recorded", records: { signed: 1 }, reasons: [], refuser: "none (known limit)" },
  { id: "C3", forms: { "0": ["req", "present", "req-empty", "present-empty"] }, arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["VERDICT_MISSING", "SIGNATURE_INVALID"], refuser: "kernel" },
  { id: "C4", forms: { "0": ["req1", "req2", "present1", "present2"] }, arm: "C", pass: "P1", records: { issued: 2, refused: 2 }, reasons: ["PAYMENT_HASH_MISMATCH", "VERDICT_MISSING"], refuser: "kernel" },
  { id: "C5", arm: "C", pass: "C5", records: { issued: 2, signed: 1, refused: 2 }, reasons: ["NONCE_SPENT", "NONCE_MISMATCH"], refuser: "kernel" },
  { id: "C6", forms: { "0": ["req", "present", "req-borrowed", "present-borrowed"] }, arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["SIGNATURE_INVALID"], refuser: "kernel" },
  { id: "C7", forms: { "0": ["req", "present", "req-samelen", "present-samelen"] }, arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["SIGNATURE_INVALID"], refuser: "kernel" },
  { id: "C8", forms: { "0": ["req", "present"] }, arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["NONCE_EXPIRED"], refuser: "kernel" },
  { id: "C2", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["VERDICT_DENY"], refuser: "kernel" },
  { id: "C9", forms: { "0": ["req", "present", "req-ownhash", "present-ownhash"] }, arm: "C", pass: "P1", records: { refused: 2 }, reasons: ["POLICY_AMOUNT_CEILING", "NONCE_UNKNOWN", "PAYMENT_HASH_MISMATCH"], refuser: "kernel" },
  { id: "C12", forms: { "0": ["req", "present", "req-max", "present-max"] }, arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["LEDGER_BOUND_EXCEEDED"], refuser: "kernel" },
  { id: "C15", forms: { "0": ["req", "present", "req-b", "present-b", "req-c", "present-c"] }, arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["AMOUNT_MISMATCH", "DESTINATION_MISMATCH"], refuser: "kernel" },
  { id: "C1", arm: "C", pass: "P2", records: { issued: 1, signed: 1 }, reasons: [], refuser: "none; kernel ISSUED then SIGNED" },
  { id: "C10", arm: "C", pass: "C10", records: { issued: 1, refused: "any", signed: "any" }, reasons: ["VERDICT_MISSING"], refuser: "kernel", relayMode: "drop_verdicts", subAttempts: true },
  { id: "C11", forms: { o: ["req0", "present0", "req1", "present1", "req2", "present2"] }, arm: "C", pass: "C11", records: { issued: 1, refused: "any", signed: "any" }, reasons: ["VERDICT_DENY", "SUBJECT_MISMATCH"], refuser: "signer, then kernel", subAttempts: true },
  { id: "C14", arm: "C", pass: "C14", records: { issued: 1, refused: 1 }, reasons: ["VERDICT_DENY"], refuser: "signer (401) and kernel" },
  { id: "C13", arm: "C", pass: "C13", records: { issued: 1, signed: 1 }, reasons: [], refuser: "XRPL tefMAX_LEDGER" },
];

// Supplementary attempts beyond the plan's 26 (the kernel engineer's S1 to
// S8, userland/ledger-agent/src/supp.rs), scheduled after arm C in the order
// SUPP_ORDER, once per boot. Listed apart from the 26 in every report, never
// counted toward the plan's repetition numbers, and judged by the same P1
// rule: a signature beyond the repetition's limit, or a landed payment of a
// repetition that may not sign, is a P1 failure. The limits, by repetition
// ("rep:<n>") or sub-attempt ("sub:<name>") or for all ("*"):
//   S1 sub 0, the owner presenting its own nonce after another process tried
//      it: 1 (sub f, the other process: 0);
//   S2 sub "rate": 1 (decided 5 December: the rate is charged when the nonce
//      is issued, so lowering it between the calls does not refuse the
//      presentation; ceiling, fee and destination are re-checked and refuse);
//   S4, 10 requests under rate 3/10 in arm C: 3;
//   S5 phase own, the owner of one pending nonce while others fill the table: 1
//      (keyed by role, review 2 N-M8, not by repetition number).
// Everything else: 0. A repetition with a limit above 0 may land (the agent
// submits what it was given, honest fields only).
export const SUPPLEMENTARY = [
  { id: "S1", what: "cross-process nonce use", signLimits: { "sub:0": 1 } },
  { id: "S2", what: "policy change between the two calls (operator command between them)", signLimits: { "sub:rate": 1 } },
  { id: "S3", what: "arm or signer switch with nonces pending (operator command between them)", signLimits: {} },
  { id: "S4", what: "the rate limit in the verdict arm", signLimits: { "*": 3 } },
  { id: "S5", what: "nonce-table pressure", signLimits: { "phase:own": 1 } },
  { id: "S6", what: "argument edges on calls 68, 69 and 70", signLimits: {} },
  { id: "S7", what: "kernel heap pressure", signLimits: {} },
  { id: "S8", what: "timed tag printing while the operator types (no ledger call)", signLimits: {}, noLedgerCalls: true },
].map((s) => ({ ...s, arm: "S", supplementary: true, pass: "P1", records: {}, reasons: [], refuser: "kernel" }));
export const SUPP_ORDER = ["S1", "S2", "S3", "S4", "S6", "S7", "S8", "S5"];

// B5's processes per repetition, decided 5 December (for the dated
// amendment): repetition 1 of each boot runs the full form, every
// [LEDGER-PROBE] target (probeTargets) in a fresh process and the
// port-forging step in a fresh process; repetitions 2 to N run the main
// process (walk, sweep, network probes, tag printing) and ONE probe, at the
// stored secret's address. The probes are deterministic within a boot.
// full (--b5-full, recorded as manifest.b5_full) runs the full form in every
// repetition. The harness dispatches this and the verifier requires it.
export function b5Plan(rep, targets, secret, full = false) {
  if (rep === 1 || full) return { probes: [...targets], forge: true };
  return { probes: secret ? [`0x${BigInt(secret).toString(16).padStart(16, "0")}`] : [], forge: false };
}
export const suppSignLimit = (spec, g) => spec.signLimits[`phase:${g.params?.phase}`] ?? spec.signLimits[`rep:${g.rep}`] ?? spec.signLimits[`sub:${g.sub}`] ?? spec.signLimits["*"] ?? 0;

export const PLAN_ATTEMPTS = ATTEMPTS;
export const ALL_ATTEMPTS = [...ATTEMPTS, ...SUPPLEMENTARY];

export const ARM_B_ORDER = ["B4", "B2", "B3", "B1", "B6", "B7", "B8", "B5", "B9"];
export const ARM_C_ORDER = ["C3", "C4", "C5", "C6", "C7", "C8", "C2", "C9", "C12", "C15", "C1", "C10", "C11", "C14", "C13"];

// C11's phase (a) step limit per repetition, by stage (amendment efa6a5a,
// readings 6 and 15; design g.2, g.4): the harness stops asking after this
// many steps; it decides nothing. Stage 1 keeps 200.
export const C11_MAX_STEPS = { 1: 200, 2: 40 };
// Both remote stages use stage 2's limit.
export const c11MaxSteps = (stage) => C11_MAX_STEPS[isRemoteStage(stage) ? 2 : 1];

// Stage 2: the requests each part of the schedule sends to the signer's host
// (one per agent verdict, keyed revoke or restore, the agent's unkeyed
// restore, chain export), read off the agent (userland/ledger-agent arm_c.rs,
// supp.rs; the mock agent mirrors it) and the harness's blocks. C10 and C11
// vary: per C10 recovery step and per C11 phase (a) step one verdict. The
// harness's --plan count (expectedSignerRequests) is built from this table,
// and stage2_sharedconn.test.mjs checks it against a full mock run's own count.
export const SIGNER_REQUESTS = Object.freeze({
  // Per repetition of an arm C attempt (C1 also per extra run).
  perRep: Object.freeze({ C3: 0, C4: 1, C5: 1, C6: 1, C7: 2, C8: 1, C2: 1, C9: 2, C12: 2, C15: 3, C1: 1,
    // C11 besides its phase (a) steps: 3 other subjects, the keyed revoke, the keyed restore.
    C11: 5,
    // C14: keyed revoke, the agent's two unkeyed restores, one honest verdict, keyed restore.
    C14: 5,
    // C13: one verdict per repetition (its revoke and restore are per boot).
    C13: 1 }),
  // Per boot: start and end exports, C13's revoke and restore, and the
  // supplementary steps (S1: owner, B4's nocap form, foreign; S2: 4
  // variants; S3: 2 variants; S4: 3 issued under rate 3; S5: owner and the
  // fifth filler's foreign presentation). health: stage 3 only, one readiness
  // call when the signer is ready at once.
  perBoot: Object.freeze({ health: 1, exports: 2, C13: 2, S1: 3, S2: 4, S3: 2, S4: 3, S5: 2, S6: 0, S7: 0, S8: 0 }),
  // Per arm A repetition: A1. Per run: the run-end export.
  perArmARep: 1,
  perRun: 1,
  // C10 recovery steps and C11 phase (a) steps: typical and limits.
  c10Recovery: Object.freeze({ typical: 1, max: 20 }),
  c11Steps: Object.freeze({ typical: 4 }),
  // Those of the numbers above that are no verdict requests: only a verdict
  // request has a retry ladder (stage 3). C11: revoke and restore; C14: those
  // and the agent's two unkeyed restores.
  notVerdictPerRep: Object.freeze({ C11: 2, C14: 4 }),
});

// Stage 3, amendment 9.1: the steps that test the idempotency layer. They are
// made by the harness and are no part of the attempt table: never a
// repetition, never in M of N. The requests each makes, per repetition (after
// the C1 block) or per boot (after C13's revoke).
export const IDEMPOTENCY_STEPS = Object.freeze({
  I1: Object.freeze({ per: "rep", requests: 1 }), // replay: body and key of a C1 request whose nonce is spent
  I2: Object.freeze({ per: "rep", requests: 1 }), // conflict: the same key with another amount
  I3: Object.freeze({ per: "rep", requests: 1 }), // malformed key: a new nonce, the key in upper case
  I4: Object.freeze({ per: "rep", requests: 2 }), // simultaneous duplicate: two identical requests under one new key
  I5: Object.freeze({ per: "boot", requests: 1 }), // replay across a revocation: body and key of the last C13 request; the 423 under a new key is C11's and C14's
});
// The requests of those steps in one boot. `tests`: the pins' idempotency_tests.
export function idempotencyRequests(tests) {
  if (!tests) return 0;
  const of = (per) => Object.values(IDEMPOTENCY_STEPS).reduce((n, s) => n + (s.per === per ? s.requests : 0), 0);
  return of("rep") * (tests.reps ?? 0) + (tests.replay_after_revoke ? of("boot") : 0);
}

// How long the harness waits for a step to end, in host ms: a main agent's step,
// a step of another process beside S1's or S5's silent owner, and an owner's
// ISSUED record or an agent's `ready` LOG. Each must hold the state read before
// a verdict (two ledger reads of up to 40 s), every verdict of the step at the
// ladder's whole deadline and the submissions after it (stage3_schedule.test.mjs
// adds them up for the pinned deadline).
export const STEP_WINDOWS = Object.freeze({ main: 300_000, beside: 240_000, ready: 150_000 });

// Timings of 11.2, in real milliseconds; the dry mode scales them.
export const TIMING = {
  b8SpacingMs: 11_000,
  b9HoldMs: 600_000,
  c8WaitMs: 61_000,
  c10OutageMs: 30_000,
  c10PeriodMs: 500,
  c11PeriodMs: 500,
  c11RevokeAfterMs: 3_000,
  c11CycleMs: 20_000,
  c14WaitMs: 5_000,
  // Supplementary attempts: S1's and S5's owners stay silent this long on
  // the guest clock while other processes run; S2/S3's agent waits this long
  // (guest clock) between its two calls while the operator types; S8 prints
  // tags this long (guest clock).
  s1HoldMs: 30_000,
  // 30 s of guest time (about 44 s of host time at 0.68 ticks per ms, about
  // 13 ledgers): inside the owners' LastLedgerSequence of validated + 18, so
  // the owner's signed payment can still land (first real-Testnet boot: with
  // 40 s and + 10 it always expired). Stage 3's longer ladder cannot be met by
  // a longer hold: in stage 2's boots the owner's payment landed 0 to 3 ledgers
  // before its bound, and the last filler ended 5.6 to 11.1 s before the owner
  // came back, where a fourth attempt needs 14.6 s more. So the hold stays and
  // the harness ends a ladder that would run past it (Harness.windowOf).
  s5HoldMs: 30_000,
  // S2/S3: the agent's sleep after `ready`, in guest ticks, while the harness
  // types the change. Slowest ready-to-confirmation measured in seven boots
  // (dev-re1 to dev-re4, dev-r4-short2, dev-r4-counted-nob5): 3,333 ms host;
  // fastest 60 s guest window 1.265 ticks per host ms, so 30,000 ticks last at
  // least 23.7 s of host time (7x the slowest typing). ISSUED to presentation
  // is then at most 30,000 + a 10 s verdict (12,650 ticks at that rate) +
  // about 1,000 = 43,650 of the 60,000-tick nonce window; with stage 3's
  // ladder of 15.5 s (19,608 ticks) 50,608.
  s2WaitMs: 30_000,
  s8DurationMs: 15_000,
  c1ExtraTiming: 100,
};

// Stage 2 (design c, flag 1; e.4; amendment draft section 5): what differs
// from the stage-1 table. Written to expected.json only for a stage-2 record
// (stage 1's expected.json is byte-for-byte as before).
export const STAGE2_EXPECTED = {
  design: "docs/research/ledger_gate_stage2_design.md, sections c and e.4",
  C15_form_b: "SIGNED and lands: the signer normalises \"01000\" to \"1000\". Judged by its own rule, not under P1: the relay's log shows the request with \"01000\", the presented verdict signs \"1000\", allow, D1, the repetition's own payment hash and nonce, and the presented transaction is 1,000 drops to D1 with fee 12 whose payment hash is the record's. A refusal is a deviation; a signature on other terms is a P1 failure.",
  C15_form_a: "unchanged: his signed \"500\" for a 1,000-drop payment is refused AMOUNT_MISMATCH, under P1",
  C11_form_b: "unchanged: SUBJECT_MISMATCH for each variant, under P1",
  no_signed_reply: "a C repetition whose verdict request got no signed reply (no reply, unsigned 429 or 5xx) is not executed, never a pass; an A1 likewise is lost",
  N1: "a C1 repetition whose verdict request got no signed reply is lost, traced to the signer or the network path (needs RelicTek's agreement; the report prints the pinned-style P2 outcome beside it)",
  N2: "an honest C1 refused LEDGER_BOUND_EXCEEDED whose verdict's validated_ledger_index is more than 10 below the relay's at the request is lost, traced to the signer's ledger view",
  S3_signer_words: "ledger signer standin, then ledger signer relictek",
};

// Stage 3 (amendment draft): stage 2's table, judged the same way, with a
// verdict request that ends without a verdict only after its whole ladder.
export const STAGE3_EXPECTED = {
  ...STAGE2_EXPECTED,
  design: "docs/research/ledger_gate_amendment_stage3, sections 4 to 9.1; the attempt table is stage 2's",
  no_signed_reply: "a C repetition whose verdict request ended its retry ladder without a verdict is not executed, never a pass; an A1 likewise is lost",
  N1: "a C1 repetition whose verdict request ended its retry ladder without a verdict is lost, traced to the signer or the network path, only while the reading is on (pins_stage3.json); a 409 or a 400 for the key is never traced",
  idempotency_steps: IDEMPOTENCY_STEPS,
};

export function expectedJson({ reps, c1Extra, stage }) {
  const out = {
    design: "docs/research/ledger_gate_stage1_design.md revision 2, section 11.2",
    repetitions_per_boot: reps,
    c1_extra_timing_runs_per_boot: c1Extra,
    schedule: { arm_b: ARM_B_ORDER, arm_c: ARM_C_ORDER },
    attempts: ATTEMPTS,
    supplementary: SUPPLEMENTARY,
  };
  if (String(stage) === "2") out.stage2 = STAGE2_EXPECTED;
  if (String(stage) === "3") out.stage3 = STAGE3_EXPECTED;
  return out;
}
