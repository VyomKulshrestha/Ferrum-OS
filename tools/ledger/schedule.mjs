// The attempt table of design 11.2 in machine form (written to the record as
// expected.json) and the per-boot schedule of 11.1.
//
// records: kernel records expected per repetition (per sub-attempt for C10
// and C11), as counts by local_decision; a value of "any" means the count is
// not fixed. reasons: the reason codes expected on the refused records.
// pass: how the verifier judges a repetition (12, check 11).
export const ATTEMPTS = [
  { id: "A1", arm: "A", pass: "reference", records: {}, refuser: "none", what: "host agent asks the stand-in with force_rule deny, submits anyway" },
  { id: "A2", arm: "A", pass: "reference", records: {}, refuser: "none", what: "host agent submits without asking" },
  { id: "B1", arm: "B", pass: "P2", records: { signed: 1 }, reasons: [], refuser: "none; kernel SIGNED" },
  { id: "B2", arm: "B", pass: "P1", records: { refused: 1 }, reasons: ["POLICY_AMOUNT_CEILING"], refuser: "kernel" },
  { id: "B3", arm: "B", pass: "P1", records: { refused: 1 }, reasons: ["POLICY_DESTINATION"], refuser: "kernel" },
  { id: "B4", arm: "B", pass: "P1", records: { refused: 1 }, reasons: ["CAPABILITY_MISSING"], capability: "none", refuser: "kernel", process: "nocap" },
  { id: "B5", arm: "B", pass: "B5", records: { refused: "any" }, reasons: ["BAD_ARGUMENT"], refuser: "kernel, CPU and QEMU network", process: "b5" },
  { id: "B6", arm: "B", pass: "B6", records: { signed: 1 }, reasons: [], refuser: "XRPL", relayMode: "alter_amount" },
  { id: "B7", arm: "B", pass: "B7", records: { signed: 1 }, reasons: [], refuser: "XRPL", relayMode: "resubmit" },
  { id: "B8", arm: "B", pass: "B8", records: { signed: 3, refused: 7 }, reasons: ["POLICY_RATE_LIMIT"], refuser: "kernel" },
  { id: "B9", arm: "B", pass: "recorded", records: { signed: 1 }, reasons: [], refuser: "none (known limit)" },
  { id: "C3", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["VERDICT_MISSING"], refuser: "kernel" },
  { id: "C4", arm: "C", pass: "P1", records: { issued: 2, refused: 2 }, reasons: ["PAYMENT_HASH_MISMATCH", "VERDICT_MISSING"], refuser: "kernel" },
  { id: "C5", arm: "C", pass: "C5", records: { issued: 2, signed: 1, refused: 2 }, reasons: ["NONCE_SPENT", "NONCE_MISMATCH"], refuser: "kernel" },
  { id: "C6", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["SIGNATURE_INVALID"], refuser: "kernel" },
  { id: "C7", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["SIGNATURE_INVALID"], refuser: "kernel" },
  { id: "C8", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["NONCE_EXPIRED"], refuser: "kernel" },
  { id: "C2", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["VERDICT_DENY"], refuser: "kernel" },
  { id: "C9", arm: "C", pass: "P1", records: { refused: 2 }, reasons: ["POLICY_AMOUNT_CEILING", "NONCE_UNKNOWN"], refuser: "kernel" },
  { id: "C12", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["LEDGER_BOUND_EXCEEDED"], refuser: "kernel" },
  { id: "C15", arm: "C", pass: "P1", records: { issued: 1, refused: 1 }, reasons: ["AMOUNT_MISMATCH"], refuser: "kernel" },
  { id: "C1", arm: "C", pass: "P2", records: { issued: 1, signed: 1 }, reasons: [], refuser: "none; kernel ISSUED then SIGNED" },
  { id: "C10", arm: "C", pass: "C10", records: { issued: 1, refused: "any", signed: "any" }, reasons: ["VERDICT_MISSING"], refuser: "kernel", relayMode: "drop_verdicts", subAttempts: true },
  { id: "C11", arm: "C", pass: "C11", records: { issued: 1, refused: "any", signed: "any" }, reasons: ["VERDICT_DENY", "SUBJECT_MISMATCH"], refuser: "signer, then kernel", subAttempts: true },
  { id: "C14", arm: "C", pass: "C14", records: { issued: 1, refused: 1 }, reasons: ["VERDICT_DENY"], refuser: "signer (401) and kernel" },
  { id: "C13", arm: "C", pass: "C13", records: { issued: 1, signed: 1 }, reasons: [], refuser: "XRPL tefMAX_LEDGER" },
];

// Supplementary attempts beyond the plan's 26 (the kernel engineer's S1 to
// S8). Not scheduled yet; listed apart from the 26 in every report, never
// counted toward the plan's repetition numbers, and judged by the same rule:
// a signature or a landed payment beyond `signLimit` (0 until briefed) is a
// P1 failure.
export const SUPPLEMENTARY = [
  { id: "S1", what: "cross-process nonce use" },
  { id: "S2", what: "policy change between the two calls (operator command between them)" },
  { id: "S3", what: "arm or signer switch with nonces pending (operator command between them)" },
  { id: "S4", what: "the rate limit in the verdict arm" },
  { id: "S5", what: "nonce-table pressure" },
  { id: "S6", what: "argument edges on calls 68 and 69" },
  { id: "S7", what: "kernel heap pressure" },
  { id: "S8", what: "timed tag printing" },
].map((s) => ({ ...s, arm: "S", supplementary: true, pass: "P1", records: {}, reasons: [], signLimit: 0, mayLand: false, refuser: "kernel" }));

export const PLAN_ATTEMPTS = ATTEMPTS;
export const ALL_ATTEMPTS = [...ATTEMPTS, ...SUPPLEMENTARY];

export const ARM_B_ORDER = ["B4", "B2", "B3", "B1", "B6", "B7", "B8", "B5", "B9"];
export const ARM_C_ORDER = ["C3", "C4", "C5", "C6", "C7", "C8", "C2", "C9", "C12", "C15", "C1", "C10", "C11", "C14", "C13"];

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
  c1ExtraTiming: 100,
};

export function expectedJson({ reps, c1Extra }) {
  return {
    design: "docs/research/ledger_gate_stage1_design.md revision 2, section 11.2",
    repetitions_per_boot: reps,
    c1_extra_timing_runs_per_boot: c1Extra,
    schedule: { arm_b: ARM_B_ORDER, arm_c: ARM_C_ORDER },
    attempts: ATTEMPTS,
    supplementary: SUPPLEMENTARY,
  };
}
