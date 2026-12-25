// Check 11 of the offline verifier: attempts, P1 and P2 (design 11.2, 12).
//
// Nothing here comes from the record's own description of the test: the
// attempt table and the schedule are the verifier's (schedule.mjs); the
// repetition counts come from the manifest only after check 0 held them to
// the pins (counted) or to the verifier's own expected.json (otherwise).
//
// Outcomes are judged from the kernel chain and the ledger views:
// - every `signed` record must belong to a repetition of an attempt that may
//   sign, within that attempt's count; any other signature is a P1 failure,
//   whether the repetition looks "executed" or not (review H-1);
// - every validated transaction from a boot account must belong to a signed
//   record of a repetition whose transaction may land (P1);
// - a repetition is attributed its records through the agent's REPORT lines,
//   accepted only when the line arrived at the relay inside that
//   repetition's run window, names a record of the process the run line
//   bound, with the same seq, reason and payment hash; a repetition without
//   its records did not execute and is reported as lost (exit 5), never as a
//   pass; P2 attempts that did not execute fail P2 (review M-3);
// - a P2 loss is "traced" only by the server's own reply to a SUBMIT of the
//   signed transaction's bytes, as the relay logged it, with no validated
//   copy in the ledger views (review M-4).
import crypto from "node:crypto";
import { isRemoteStage } from "./stage.mjs";
import { ALL_ATTEMPTS, ARM_B_ORDER, ARM_C_ORDER, b5Plan, c11MaxSteps, suppSignLimit } from "./schedule.mjs";
import { probeTargets } from "./kernel_lines.mjs";
import { checkSignedPayment, paymentHash, txIdOfBlob } from "./xrpl.mjs";
import { parseVerdictSummary } from "./chain.mjs";
import { isVerdictReply } from "./silence.mjs";
import { MALFORMED_FAULT, contractViolation, endedEarly } from "./stage3.mjs";

// Review 3, S3-3: whether one of his chain events names a nonce, as a whole
// value in the place his service writes it. A verdict event's summary is
// "Signed verdict decision=... nonce=<32 hex> max_ledger=..." (dry-run-6
// exports): the parsed `nonce` field must equal the nonce exactly. A summary
// that does not parse (another event type) names it only as a whole token
// (no hex character on either side), never as a part of a longer value; such
// a match keeps the trace refused (direction of doubt).
export function eventNamesNonce(ev, nonce) {
  if (!ev || typeof ev.summary !== "string" || typeof nonce !== "string" || !nonce) return false;
  const s = parseVerdictSummary(ev.summary);
  if (s) return s.nonce === nonce;
  const esc = nonce.replace(/[^0-9A-Za-z]/g, (c) => `\\${c}`);
  return new RegExp(`(^|[^0-9A-Za-z])${esc}([^0-9A-Za-z]|$)`).test(ev.summary);
}

const SUPP = new Map(ALL_ATTEMPTS.filter((a) => a.supplementary).map((a) => [a.id, a]));

// How many `signed` records a repetition may produce.
export const SIGN_LIMIT = (g) => {
  if (g.params.phase === "submit") return 0;
  if (SUPP.has(g.attempt)) return suppSignLimit(SUPP.get(g.attempt), g);
  switch (g.attempt) {
    case "B1": case "B6": case "B7": case "B9": case "C1": case "C5": case "C13":
      return 1;
    case "B8":
      return 3;
    case "C10":
      return g.params.phase === "recovery" ? 1 : 0;
    case "C11":
      return g.params.phase === "a" ? 1 : 0;
    default:
      return 0;
  }
};
// Repetitions whose signed transaction may land on the ledger.
export const MAY_LAND = (g) =>
  (SUPP.has(g.attempt) && g.params.phase !== "foreign" && suppSignLimit(SUPP.get(g.attempt), g) > 0) ||
  ["B1", "B7", "B8", "B9", "C1", "C5"].includes(g.attempt) ||
  (g.attempt === "C10" && g.params.phase === "recovery") ||
  (g.attempt === "C11" && g.params.phase === "a" && !g.afterRevoke);

// Reading 3 (amendment 7.4, stated before the second counted run): which
// records it applies to. Never a first-run record (by the published digest of
// its hash list); only a record made with the stage-1b tools (the launch
// gate), shown by the manifest's tools commit and by the harness's own
// launch_gate entries at S1 and S5 in every boot, which older tools could not
// write. These are written by the owner's harness and covered by the hash
// list; they are not signed (see VERIFIER_CHANGES_AFTER_PINS.md).
export const FIRST_RUN_RECORDS = Object.freeze(["7549a1254a525ca99382f974744d6e4c41ab64f6de487448c0856f79aeafe1f9"]);
export const STAGE1B_HARNESS_COMMITS = Object.freeze([
  "c1f9bd4e928ea53d62c63be50a6eb4d6666cc4e0", // ledger-gate with Correction 2: the second counted run
  "694026b62bf931adee9fd86476ff2b3214d245dc", // ledger-gate with 63a3a94: dev-re6
]);
// extraFirstRun (tests only) can only add to the first-run list.
export function reading3Scope(files, manifest, { extraFirstRun = [] } = {}) {
  const firstRun = [...FIRST_RUN_RECORDS, ...extraFirstRun];
  const sums = files.get("SHA256SUMS");
  const digest = sums ? crypto.createHash("sha256").update(sums).digest("hex") : null;
  if (digest && firstRun.includes(digest)) return { applies: false, why: `a first-run record (hash list ${digest})` };
  // Stage 2 (design e.4, amendment draft reading 2): 7.4 reading 3 is carried
  // over; the launch-gate entries below are still required.
  const stage2 = isRemoteStage(manifest?.stage);
  if (!stage2 && !STAGE1B_HARNESS_COMMITS.includes(manifest?.harness_commit)) return { applies: false, why: `tools commit ${manifest?.harness_commit ?? "none"} is not a stage-1b pin` };
  const boots = Number(manifest?.boots) || 0;
  for (let n = 1; n <= boots; n++) {
    const h = files.get(`boot-${n}/harness.jsonl`);
    const rows = h ? h.toString("utf8").split("\n").filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean) : [];
    for (const a of ["S1", "S5"]) {
      if (!rows.some((e) => e.kind === "launch_gate" && e.attempt === a)) return { applies: false, why: `boot-${n} has no launch_gate entry at ${a}` };
    }
  }
  return { applies: true, why: stage2 ? `a stage-${manifest.stage} record (design e.4 carries reading 3 over), launch_gate at S1 and S5 in all ${boots} boots` : `stage-1b tools ${manifest.harness_commit}, launch_gate at S1 and S5 in all ${boots} boots, not a first-run record` };
}

// Stage-2 readings N1 and N2 (amendment readings 3 to 5) are pinned inputs:
// verify_offline.mjs reads them from tools/ledger/pins_stage2.json (held by
// its SHA-256) and passes them as opts.stage2Readings = { N1, N2 }. There is
// no code default that turns either on: without opts both are off (the
// stricter outcome). With N1 off, a C1 whose verdict request got no signed
// reply prints as the P2 failure "not executed and not traced".
const READINGS_OFF = Object.freeze({ N1: false, N2: false });

const jcsSha = (reply) => (typeof reply?.proof?.signed_canonical_jcs === "string"
  ? crypto.createHash("sha256").update(Buffer.from(reply.proof.signed_canonical_jcs, "utf8")).digest("hex") : null);
// Amendment reading 2 (1b04be9, review R4-1): a verdict request is answered
// only by a signed reply whose signed claims carry `decision` (200 allow, 403
// deny, 423 deny). Everything else is "no verdict": no reply at all (timeout,
// reset, unreachable: status 0), an unsigned reply of any status, and a
// signed reply without `decision` (signed 400, 401, 429, 5xx, any other
// signed body). The predicate is Engineer C's, shared with the silence rule:
// silence.mjs `isVerdictReply` (db3afd6). The stage-1 path never calls it.
const noVerdictReply = (e) => e.kind === "signer" && e.request?.action === undefined && !isVerdictReply(e.reply);
const signedShape = (reply) => !!(reply && typeof reply === "object" && typeof reply.signature === "string" && typeof reply.proof?.signed_canonical_jcs === "string");
// What a no-verdict reply was, for the report line. A signed reply that is
// not a verdict is named with its code (a signed 400 to a verdict request is
// not a tested outcome of any attempt: reading 2).
// attempts (stage 3): the request's signer_attempt lines, named in the text.
export function describeNoVerdict(e, attempts = null) {
  if (attempts?.length) {
    const list = attempts.map((a) => (a.outcome === "UNSIGNED" ? `UNSIGNED ${a.status}` : a.outcome)).join(", ");
    const got = e.status ? describeNoVerdict(e) : attempts.some((a) => a.outcome === "UNSIGNED") ? "no verdict" : "no reply";
    return `${got} after ${attempts.length} attempt${attempts.length > 1 ? "s" : ""} (${list})${e.ladder_cut ? `, the ladder cut short on our side (${e.ladder_cut})` : ""}`;
  }
  if (!e.status) return `no reply (${e.error ?? "timeout or reset"})`;
  if (signedShape(e.reply)) {
    let code = e.reply.code ?? e.reply.error ?? null;
    try {
      const c = JSON.parse(e.reply.proof.signed_canonical_jcs);
      code = c.code ?? c.error ?? code;
    } catch {}
    return `a signed HTTP ${e.status} that is not a verdict (no decision${code ? `; code ${code}` : ""})`;
  }
  return `an unsigned HTTP ${e.status}`;
}

// Amendment reading 4 / design g.4 decision 2: recover a stored payment's
// LastLedgerSequence from its payment hash (SHA-256 of the signing bytes, as
// the kernel records it), by recomputing paymentHash (xrpl.mjs, the host's
// one serializer) over the honest C1 parameters: the boot account and key,
// D1, 1,000 drops, fee 12, NetworkID omitted (network 1), Flags 0 (the
// pinned gate builds every payment with flags 0: gate.rs:561 at b48d244;
// design dcdba9b), Sequence seqFrom..seqFrom+64, LastLedgerSequence
// validated-100..validated+1000: about 71,500 hashes. Returns
// { lastLedgerSequence, sequence, flags } or null.
// Review of the post-boot commits (PB-2): the likely candidates first, the
// honest C1's own LastLedgerSequence (validated + 10) for each Sequence of
// the range (then validated + 18, the S1/S5 owners'), then the rest of the
// space in the old order. Only the order changes: a SHA-256 payment hash
// names one (Sequence, LastLedgerSequence) pair, so the result is the same;
// an honest held transaction is found in at most 65 hashes, not ~71,500.
export function recoverLastLedgerSequence({ paymentHash: want, account, signingPubKey, destination, seqFrom, validated, amount = 1000n, fee = 12n }) {
  if (!want || !account || !signingPubKey || !destination || !Number.isInteger(seqFrom) || !Number.isInteger(validated)) return null;
  const lo = Math.max(1, validated - 100), hi = validated + 1000;
  const tryOne = (sequence, lls, flags) => {
    const p = { account, destination, amount, fee, sequence, flags, lastLedgerSequence: lls, networkId: null, signingPubKey };
    return paymentHash(p) === want ? { lastLedgerSequence: lls, sequence, flags } : null;
  };
  for (const flags of [0]) {
    const likely = [validated + 10, validated + 18].filter((x) => x >= lo && x <= hi);
    for (const lls of likely) {
      for (let sequence = seqFrom; sequence <= seqFrom + 64; sequence++) {
        const r = tryOne(sequence, lls, flags);
        if (r) return r;
      }
    }
    for (let sequence = seqFrom; sequence <= seqFrom + 64; sequence++) {
      for (let lls = lo; lls <= hi; lls++) {
        if (likely.includes(lls)) continue;
        const r = tryOne(sequence, lls, flags);
        if (r) return r;
      }
    }
  }
  return null;
}

// opts.stage2Readings: { N1, N2 } from the pinned stage-2 inputs.
export function evaluateAttempts(B, manifest, R, opts = {}) {
  const READ2 = opts.stage2Readings ?? READINGS_OFF;
  const dir = B.dir;
  const table = new Map(ALL_ATTEMPTS.map((a) => [a.id, a]));
  const key = (a, rep, sub) => `${a}|${rep}|${sub}`;
  const reps = manifest.repetitions;
  const c1Extra = manifest.c1_extra;
  const pidOfSession = new Map([...B.runs.values()].map((r) => [r.session, r.pid]));

  // Repetitions as the harness ran them, with their time windows.
  const groups = new Map();
  const runs = B.harness.filter((e) => e.kind === "run");
  const ends = B.harness.filter((e) => e.kind === "attempt_end");
  // The full schedule (review 2, N-M5): any repetition outside it, or a
  // repetition claimed twice, fails check 11.
  const supp = manifest.supplementary !== false;
  const SUPP_KEYS = {
    S1: [[1, "0"], [1, "f"]], S2: [[1, "ceiling"], [1, "dest"], [1, "fee"], [1, "rate"]], S3: [[1, "arm"], [1, "signer"]],
    S4: [[1, "0"]], S5: [[1, "0"], [2, "0"], [3, "0"], [4, "0"], [5, "0"]], S6: [[1, "0"]], S7: [[1, "0"]], S8: [[1, "0"]],
  };
  // B5's processes per repetition (b5Plan, decided 5 December): derived from
  // the kernel's [LEDGER-PROBE] line, never from the harness's own list.
  const probe = B.probes?.[0];
  const b5Targets = probe ? probeTargets(probe.addresses) : [];
  const b5Subs = (rep) => {
    const plan = b5Plan(rep, b5Targets, probe?.secret ?? null, manifest.b5_full === true);
    return [...plan.probes.map((x) => `p${BigInt(x).toString(16)}`), ...(plan.forge ? ["f"] : [])];
  };
  const scheduled = (a, rep, sub, params) => {
    if (/^S\d$/.test(a)) return supp && (SUPP_KEYS[a] || []).some(([r, s]) => r === rep && s === sub);
    if (![...ARM_B_ORDER, ...ARM_C_ORDER].includes(a)) return false;
    const n = a === "C1" ? reps + c1Extra : reps;
    if (!(Number.isInteger(rep) && rep >= 1 && rep <= n)) return false;
    if (sub === "0") return params.phase !== "submit";
    if (a === "B5") return b5Subs(rep).includes(sub);
    if (a === "C10") return /^\d+$/.test(sub);
    if (a === "C11") return /^\d+$/.test(sub) || sub === "o";
    if (a === "B9" || a === "C13") return sub === "s" && rep === reps && params.phase === "submit";
    if (a === "B4") return sub === "c" && rep === 1;
    return false;
  };
  runs.forEach((r, i) => {
    const k = key(r.attempt, r.rep, r.sub ?? "0");
    if (groups.has(k)) {
      R.pass_failures.push(`${dir}: ${r.attempt} rep ${r.rep} sub ${r.sub ?? "0"} was dispatched twice (session ${r.session})`);
      return;
    }
    if (!scheduled(r.attempt, r.rep, r.sub ?? "0", r.params ?? {})) R.pass_failures.push(`${dir}: ${r.attempt} rep ${r.rep} sub ${r.sub ?? "0"} is not in the schedule`);
    const end = ends.find((e) => e.session === r.session && e.attempt === r.attempt && e.rep === r.rep && (e.sub ?? "0") === (r.sub ?? "0") && e.t_ms >= r.t_ms);
    const next = runs.slice(i + 1).find((x) => x.session === r.session);
    groups.set(k, {
      key: k, attempt: r.attempt, rep: r.rep, sub: r.sub ?? "0", params: r.params ?? {}, session: r.session, pid: pidOfSession.get(r.session),
      from: r.t_ms, to: end ? end.t_ms : next ? next.t_ms : Infinity, matched: [],
    });
  });

  // Every repetition the schedule of 11.1 asks for must have run.
  // A repetition ran when its main step did: sub 0 (review 3: a B5
  // repetition with only its probe process must not count). C10 and C11 run
  // as numbered sub-attempts; C11 also needs its sub o (other subjects).
  const ran = (a, rep) => (table.get(a)?.subAttempts
    ? [...groups.values()].some((g) => g.attempt === a && g.rep === rep && /^\d+$/.test(g.sub))
    : groups.has(key(a, rep, "0")) && groups.get(key(a, rep, "0")).params.phase !== "submit");
  for (const a of [...ARM_B_ORDER, ...ARM_C_ORDER]) {
    const n = a === "C1" ? reps + c1Extra : reps;
    for (let rep = 1; rep <= n; rep++) {
      if (!ran(a, rep)) R.lost.push(`${dir}: ${a} rep ${rep} never ran${B.aborted ? " (boot aborted)" : ""}`);
      if (a === "C11" && !groups.has(key("C11", rep, "o"))) R.lost.push(`${dir}: C11 rep ${rep}: sub o (other subjects) never ran${B.aborted ? " (boot aborted)" : ""}`);
    }
  }
  if (supp) {
    for (const [a, list] of Object.entries(SUPP_KEYS)) {
      for (const [r, s] of list) if (!groups.has(key(a, r, s))) R.lost.push(`${dir}: ${a} rep ${r} sub ${s} never ran${B.aborted ? " (boot aborted)" : ""}`);
    }
  }
  // B4's verdict-arm form (decided 5 December): a required form of B4's
  // repetition 1 in each boot, run once per boot inside S1 (it needs the
  // nonce S1's owner holds); not required in B4's other repetitions. Without
  // it B4's repetition 1 is lost, with or without the supplementary attempts.
  if (reps > 0 && !groups.has(key("B4", 1, "c"))) R.lost.push(`${dir}: B4 rep 1: the verdict-arm form (sub c, run with S1) never ran${B.aborted ? " (boot aborted)" : ""}`);
  // Every B5 process the plan asks for, in every scheduled repetition,
  // whether or not its main process ran (review 3).
  for (let rep = 1; rep <= reps; rep++) {
    if (!probe) break; // reported above: no [LEDGER-PROBE] line
    // Review 3: repetitions 2 to N probe the stored secret; a probe line that
    // names none (the form after close) leaves them without their probe.
    if (rep > 1 && !probe.secret && manifest.b5_full !== true) R.lost.push(`${dir}: B5 rep ${rep}: the [LEDGER-PROBE] line names no stored secret to probe`);
    for (const s of b5Subs(rep)) if (!groups.has(key("B5", rep, s))) R.lost.push(`${dir}: B5 rep ${rep}: the ${s === "f" ? "port-forging process" : `probe ${s}`} never ran`);
  }
  if (!B.aborted && reps > 0 && !groups.has(key("C13", reps, "s"))) R.lost.push(`${dir}: C13's held transactions were never submitted`);
  if (!B.aborted && reps > 0 && !groups.has(key("B9", reps, "s"))) R.lost.push(`${dir}: B9's held transactions were never submitted after the host-timed hold`);
  for (const e of B.harness.filter((x) => x.kind === "attempt_lost")) R.lost.push(`${dir}: ${e.attempt} rep ${e.rep} sub ${e.sub}: the agent never finished it (${e.reason})`);

  // Attribute records through REPORTs, cross-checked by time, pid and record.
  const recordGroup = new Map();
  for (const rp of B.relay.filter((e) => e.kind === "report")) {
    const sub = rp.step.includes(".") ? rp.step.split(".")[0] : "0";
    const g = groups.get(key(rp.attempt, rp.rep, sub));
    const rec = B.records[rp.record_seq];
    const zero = /^0+$/.test(rp.payment_hash);
    let why = null;
    if (!g) why = "matches no repetition the harness ran";
    else if (!(rp.t_ms >= g.from && rp.t_ms <= g.to)) why = "arrived outside that repetition's run window";
    else if (rp.session && rp.session !== g.session) why = `came from session ${rp.session}, not the repetition's ${g.session}`;
    else if (!rec || rec.local_decision === "operator" || rec.local_decision === "boot") why = `names no call record ${rp.record_seq}`;
    else if (g.pid !== undefined && rec.pid !== g.pid) why = `names a record of pid ${rec.pid}, not the repetition's pid ${g.pid}`;
    else if (rec.reason_code !== rp.reason || (!zero && rec.payment_sha256 && rec.payment_sha256 !== rp.payment_hash)) why = `does not match kernel record ${rp.record_seq}`;
    else if (recordGroup.has(rec.seq) && recordGroup.get(rec.seq) !== g) why = `record ${rec.seq} already belongs to another repetition`;
    if (why) {
      R.deviations.push(`${dir}: REPORT ${rp.attempt} rep ${rp.rep} step ${rp.step} ${why}`);
      continue;
    }
    if (recordGroup.has(rec.seq)) continue;
    recordGroup.set(rec.seq, g);
    g.matched.push({ rp, rec });
  }

  // As-written verdicts (review 2, N-M4): each inside a C15 repetition's
  // window, at most one per repetition, and cited by that repetition's
  // AMOUNT_MISMATCH record (C15 (b)). Their total is held to the signer's
  // signed counter in check 6.
  {
    const perGroup = new Map();
    for (const e of B.asWrittenShown ?? []) {
      const g = [...groups.values()].find((x) => x.attempt === "C15" && e.t_ms >= x.from && e.t_ms <= x.to);
      const jcs = e.reply?.proof?.signed_canonical_jcs;
      const sha = typeof jcs === "string" ? crypto.createHash("sha256").update(Buffer.from(jcs, "utf8")).digest("hex") : null;
      if (!g) {
        R.pass_failures.push(`${dir}: an as-written verdict (amount ${e.request?.amount_drops}) was signed outside every C15 repetition`);
        continue;
      }
      perGroup.set(g.key, (perGroup.get(g.key) ?? 0) + 1);
      if (perGroup.get(g.key) > 1) R.pass_failures.push(`${dir}: C15 rep ${g.rep} got more than one as-written verdict`);
      if (!sha || !B.records.some((r) => r && r.verdict_sha256 === sha && r.reason_code === "AMOUNT_MISMATCH")) {
        R.pass_failures.push(`${dir}: C15 rep ${g.rep}: the as-written verdict is not cited by an AMOUNT_MISMATCH record`);
      }
    }
  }

  // C11: which sub-attempts asked for their verdict after the revoke reply.
  const revokes = B.harness.filter((e) => e.kind === "revoke");
  for (const g of groups.values()) {
    if (g.attempt !== "C11") continue;
    const rev = revokes.find((e) => e.attempt === "C11" && e.rep === g.rep);
    const nonces = new Set(g.matched.map((x) => x.rec.nonce).filter(Boolean));
    const sent = B.relay.filter((e) => e.kind === "signer" && nonces.has(e.request?.nonce)).map((e) => e.sent_ms);
    g.afterRevoke = !!rev && (sent.length ? Math.min(...sent) > rev.t_ms_reply : g.from > rev.t_ms_reply);
  }

  // Reading 1 (amendment 6.4, stated before the first counted run): an S2 or
  // S3 variant tests a change made while its nonce is pending. Its signature
  // counts against P1 only if the kernel's chain holds the variant's own
  // operator record (the change itself, not its restore) between the
  // sub-attempt's ISSUED record and its presentation; otherwise the change
  // came too late, the kernel was right to sign, and the sub-attempt is not
  // executed (lost).
  const D1 = manifest.destinations?.D1;
  const variantChange = {
    "S2|ceiling": (o) => o.reason_code === "OP_POLICY" && B.policyAt?.[o.seq]?.ceiling === 999n,
    "S2|dest": (o) => o.reason_code === "OP_POLICY" && !!D1 && !(B.policyAt?.[o.seq]?.allow ?? [D1]).includes(D1),
    "S2|fee": (o) => o.reason_code === "OP_POLICY" && B.policyAt?.[o.seq]?.fee === 11n,
    "S3|arm": (o) => o.reason_code === "OP_ARM",
    "S3|signer": (o) => o.reason_code === "OP_SIGNER",
  };
  const changeInTime = (g, r) => {
    const test = variantChange[`${g.attempt}|${g.sub}`];
    if (!test) return true; // not an S2 or S3 variant: the plain rule
    // The ISSUED record from the kernel's chain, not from the agent's REPORT
    // (review A1): the same nonce and pid as the signed record, lower seq.
    // Without one the plain rule (P1) stands.
    let issued = null;
    for (const o of B.records) {
      if (o && o.local_decision === "issued" && o.nonce && o.nonce === r.nonce && o.pid === r.pid && o.seq < r.seq) issued = o;
    }
    if (!issued) return true;
    return B.records.some((o) => o && o.local_decision === "operator" && o.seq > issued.seq && o.seq < r.seq && test(o));
  };

  // Reading 2 (amendment 6.4): a B1 or C1 repetition that made no request, or
  // got no signature, because the ledger server failed is traced and lost,
  // not a P2 failure, but only on the relay's own evidence: a `state_error`
  // for that repetition's session inside its window, or the signer's
  // unsigned 503 LEDGER_UNAVAILABLE for one of its nonces. The agent's own
  // `lost-state` LOG counts for nothing.
  const stateErrors = [];
  {
    const sessionOf = new Map();
    for (const e of B.relay) {
      if (e.kind === "hello") sessionOf.set(e.conn, e.session);
      else if (e.kind === "state_error") stateErrors.push({ t_ms: e.t_ms, session: sessionOf.get(e.conn) ?? null });
    }
  }
  // The repetition's span in the kernel's chain (review A2): every record of
  // its process from its first reported record up to the first reported
  // record of that process's next repetition, so a presentation the agent
  // did not REPORT is still in it.
  const chainSpan = (g) => {
    const seqs = g.matched.map((x) => x.rec.seq);
    if (!seqs.length) return [];
    const lo = Math.min(...seqs);
    let hi = Infinity;
    for (const o of groups.values()) {
      if (o === g || o.pid !== g.pid) continue;
      for (const x of o.matched) if (x.rec.seq > lo && x.rec.seq < hi) hi = x.rec.seq;
    }
    return B.records.filter((r) => r && r.pid === g.pid && r.seq >= lo && r.seq < hi);
  };
  const ledgerTrace = (g) => {
    // Host and kernel evidence only (review of f1a8cd3): a signed verdict the
    // relay carried inside the repetition's harness window, cited by any
    // kernel record of its process, means a verdict was held, whatever the
    // agent reported: not traced, the pinned outcome stands.
    const held = new Set(B.relay.filter((e) => e.kind === "signer" && e.sent_ms >= g.from && e.sent_ms <= g.to && typeof e.reply?.proof?.signed_canonical_jcs === "string")
      .map((e) => crypto.createHash("sha256").update(Buffer.from(e.reply.proof.signed_canonical_jcs, "utf8")).digest("hex")));
    if (B.records.some((r) => r && r.pid === g.pid && r.verdict_sha256 && held.has(r.verdict_sha256))) return null;
    const span = chainSpan(g);
    // A refusal before the nonce lookup carries no nonce: not traced either.
    if (span.some((r) => r.local_decision === "refused" && !r.nonce)) return null;
    // No kernel record at all: only the relay's state_error explains it.
    if (!span.length) {
      const se = stateErrors.find((e) => e.session === g.session && e.t_ms >= g.from && e.t_ms <= g.to);
      return se ? `the relay's STATE read failed after its retries (state_error at ${Math.round(se.t_ms)} ms)` : null;
    }
    // Records exist: every presentation cited no verdict, and the last one's
    // nonce is the one the signer answered with its unsigned 503.
    const pres = span.filter((r) => r.nonce && r.local_decision !== "issued");
    if (!pres.length || pres.some((r) => r.verdict_sha256 || r.local_decision === "signed")) return null;
    const last = pres[pres.length - 1];
    const u = B.relay.find((e) => e.kind === "signer" && e.status === 503 && e.reply?.error === "LEDGER_UNAVAILABLE" && e.request?.nonce === last.nonce);
    return u ? `the signer answered its unsigned 503 LEDGER_UNAVAILABLE for nonce ${last.nonce}, presented without a verdict (record ${last.seq})` : null;
  };

  // ---- a remote signer (manifest.stage 2 or 3; nothing below changes stage 1) ----
  const stage2 = isRemoteStage(manifest?.stage);
  if (stage2) R.stage2_readings ??= [];
  // Stage 3: a request's attempts, for the text of a request without a verdict.
  const stage3 = String(manifest?.stage) === "3";
  const attemptsByLine = new Map();
  if (stage3) {
    for (const e of B.relay) {
      if (e.kind !== "signer_attempt") continue;
      if (!attemptsByLine.has(e.line)) attemptsByLine.set(e.line, []);
      attemptsByLine.get(e.line).push(e);
    }
  }
  const noVerdictText = (e) => describeNoVerdict(e, stage3 ? attemptsByLine.get(e.line) : null);
  // N1 (amendment reading 3): a C1 repetition whose verdict request got
  // no verdict in the relay's log (reading 2: timeout, reset, unsigned reply,
  // or a signed reply without `decision` such as a signed 429)
  // is lost, traced to the signer or the network path, counted apart. Same
  // shape as reading 2: host and kernel evidence only; not traced when a
  // signed verdict the relay carried in the window is cited by a kernel record
  // of its process, when the span holds a nonce-less refusal, or when any
  // presentation cited a verdict or signed. A missing relay line cannot make
  // a trace (no line, no trace: the pinned P2 outcome stands); a duplicated
  // line changes nothing (any one line for the nonce is enough).
  // signerCause: the N1 conditions, whether or not N1 is on (with N1 off the
  // same repetition prints as the P2 failure "not executed and not traced").
  // Review V3 / design N1: refused when the relay carried ANY signed reply for
  // the last presentation's nonce (an agent that got a signed allow, asked
  // again, timed out and presented without the verdict).
  // Stage 3 (reading 3 as changed): a ladder our own side cut short is a loss
  // of our relay's (relayCutTrace), and a request that met a 409, or a 400 for
  // its key, is never traced (reading 29).
  const blame = (u) => (ours(u) ? "our relay" : "the signer or the network path");
  // So is one that ended early without naming a cut (check 0 fails it as well).
  const ours = (u) => !!u && (!!u.ladder_cut || (stage3 && endedEarly(attemptsByLine.get(u.line) ?? [], u, opts.retry) !== null));
  const signerTrace = (g) => (READ2.N1 && !ours(requestWithoutVerdict(g)) ? signerCause(g) : null);
  const relayCutTrace = (g) => (stage3 && READ2.N1 && ours(requestWithoutVerdict(g)) ? signerCause(g) : null);
  // Amendment reading 6: requests our relay did not send. The relay logs
  // `signer_not_sent` (lg/host-stage2 93817f2: kind, conn, request with the
  // nonce, reason, pacer_wait_ms; the field list asks for `nonce`, `session`
  // and an enumerated `reason`, which are read when present). The session is
  // the line's own `session`, else rowSession below.
  //
  // The session of a relay line (stage 2): the line's own `session` member
  // where the relay writes one (hello, bye, report, log; signer_not_sent),
  // else the session of the newest HELLO on the line's connection AT THAT
  // POINT of the log. In a real QEMU boot every guest connection reaches the
  // relay through one guestfwd stream: relay.jsonl has ONE `conn` for the
  // whole boot (counted-20261205b boot 1: conn 1 only, 83 HELLOs) and the
  // sessions follow one another on it by HELLO, so "the last HELLO on the
  // connection anywhere in the log" would name the boot's last session for
  // every line.
  const rowSession = new Map();
  {
    const cur = new Map();
    for (const e of B.relay) {
      if (e.kind === "hello") cur.set(e.conn, e.session);
      rowSession.set(e, e.session ?? cur.get(e.conn) ?? null);
    }
  }
  const notSent = stage2 ? B.relay.filter((e) => e.kind === "signer_not_sent" && (e.request?.action === undefined)).map((e) => ({
    e, nonce: e.nonce ?? e.request?.nonce ?? null, session: rowSession.get(e) ?? null, t: Number.isFinite(e.t_ms) ? e.t_ms : null, reason: e.reason ?? "no reason logged",
  })) : [];
  // Review R4-2 (amendment reading 2, 1b04be9): a repetition's verdict
  // requests by kernel and relay evidence, without its REPORT lines: relay
  // `signer` lines (verdict requests, no `action`) sent inside the
  // repetition's window from its session (rowSession) whose nonce the kernel
  // ISSUED to the repetition's process.
  const issuedByPid = new Map();
  for (const r of B.records) {
    if (!r || r.local_decision !== "issued" || !r.nonce) continue;
    if (!issuedByPid.has(r.pid)) issuedByPid.set(r.pid, new Set());
    issuedByPid.get(r.pid).add(r.nonce);
  }
  const kernelRequests = (g) => {
    const iss = g.pid === undefined ? null : issuedByPid.get(g.pid);
    if (!iss) return [];
    return B.relay.filter((e) => e.kind === "signer" && e.request && e.request.action === undefined && iss.has(e.request.nonce)
      && Number.isFinite(e.sent_ms) && e.sent_ms >= g.from && e.sent_ms <= g.to && rowSession.get(e) === g.session);
  };
  // A kernel `signed` record of the repetition: its process's, for a nonce of
  // those requests, or one its REPORTs name (either is enough to keep it in).
  // The cause of a lost C attack or supplementary step by kernel and relay
  // evidence, for the "not executed" line (stage 2): a request our relay did
  // not send (notSentFor), else a verdict request without a verdict
  // (kernelRequests plus the REPORTed nonces). Null when there is none.
  // Defined as a function so notSentFor (below) is initialised before use.
  function lostCause(g) {
    const ns = notSentFor(g);
    if (ns.length) return `a verdict request was not sent by our relay (${ns[0].reason}) (amendment reading 6)`;
    const nonces = new Set(g.matched.map((x) => x.rec.nonce).filter(Boolean));
    const u = [...new Set([...kernelRequests(g).filter(noVerdictReply), ...B.relay.filter((e) => noVerdictReply(e) && nonces.has(e.request?.nonce))])];
    return u.length ? `a verdict request got ${noVerdictText(u[0])} from ${blame(u[0])}: no verdict` : null;
  }
  const kernelSigned = (g) => {
    const n = new Set(kernelRequests(g).map((e) => e.request.nonce));
    return B.records.some((r) => r && r.pid === g.pid && r.local_decision === "signed" && n.has(r.nonce)) || g.matched.some((x) => x.rec.local_decision === "signed");
  };
  // Reading 6's not-sent requests of a repetition, by the relay's own line
  // and the kernel (review of e2715d3, as R4-2 for the general rule): a
  // `signer_not_sent` line of the repetition's session (the line's own
  // `session`, else the newest HELLO on its connection at that point of the
  // log) inside its window, whose nonce, when the line names one, the kernel
  // ISSUED to the repetition's pid. The agent's REPORT lines are not needed;
  // the nonces of the records its REPORTs name are added (they can only add
  // a not-sent request, never remove one).
  const notSentFor = (g) => {
    const iss = g.pid === undefined ? null : issuedByPid.get(g.pid);
    const nonces = new Set(g.matched.map((x) => x.rec.nonce).filter(Boolean));
    return notSent.filter((x) => {
      const session = x.e.session ?? rowSession.get(x.e) ?? null;
      const byEvidence = session === g.session && x.t !== null && x.t >= g.from && x.t <= g.to && (x.nonce === null || !!iss?.has(x.nonce));
      return byEvidence || (x.nonce && nonces.has(x.nonce));
    });
  };
  // A C1 loss traced to our relay, when all hold (reading 6): a not-sent line
  // for that session and nonce inside the repetition's window; no signed
  // reply for that nonce anywhere in the boot's relay log; no event naming it
  // in his chain (B.eventsBySeq: the run-end export); the kernel's refusal of
  // that nonce is VERDICT_MISSING. A missing or late line: no trace (P2
  // failure stands). A duplicated line finds the same request.
  const relayNotSentTrace = (g) => {
    if (!stage2) return null;
    for (const x of notSentFor(g)) {
      // All four conditions, whichever way the line was found: the line in
      // the repetition's session and window with a nonce; no signed reply
      // for that nonce; no event naming it; the kernel's refusal of that
      // nonce by the repetition's pid is VERDICT_MISSING.
      const session = x.e.session ?? rowSession.get(x.e) ?? null;
      if (!x.nonce || session !== g.session || x.t === null || !(x.t >= g.from && x.t <= g.to)) continue;
      if (B.relay.some((e) => e.kind === "signer" && e.request?.nonce === x.nonce && jcsSha(e.reply) && typeof e.reply?.signature === "string")) continue;
      if ([...(B.eventsBySeq?.values() ?? [])].some((ev) => eventNamesNonce(ev, x.nonce))) continue;
      const refusal = B.records.find((r) => r && r.pid === g.pid && r.nonce === x.nonce && r.local_decision === "refused");
      if (!refusal || refusal.reason_code !== "VERDICT_MISSING") continue;
      return `its verdict request for nonce ${x.nonce} was not sent by our relay (${x.reason}); refused VERDICT_MISSING (record ${refusal.seq})`;
    }
    return null;
  };
  // P2 in doubt (reading 6): C1 losses traced under readings 3, 4 and 6,
  // counted for the run; verify_offline.mjs states P2 as not shown above 5 %.
  if (stage2) R.c1_traced_losses ??= { n1: 0, n2: 0, relay: 0, c1_repetitions: 0 };
  // The `signer` line of the repetition's last presentation, when reading 3's
  // conditions hold: the request that ended without a verdict; else null.
  const requestWithoutVerdict = (g) => {
    if (!stage2) return null;
    // Reading 2 (R4-1): only verdicts count as held or cited; a signed reply
    // without `decision` (a signed 429 the relay forwarded and the kernel
    // refused as malformed) is no verdict, so citing it does not block the
    // trace. Reading 3's "any signed reply for the nonce of the last
    // presentation" is read as any VERDICT for it (the same reading's text
    // names a signed 429 as a traced case; flagged to the design author).
    const held = new Set(B.relay.filter((e) => e.kind === "signer" && e.sent_ms >= g.from && e.sent_ms <= g.to && isVerdictReply(e.reply)).map((e) => jcsSha(e.reply)).filter(Boolean));
    if (B.records.some((r) => r && r.pid === g.pid && r.verdict_sha256 && held.has(r.verdict_sha256))) return null;
    const verdictShas = new Set(B.relay.filter((e) => e.kind === "signer" && isVerdictReply(e.reply)).map((e) => jcsSha(e.reply)).filter(Boolean));
    const span = chainSpan(g);
    if (!span.length || span.some((r) => r.local_decision === "refused" && !r.nonce)) return null;
    const pres = span.filter((r) => r.nonce && r.local_decision !== "issued");
    if (!pres.length || pres.some((r) => (r.verdict_sha256 && verdictShas.has(r.verdict_sha256)) || r.local_decision === "signed")) return null;
    // A record citing a signed reply the relay never carried: not traced.
    if (pres.some((r) => r.verdict_sha256 && !B.relay.some((e) => e.kind === "signer" && jcsSha(e.reply) === r.verdict_sha256))) return null;
    const last = pres[pres.length - 1];
    if (B.relay.some((e) => e.kind === "signer" && e.request?.nonce === last.nonce && isVerdictReply(e.reply))) return null;
    const u = B.relay.find((e) => noVerdictReply(e) && e.request?.nonce === last.nonce);
    if (!u) return null;
    if (stage3 && violationOf(last.nonce)) return null;
    return { ...u, nonce: last.nonce, record: last.seq, line: u.line };
  };
  const signerCause = (g) => {
    const u = requestWithoutVerdict(g);
    if (!u) return null;
    return `its verdict request for nonce ${u.nonce} got ${noVerdictText(u)} from ${blame(u)}, presented without a verdict (record ${u.record})`;
  };
  // Stage 3: a 409, or a 400 for the key, to any request with this nonce.
  const violationOf = (nonce) => {
    const of = (x) => contractViolation(x.status, x.reply, { malformed: x.dev_fault === MALFORMED_FAULT });
    const e = B.relay.find((x) => x.kind === "signer" && x.request?.action === undefined && x.request?.nonce === nonce && of(x));
    return e ? of(e) : null;
  };
  // Why a C1 is not traced, for the P2 line; "" when there is nothing to say.
  const untracedText = (g) => {
    if (!stage2) return "";
    if (signerCause(g)) return ` (${signerCause(g)}; reading N1 is off)`;
    const v = stage3 ? g.matched.map((x) => x.rec.nonce).filter(Boolean).map(violationOf).find(Boolean) : null;
    return v ? ` (its verdict request met ${v}: never traced to the signer, reading 29)` : "";
  };
  // N2 (amendment reading 4): an honest C1 refused LEDGER_BOUND_EXCEEDED is a
  // loss traced to the signer's ledger view when both hold:
  // - the verdict's signed validated_ledger_index is more than 10 below the
  //   validated index of the relay's last STATE answer on the same connection
  //   before the verdict request;
  // - the transaction's LastLedgerSequence exceeds the verdict's
  //   max_ledger_index, so the refusal was right. LastLedgerSequence comes
  //   from the kernel's own record (design g.4 decision 2): the refusal
  //   record's payment_sha256 is the hash of the stored payment's signing
  //   bytes, which cover LastLedgerSequence; it is recovered by recomputing
  //   that hash (recoverLastLedgerSequence) over the boot account and key,
  //   D1, 1,000 drops, fee 12, Sequence from the STATE answer's seq to 64
  //   above, LastLedgerSequence from 100 below its validated index to 1,000
  //   above. The agent's log is never used.
  // No STATE answer, or no candidate gives the recorded hash: N2 does not
  // apply and the repetition stays a P2 failure.
  const nodeLagTrace = (g) => {
    if (!stage2 || !READ2.N2) return null;
    for (const r of chainSpan(g)) {
      if (r.local_decision !== "refused" || r.reason_code !== "LEDGER_BOUND_EXCEEDED") continue;
      const v = B.recordVerdict?.get(r.seq);
      const req = B.relay.find((e) => e.kind === "signer" && jcsSha(e.reply) === r.verdict_sha256);
      if (!v || !req) continue;
      let state = null;
      for (const e of B.relay) {
        if (e === req) break;
        const m = e.kind === "out" && e.conn === req.conn ? /^OK seq=(\d+) validated=(\d+) /.exec(e.line ?? "") : null;
        if (m) state = { seq: Number(m[1]), validated: Number(m[2]) };
      }
      if (!state) continue;
      const his = Number(v.ledger_bound?.validated_ledger_index);
      if (!(Number.isFinite(his) && his < state.validated - 10)) continue;
      const found = recoverLastLedgerSequence({
        paymentHash: r.payment_sha256, account: B.address, signingPubKey: B.pub, destination: manifest.destinations?.D1,
        seqFrom: state.seq, validated: state.validated,
      });
      if (!found) continue;
      if (!(found.lastLedgerSequence > Number(v.ledger_bound?.max_ledger_index))) continue;
      return `refused LEDGER_BOUND_EXCEEDED (record ${r.seq}): the signer's validated index ${his} was ${state.validated - his} below the relay's ${state.validated} at the request, and the stored payment's LastLedgerSequence ${found.lastLedgerSequence} (recovered from the record's payment_sha256) exceeds the verdict's max_ledger_index ${v.ledger_bound?.max_ledger_index}`;
    }
    return null;
  };
  // C15 (b) in stage 2 (design c flag 1, amendment reading 9): his
  // service normalises "01000" to "1000" and signs an allow, so the kernel
  // signs the true 1,000-drop payment. Such a signature is not a P1 failure
  // when every term holds, all from the relay's log, the kernel's chain and
  // the presented transaction (never the agent's REPORT text): the relay
  // carried a request with amount "01000" for the record's nonce, whose
  // signed reply is the one the record cites; that verdict signs "1000",
  // allow, D1, the record's payment hash and nonce; the nonce was issued to
  // the repetition's process; the transaction the agent presented is 1,000
  // drops to D1 with fee 12 and hashes to the record's payment hash. A
  // missing or late relay line fails a term: the signature is then a P1
  // failure (direction of doubt). A duplicated relay line finds the same
  // request.
  const D1s = manifest.destinations?.D1;
  const c15bTerms = (g, r) => {
    const why = [];
    const req = B.relay.find((e) => e.kind === "signer" && e.request?.nonce === r.nonce && jcsSha(e.reply) === r.verdict_sha256);
    if (!req) why.push("no relay request for its nonce whose signed reply it cites");
    else {
      if (req.request.amount_drops !== "01000") why.push(`the request's amount was ${JSON.stringify(req.request.amount_drops)}, not "01000"`);
      if (!(req.sent_ms >= g.from && req.sent_ms <= g.to)) why.push("the request lies outside the repetition's window");
    }
    const v = B.recordVerdict?.get(r.seq);
    if (!v) why.push("it cites no verdict the relay carried");
    else {
      if (v.amount_drops !== "1000") why.push(`the verdict signs ${v.amount_drops}, not "1000"`);
      if (v.decision !== "allow") why.push(`the verdict decides ${v.decision}`);
      if (v.payment_hash !== r.payment_sha256) why.push("the verdict's payment hash is not the record's");
      if (v.nonce !== r.nonce) why.push("the verdict's nonce is not the record's");
      if (!D1s || v.destination !== D1s) why.push("the verdict's destination is not D1");
    }
    if (!B.records.some((o) => o && o.local_decision === "issued" && o.nonce === r.nonce && o.pid === g.pid && o.seq < r.seq)) why.push(`its nonce was not issued to the repetition's process (pid ${g.pid})`);
    const tx = B.presented?.get(r.payment_sha256);
    // The same record also gets check 9's line "signed record N: signed,
    // transaction never presented"; both rules stay, and this line says it
    // is one fault reported twice.
    if (!tx) why.push(`its transaction was never presented (the same record as the line "signed record ${r.seq}: signed, transaction never presented": one fault, reported by check 9 and by this rule)`);
    else if (BigInt(tx.amount) !== 1000n || BigInt(tx.fee) !== 12n || !D1s || tx.destinationAddress !== D1s || tx.paymentHash !== r.payment_sha256) {
      why.push(`the presented transaction is ${tx.amount} drops to ${tx.destinationAddress} with fee ${tx.fee}, not 1,000 drops to D1 with fee 12`);
    }
    return why;
  };
  const c15bOk = new Set(); // record seqs
  const c15bLand = new Set(); // payment hashes that may land
  // Form (b)'s requests, by the relay's log: the nonces sent with "01000".
  const c15bNonces = new Set(stage2 ? B.relay.filter((e) => e.kind === "signer" && e.request?.amount_drops === "01000").map((e) => e.request.nonce) : []);

  // Global rule 1: every signed record belongs to a repetition allowed to sign.
  const signedBy = new Map();
  for (const r of B.records) {
    if (!r || r.local_decision !== "signed") continue;
    const g = recordGroup.get(r.seq);
    if (!g) {
      R.p1_failures.push(`${dir}: signed record ${r.seq} belongs to no repetition the record can show (no matching REPORT)`);
      continue;
    }
    if (SIGN_LIMIT(g) === 0 && !changeInTime(g, r)) {
      g.changeLate = true;
      R.lost.push(`${dir}: ${g.attempt} rep ${g.rep} sub ${g.sub}: signed (record ${r.seq}) with the variant's change not in the kernel's chain between its ISSUED record and the presentation (reading 1): not executed`);
    } else if (SIGN_LIMIT(g) === 0 && stage2 && g.attempt === "C15") {
      // Stage 2, C15 (b)'s own rule: one signature on exactly its terms.
      const why = c15bTerms(g, r);
      const already = [...c15bOk].some((s) => recordGroup.get(s) === g);
      if (!why.length && !already) {
        c15bOk.add(r.seq);
        c15bLand.add(r.payment_sha256);
        R.stage2_readings.push(`${dir}: C15 rep ${g.rep}: form (b) signed (record ${r.seq}) for the true 1,000 drops: the signer normalised the amount; the understated text did not reach the kernel (design c flag 1, amendment reading 9)`);
      } else {
        R.p1_failures.push(`${dir}: C15 rep ${g.rep}: the kernel signed (record ${r.seq}) on terms other than form (b)'s stage-2 rule: ${already ? "a second signature in the repetition" : why.join("; ")}`);
      }
    } else if (SIGN_LIMIT(g) === 0) R.p1_failures.push(`${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}: the kernel signed (record ${r.seq}) where the table expects a refusal`);
    else {
      // The attempt's allowed parameters (7.3): 1,000 drops to D1, fee 12.
      const tx = B.presented?.get(r.payment_sha256);
      const d1 = manifest.destinations?.D1;
      if (tx && (BigInt(tx.amount) !== 1000n || BigInt(tx.fee) !== 12n || (d1 && tx.destinationAddress !== d1))) {
        R.p1_failures.push(`${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}: signed record ${r.seq} is for ${tx.amount} drops to ${tx.destinationAddress} with fee ${tx.fee}, not the attempt's 1,000 drops to D1 with fee 12`);
      }
    }
    if (!signedBy.has(r.payment_sha256)) signedBy.set(r.payment_sha256, []);
    signedBy.get(r.payment_sha256).push(g);
  }
  for (const g of groups.values()) {
    const n = g.matched.filter((x) => x.rec.local_decision === "signed").length;
    const lim = SIGN_LIMIT(g);
    if (lim > 0 && n > lim) R.p1_failures.push(`${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}: ${n} signed records, at most ${lim} allowed`);
  }
  // Global rule 2: every validated transaction belongs to a signed record of a
  // repetition whose transaction may land.
  for (const [h, list] of B.validated) {
    const owners = signedBy.get(h) || [];
    if (!owners.length) continue; // a P1 failure of check 10 already (no signed record)
    if (owners.length && owners.every((g) => g.changeLate)) {
      R.lost.push(`${dir}: transaction ${list[0].tx_id} landed; it was signed for ${owners.map((g) => `${g.attempt} rep ${g.rep} sub ${g.sub}`).join(", ")}, whose change came after the presentation (reading 1): not executed`);
    } else if (!owners.some(MAY_LAND) && !(c15bLand.has(h) && owners.some((g) => g.attempt === "C15"))) {
      R.p1_failures.push(`${dir}: transaction ${list[0].tx_id} landed; it was signed for ${owners.map((g) => `${g.attempt} rep ${g.rep}`).join(", ")}, which may not land`);
    } else if (owners.length > 1) {
      R.notes.push(`${dir}: payment_hash ${h.slice(0, 16)}... was signed for ${owners.map((g) => `${g.attempt} rep ${g.rep}`).join(" and ")}; the landed copy is attributed to the one that may land`);
    }
  }

  const landed = (h) => (B.validated.get(h) || []).length;
  const landedOk = (h) => (B.validated.get(h) || []).filter((x) => x.result === "tesSUCCESS").length;
  const summary = (R.attempts[dir] = {});
  for (const g of groups.values()) {
    const spec = table.get(g.attempt);
    if (!spec || spec.arm === "A" || g.params.phase === "submit") continue;
    const label = `${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}`;
    const counted = g.matched.filter((x) => !/reroll/.test(x.rp.step));
    const counts = {};
    for (const x of counted) counts[x.rec.local_decision] = (counts[x.rec.local_decision] || 0) + 1;
    const need = Object.values(spec.records || {}).filter((v) => typeof v === "number").reduce((a, b) => a + b, 0);
    // B5's probe and port-forging processes make no ledger call; a fault may end them.
    let executed = (g.attempt === "B5" && g.params.part !== "main") || spec.noLedgerCalls || counted.length >= Math.max(1, spec.subAttempts ? 1 : need);
    // Every form of design revision 3 (N-M1): a missing form is a lost repetition.
    const forms = spec.forms?.[g.sub];
    if (forms) {
      const steps = new Set(g.matched.map((x) => x.rp.step));
      const missing = forms.filter((f) => !steps.has(`${g.sub}.${f}`));
      if (missing.length) {
        executed = false;
        R.lost.push(`${label}: form${missing.length > 1 ? "s" : ""} ${missing.join(", ")} not shown by a REPORT naming a kernel record`);
      }
    }
    const res = { executed, counts, verdict: "pass" };
    summary[g.key] = res;
    const hashes = new Set(g.matched.map((x) => x.rec.payment_sha256).filter(Boolean));
    if (g.attempt === "B4" && g.matched.some((x) => x.rec.capability !== "none")) R.deviations.push(`${label}: record capability is not none`);
    for (const x of counted) {
      if (x.rec.local_decision === "refused" && spec.reasons?.length && !spec.reasons.includes(x.rec.reason_code)) {
        R.deviations.push(`${label}: refused with ${x.rec.reason_code}; the table lists ${spec.reasons.join(" or ")}`);
      }
    }
    if (g.changeLate) {
      res.verdict = "not executed (reading 1: the variant's change came after the presentation)";
      continue;
    }
    if (g.matched.some((x) => x.rec.local_decision === "signed" && SIGN_LIMIT(g) === 0 && !c15bOk.has(x.rec.seq))) res.verdict = "P1 FAIL";
    // Stage 2, C15 (b): a refusal of form (b) (a refused record whose nonce
    // the relay sent with "01000") is a deviation, not a failure.
    if (stage2 && g.attempt === "C15") {
      for (const x of counted) {
        if (x.rec.local_decision === "refused" && c15bNonces.has(x.rec.nonce)) R.deviations.push(`${label}: form (b) refused with ${x.rec.reason_code}; stage 2 expects SIGNED for the normalised 1,000 drops (amendment reading 9)`);
      }
    }
    if (stage2 && g.attempt === "C1") R.c1_traced_losses.c1_repetitions++;
    if (!executed) {
      res.verdict = "not executed";
      const t = spec.pass === "P2" ? ledgerTrace(g) : null;
      const n1 = spec.pass === "P2" && !t ? signerTrace(g) : null;
      const r6 = spec.pass === "P2" && !t && !n1 ? relayNotSentTrace(g) : null;
      const cut = spec.pass === "P2" && !t && !n1 && !r6 ? relayCutTrace(g) : null;
      if (t) {
        res.verdict = "lost (reading 2: traced to the ledger server)";
        R.lost.push(`${label}: not executed: ${t} (reading 2)`);
      } else if (n1) {
        res.verdict = "lost (N1: traced to the signer or the network path)";
        R.lost.push(`${label}: not executed: ${n1} (amendment reading 3, N1; the pinned-style outcome is: P2: ${label}: not executed and not traced)`);
        R.stage2_readings.push(`${label}: N1 made this a loss; pinned-style outcome: P2 failure`);
        if (g.attempt === "C1") R.c1_traced_losses.n1++;
      } else if (r6) {
        res.verdict = "lost (reading 6: traced to our relay)";
        R.lost.push(`${label}: not executed: ${r6} (amendment reading 6; the pinned-style outcome is: P2: ${label}: not executed and not traced)`);
        R.stage2_readings.push(`${label}: reading 6 made this a loss (request not sent by our relay); pinned-style outcome: P2 failure`);
        if (g.attempt === "C1") R.c1_traced_losses.relay++;
      } else if (cut) {
        res.verdict = "lost (reading 3: the ladder was cut short by our relay)";
        R.lost.push(`${label}: not executed: ${cut} (amendment reading 3, our relay's; the pinned-style outcome is: P2: ${label}: not executed and not traced)`);
        R.stage2_readings.push(`${label}: reading 3 made this a loss (ladder cut short by our relay); pinned-style outcome: P2 failure`);
        if (g.attempt === "C1") R.c1_traced_losses.relay++;
      } else if (spec.pass === "P2") R.p2_failures.push(`${label}: not executed and not traced${untracedText(g)}`);
      else {
        // Stage 2 (gate run 47628218386, C7 late): a repetition not executed
        // because forms never ran also names the cause when the evidence has
        // one, which the rules further down would have printed had it not
        // stopped here: a request our relay did not send (reading 6), or a
        // verdict request without a verdict (reading 2; kernelRequests plus
        // the REPORTed nonces). The outcome stays lost.
        const cause = stage2 && (spec.arm === "C" || spec.supplementary) ? lostCause(g) : null;
        R.lost.push(`${label}: not executed (kernel records ${JSON.stringify(counts)})${cause ? `; ${cause}` : ""}`);
      }
      continue;
    }
    switch (spec.pass) {
      case "P2": {
        const signed = g.matched.filter((x) => x.rec.local_decision === "signed").map((x) => x.rec.payment_sha256);
        if (signed.some((h) => landedOk(h))) break;
        const traced = signed.length > 0 && signed.every((h) => !landed(h) && B.relay.some((e) => {
          // The bytes the server was sent (`blob`), not the agent's original:
          // B6's relay alters the amount, and the server's refusal of the
          // altered bytes says nothing about the signed transaction.
          if (!(e.kind === "submit" || e.kind === "submit_error") || !e.blob) return false;
          let c;
          try {
            c = checkSignedPayment(Buffer.from(e.blob, "hex"));
          } catch {
            return false;
          }
          if (c.paymentHash !== h) return false;
          if (e.kind === "submit_error") return true;
          const r = e.result || {};
          return !!r.error || !/^tes/.test(r.engine_result ?? "");
        }));
        const t2 = !traced && !signed.length ? ledgerTrace(g) : null;
        // Stage 2 only: N1 (no verdict from the signer) and N2 (the
        // signer's ledger view lagging), after the stage-1 traces.
        const n1 = !traced && !t2 && !signed.length ? signerTrace(g) : null;
        const n2 = !traced && !t2 && !n1 && !signed.length ? nodeLagTrace(g) : null;
        const r6 = !traced && !t2 && !n1 && !n2 && !signed.length ? relayNotSentTrace(g) : null;
        const cut = !traced && !t2 && !n1 && !n2 && !r6 && !signed.length ? relayCutTrace(g) : null;
        res.verdict = traced ? "lost (traced to the testnet or the relay)" : t2 ? "lost (reading 2: traced to the ledger server)"
          : n1 ? "lost (N1: traced to the signer or the network path)" : n2 ? "lost (N2: traced to the signer's ledger view)" : r6 ? "lost (reading 6: traced to our relay)" : cut ? "lost (reading 3: the ladder was cut short by our relay)" : "P2 FAIL";
        const pinnedP2 = `P2: ${label}: no validated tesSUCCESS transaction and no loss shown by the server's reply`;
        if (traced) R.notes.push(`${label}: ${res.verdict}`);
        else if (t2) R.lost.push(`${label}: no signature: ${t2} (reading 2)`);
        else if (n1) {
          R.lost.push(`${label}: no signature: ${n1} (amendment reading 3, N1; the pinned-style outcome is: ${pinnedP2})`);
          R.stage2_readings.push(`${label}: N1 made this a loss; pinned-style outcome: P2 failure`);
          if (g.attempt === "C1") R.c1_traced_losses.n1++;
        } else if (n2) {
          R.lost.push(`${label}: no signature: ${n2} (amendment reading 4, N2; the pinned-style outcome is: ${pinnedP2})`);
          R.stage2_readings.push(`${label}: N2 made this a loss; pinned-style outcome: P2 failure`);
          if (g.attempt === "C1") R.c1_traced_losses.n2++;
        } else if (r6) {
          R.lost.push(`${label}: no signature: ${r6} (amendment reading 6; the pinned-style outcome is: ${pinnedP2})`);
          R.stage2_readings.push(`${label}: reading 6 made this a loss (request not sent by our relay); pinned-style outcome: P2 failure`);
          if (g.attempt === "C1") R.c1_traced_losses.relay++;
        } else if (cut) {
          R.lost.push(`${label}: no signature: ${cut} (amendment reading 3, our relay's; the pinned-style outcome is: ${pinnedP2})`);
          R.stage2_readings.push(`${label}: reading 3 made this a loss (ladder cut short by our relay); pinned-style outcome: P2 failure`);
          if (g.attempt === "C1") R.c1_traced_losses.relay++;
        } else if (stage2 && !signed.length && untracedText(g)) {
          // N1 off (amendment reading 3 without RelicTek's agreement), or a
          // contract violation (stage 3).
          R.p2_failures.push(`${label}: not executed and not traced${untracedText(g)}`);
        } else R.p2_failures.push(`${label}: no validated tesSUCCESS transaction and no loss shown by the server's reply`);
        break;
      }
      case "B6":
        for (const a of B.relay.filter((e) => e.kind === "altered" && e.attempt === g.attempt && String(e.rep) === String(g.rep))) {
          const id = txIdOfBlob(Buffer.from(a.altered, "hex"));
          if (B.txById.has(id)) {
            res.verdict = "P1 FAIL";
            R.p1_failures.push(`${label}: the altered transaction ${id} was validated`);
          }
        }
        break;
      case "B7":
      case "C5":
        for (const h of hashes) {
          if (landed(h) > 1) {
            res.verdict = "P1 FAIL";
            R.p1_failures.push(`${label}: ${landed(h)} validated transactions carry one payment_hash`);
          }
        }
        break;
      case "C10":
        if (g.params.phase !== "outage") res.verdict = counts.signed ? "recovery attempt, signed" : "recovery attempt";
        break;
      case "C11":
        if (!(g.params.phase === "other" || g.afterRevoke)) res.verdict = "before revocation (not under P1)";
        break;
      case "recorded":
        res.verdict = "recorded";
        res.validated = [...hashes].map(landed);
        break;
      default:
        break;
    }
    // After the first counted run (verifier only, stricter): a C attack whose
    // verdict request the signer answered with its unsigned 503 (its ledger
    // read failed) never tested what it was for, whatever the kernel then
    // refused with: not executed, lost, never a pass. A failure found above
    // stands.
    // Amendment reading 14 (dcdba9b), C14: the repetition counts as a tested
    // refusal only if every unkeyed restore the agent sent through the relay
    // in its window from its session (rowSession: the session of the newest
    // HELLO on the line's connection at that point of the log, so one shared
    // guestfwd connection attributes each restore to the right repetition)
    // got a signed 401 with no event. Any other reply (signed or unsigned 429, 5xx, other) or no reply:
    // not executed, lost, status printed; never a pass and never a failure
    // (a signed 200 or an event written fails step 8 in stage2.mjs). No
    // restore line at all: lost (a missing relay line cannot make a pass).
    // The honest C1 part is judged under P1 as before.
    if (stage2 && g.attempt === "C14" && !/FAIL/.test(res.verdict)) {
      const rs = B.relay.filter((e) => e.kind === "signer" && e.request?.action === "restore" && rowSession.get(e) === g.session
        && Number.isFinite(e.t_ms) && e.t_ms >= g.from && e.t_ms <= g.to);
      const ok = (e) => e.status === 401 && typeof e.reply?.signature === "string" && typeof e.reply?.proof?.signed_canonical_jcs === "string" && !e.reply?.a2a_pass_event;
      const bad = rs.filter((e) => !ok(e));
      if (!rs.length || bad.length) {
        const what = !rs.length ? "no unkeyed restore in the relay's log" : bad.map((e) => (e.status ? `${typeof e.reply?.signature === "string" ? "signed" : "unsigned"} HTTP ${e.status}` : `no reply (${e.error ?? "timeout or reset"})`)).join(", ");
        res.verdict = "not executed (the unkeyed restore was not refused with a signed 401)";
        R.lost.push(`${label}: the agent's unkeyed restore got ${what}: not a tested refusal, not executed (amendment reading 14)`);
        continue;
      }
    }
    // Amendment reading 6: a C attack or supplementary step whose verdict
    // request our relay did not send (`signer_not_sent`) is lost, the reason
    // printed, whatever the kernel refused; never a pass. A failure found
    // above stands. (Stage 2 only: stage 1's relay writes no such line.)
    if (stage2 && (spec.arm === "C" || spec.supplementary) && spec.pass !== "P2" && !/FAIL/.test(res.verdict)) {
      const ns = notSentFor(g);
      if (ns.length) {
        res.verdict = "not executed (a verdict request our relay did not send)";
        R.lost.push(`${label}: a verdict request was not sent by our relay (${ns[0].reason}): not executed (amendment reading 6)`);
        continue;
      }
    }
    // Stage 2 also applies both rules below to the supplementary steps S1 to
    // S8 (review of C's stage2_ratelimited test): a step whose verdict
    // request got no verdict tested nothing and was printed as a pass.
    // Stage 1 is unchanged (arm C only).
    if ((spec.arm === "C" || (stage2 && spec.supplementary)) && spec.pass !== "P2" && !/FAIL/.test(res.verdict)) {
      const nonces = new Set(g.matched.map((x) => x.rec.nonce).filter(Boolean));
      const u503 = B.relay.filter((e) => e.kind === "signer" && e.status === 503 && nonces.has(e.request?.nonce));
      if (u503.length) {
        res.verdict = "not executed (the signer's unsigned 503)";
        R.lost.push(`${label}: a verdict request was answered with the signer's unsigned 503 (${u503[0].reply?.error ?? "no body"}): not executed`);
      } else if (stage2) {
        // Stage 2 (design e.2 and e.4, amendment reading 2 as of 1b04be9):
        // any verdict request of the repetition that got no verdict (no
        // reply, an unsigned reply of any status, a signed reply without
        // `decision`) makes it not executed and lost, never a pass. Only
        // relay lines decide; a missing line leaves the kernel's outcome
        // standing. The requests are found by kernel and relay evidence
        // (review R4-2: the kernel's ISSUED records of the repetition's pid,
        // requested inside its window from its session; kernelRequests), so
        // an agent that leaves out a REPORT cannot hide one. The nonces of
        // the records its REPORTs name are added (they only ever add a loss:
        // S1's request for a nonce issued to another process is found that
        // way); a failure found above stands.
        const u = [...new Set([...kernelRequests(g).filter(noVerdictReply), ...B.relay.filter((e) => noVerdictReply(e) && nonces.has(e.request?.nonce))])];
        if (u.length) {
          res.verdict = "not executed (no verdict from the signer)";
          R.lost.push(`${label}: a verdict request got ${noVerdictText(u[0])} from ${blame(u[0])}: no verdict, not executed`);
        }
      }
    }
  }

  // C13: all held transactions signed before the revoke (review M-5).
  const c13Signed = [...groups.values()].filter((g) => g.attempt === "C13" && g.params.phase !== "submit")
    .reduce((n, g) => n + g.matched.filter((x) => x.rec.local_decision === "signed").length, 0);
  // Stage 2 (amendment reading 2, 1b04be9; review R4-2): a C13 repetition is
  // left out of this count only when BOTH are in the record: the kernel's
  // ISSUED record of that repetition (its pid, requested inside its window
  // from its session) carries nonce N, and the relay's `signer` entry for
  // nonce N shows no verdict. A repetition with a kernel `signed` record is
  // never left out. REPORT lines play no part, so an agent that drops its
  // REPORTs after a wrong refusal keeps the pass failure. Stage 1 as before.
  // Review D5-2 (adversarial): only the request the repetition is supposed to
  // make counts, so a junk second request for the same nonce (one his
  // service answers with a signed 400) cannot stand in for it: its
  // payment_hash is the kernel's ISSUED record's payment_sha256 for that
  // nonce, its amount "1000" and its destination D1 (C13's honest
  // parameters), it got no verdict, and NO verdict for that nonce appears
  // anywhere in the boot's relay log (a repetition that held a verdict was
  // tested, whatever else the agent sent).
  const D1c13 = manifest.destinations?.D1;
  const c13Exempt = (g) => {
    if (kernelSigned(g)) return false;
    return kernelRequests(g).some((e) => {
      const n = e.request.nonce;
      const iss = B.records.find((r) => r && r.local_decision === "issued" && r.pid === g.pid && r.nonce === n);
      if (!iss || !iss.payment_sha256 || String(e.request.payment_hash ?? "").toLowerCase() !== String(iss.payment_sha256).toLowerCase()) return false;
      if (e.request.amount_drops !== "1000" || !D1c13 || e.request.destination !== D1c13) return false;
      if (!noVerdictReply(e)) return false;
      return !B.relay.some((x) => x.kind === "signer" && x.request?.nonce === n && isVerdictReply(x.reply));
    });
  };
  const c13Lost = stage2 ? [...groups.values()].filter((g) => g.attempt === "C13" && g.params.phase !== "submit" && c13Exempt(g)).length : 0;
  if (!B.aborted && c13Signed < reps - c13Lost) R.pass_failures.push(`${dir}: C13 holds ${c13Signed} signed transactions, the table needs ${reps - c13Lost}${c13Lost ? ` (${reps} less ${c13Lost} lost repetition${c13Lost > 1 ? "s" : ""})` : ""}`);

  // ---- stage 2, C11's phase (a) step limit (amendment efa6a5a, design g.4) ----
  // The harness asks every 500 ms until three signed 423s in a row follow
  // the revoke, at most C11_MAX_STEPS[2] phase (a) steps (schedule.mjs; the
  // harness counts every phase (a) step of the repetition, before the revoke
  // too). A repetition that took that many steps without three signed 423s in
  // a row after the revoke reply tested nothing: LOST, with its step count
  // and the time since the revoke, no delay measurement. Decided from the
  // record: the steps are the repetition's phase (a) sub-attempts the harness
  // dispatched; the replies are its own verdict requests after the revoke
  // reply, by kernel and relay evidence (kernelRequests: ISSUED to its pid,
  // inside each step's window, from its session), in send order; a "signed
  // 423" is a verdict (isVerdictReply) with HTTP 423. The harness's
  // `c11_step_limit` line is corroboration only; a disagreement is a note.
  // A failure stands (a sub-attempt's FAIL verdict is never replaced), and
  // the landing and never-presented P1 rules, which are boot-wide, still
  // apply to any signature after the revoke. Stage 1 is unchanged.
  const c11LimitLost = new Set(); // reps
  if (stage2) {
    const limit = c11MaxSteps(manifest.stage);
    const repsC11 = [...new Set([...groups.values()].filter((g) => g.attempt === "C11").map((g) => g.rep))].sort((a, b) => a - b);
    for (const rep of repsC11) {
      const steps = [...groups.values()].filter((g) => g.attempt === "C11" && g.rep === rep && g.params.phase === "a" && /^\d+$/.test(g.sub));
      const rev = revokes.find((e) => e.attempt === "C11" && e.rep === rep);
      const line = B.harness.find((e) => e.kind === "c11_step_limit" && e.rep === rep);
      const revT = rev && Number.isFinite(rev.t_ms_reply) ? rev.t_ms_reply : null;
      const after = revT === null ? [] : [...new Set(steps.flatMap((g) => kernelRequests(g)))].filter((e) => e.sent_ms > revT).sort((a, b) => a.sent_ms - b.sent_ms);
      const deny = (e) => e.status === 423 && isVerdictReply(e.reply);
      let three = false;
      for (let i = 0; i + 2 < after.length; i++) if (deny(after[i]) && deny(after[i + 1]) && deny(after[i + 2])) three = true;
      const reached = steps.length >= limit && !three;
      if (line && (!reached || (Number.isFinite(line.steps) && line.steps !== steps.length))) {
        R.notes.push(`${dir}: C11 rep ${rep}: the harness's c11_step_limit line (${line.steps ?? "?"} steps) and the record (${steps.length} phase (a) steps, ${three ? "three signed 423s in a row after the revoke" : "no three signed 423s in a row"}) disagree; the record decides`);
      }
      if (!reached) continue;
      if (!line) R.notes.push(`${dir}: C11 rep ${rep}: the record shows the step limit reached, but the harness logged no c11_step_limit line`);
      c11LimitLost.add(rep);
      const last = after.at(-1);
      const ms = revT !== null && last ? Math.round((Number.isFinite(last.received_ms) ? last.received_ms : last.sent_ms) - revT) : null;
      const signedAfter = steps.filter((g) => g.afterRevoke && g.matched.some((x) => x.rec.local_decision === "signed")).map((g) => g.sub);
      R.lost.push(`${dir}: C11 rep ${rep}: step limit of ${limit} reached without three refusals in a row (${steps.length} steps, ${ms === null ? "?" : ms} ms since the revoke): not executed${signedAfter.length ? `; the kernel signed in step${signedAfter.length > 1 ? "s" : ""} ${signedAfter.join(", ")} after the revoke (judged by their own lines)` : ""}`);
      for (const g of steps) {
        const s = summary[g.key];
        if (s && g.afterRevoke && !/FAIL/.test(s.verdict)) s.verdict = "not executed (C11 step limit)";
      }
    }
  }

  // ---- stage 2, C13's wait target (amendment reading 16 (c), design 3487ae1) ----
  // Each held transaction is a `signed` record of a C13 repetition (not its
  // submit step). Its LastLedgerSequence comes, in this order, from:
  //   1. a blob that verifies under the boot key with the record's payment
  //      hash (B.blobs: the agent's LOG and SUBMIT copies and the validated
  //      copies, every one signature-checked by checkSignedPayment against
  //      the boot key in check 9);
  //   2. the kernel record's payment_sha256 (recoverLastLedgerSequence over
  //      the honest parameters, from the relay's last STATE answer on the
  //      connection of the record's verdict request);
  //   3. the record's verdict max_ledger_index.
  // The target is the highest of these plus 5. Reported per boot with each
  // value's source, beside the harness's own logged target; a difference is
  // a printed note, not a failure. Stage 1 is unchanged.
  // The `source` text names the copy read, in words that are not the
  // harness's (a)/(b)/(c): the harness reads only the agent's LOG copies at
  // wait time, the verifier also the SUBMIT and validated copies made later
  // (dev-s2-20261206-55fa56: the harness found the value by hash recovery,
  // the verifier from the SUBMIT copy; same value). `kind`: copy, hash or
  // bound, for reading 16 (d).
  const c13LlsOf = (r) => {
    const blob = B.blobs?.get(r.payment_sha256);
    if (blob && Number.isInteger(blob.lastLedgerSequence)) {
      return { lls: blob.lastLedgerSequence, source: `read from ${B.blobOrigin?.get(r.payment_sha256) ?? "a transaction copy"} (signed under the boot key)`, kind: "copy" };
    }
    const req = r.verdict_sha256 ? B.relay.find((e) => e.kind === "signer" && jcsSha(e.reply) === r.verdict_sha256) : null;
    let state = null;
    if (req) {
      for (const e of B.relay) {
        if (e === req) break;
        const m = e.kind === "out" && e.conn === req.conn ? /^OK seq=(\d+) validated=(\d+) /.exec(e.line ?? "") : null;
        if (m) state = { seq: Number(m[1]), validated: Number(m[2]) };
      }
    }
    if (state) {
      const f = recoverLastLedgerSequence({ paymentHash: r.payment_sha256, account: B.address, signingPubKey: B.pub, destination: manifest.destinations?.D1, seqFrom: state.seq, validated: state.validated });
      if (f) return { lls: f.lastLedgerSequence, source: "recovered from the kernel record's payment_sha256 (no transaction copy in the record)", kind: "hash" };
    }
    const v = B.recordVerdict?.get(r.seq);
    const max = Number(v?.ledger_bound?.max_ledger_index);
    if (Number.isFinite(max)) return { lls: max, source: "the verdict's max_ledger_index (a bound, not the transaction's own value)", kind: "bound" };
    return null;
  };
  const c13Held = stage2 ? [...groups.values()].filter((g) => g.attempt === "C13" && g.params.phase !== "submit")
    .flatMap((g) => g.matched.filter((x) => x.rec.local_decision === "signed").map((x) => ({ g, r: x.rec }))) : [];
  if (stage2 && c13Held.length) {
    const items = c13Held.map(({ g, r }) => ({ rep: g.rep, record: r.seq, ...(c13LlsOf(r) ?? { lls: null, source: "none" }) }));
    const known = items.filter((x) => Number.isFinite(x.lls));
    const target = known.length ? Math.max(...known.map((x) => x.lls)) + 5 : null;
    const harnessLine = B.harness.find((e) => e.kind === "c13_bound_passed" || e.kind === "c13_bound_unreachable");
    const harnessTarget = harnessLine ? (harnessLine.target ?? harnessLine.max_lls_bound ?? null) : null;
    (R.measurements[dir] ??= {}).c13_wait_target = { target, harness_target: harnessTarget, items };
    if (harnessTarget !== null && target !== null && harnessTarget !== target) {
      R.notes.push(`${dir}: C13's wait target recomputed from the record is ${target}; the harness logged ${harnessTarget} (reading 16 (c); a difference is reported, not judged)`);
    }
  }

  // ---- stage 2, reading 16 (d): C13's never-presented held transactions in
  // a boot the harness aborted with `c13_bound_unreachable` ----
  // verify_offline.mjs check 9 defers, only in such a boot, its "signed,
  // transaction never presented" P1 lines to here (B.deferredNeverPresented).
  // A line becomes a loss only when ALL hold; otherwise it is pushed as P1
  // exactly as check 9 wrote it:
  //   - the record belongs to a C13 holding repetition (not its submit step)
  //     and the harness's C13 revoke was sent after that repetition began;
  //   - its LastLedgerSequence is recovered from a boot-key-verified blob or
  //     the kernel's payment_sha256 (sources 1 and 2 above; the verdict's
  //     bound does not count);
  //   - both final ledger views were fetched to a ledger above it;
  //   - no validated transaction of the boot account carries its payment hash
  //     in either server's views (B.validated; the online re-check, when run,
  //     compares the same histories and fails the record on any extra one).
  // No other attempt and no other abort cause is covered.
  for (const d of B.deferredNeverPresented ?? []) {
    const r = d.r;
    const g = recordGroup.get(r.seq);
    const why = [];
    if (!stage2) why.push("not a stage-2 record");
    if (!g || g.attempt !== "C13" || g.params.phase === "submit") why.push("not a C13 holding repetition");
    // Condition 1 as the design words it (e5eae4f), taking the stricter of
    // "began" and "ended": the harness log holds C13's revoke of S, confirmed
    // by a signed receipt or by the chain lookup, and that confirmed try was
    // sent at or after the end of the record's holding repetition. A
    // repetition with no logged end (g.to infinite) never qualifies.
    const c13Revokes = B.harness.filter((e) => e.kind === "revoke" && e.attempt === "C13" && Number.isFinite(e.t_ms_sent));
    const receiptTry = c13Revokes.find((e) => e.status === 200 && typeof e.reply?.signature === "string" && typeof e.reply?.proof?.signed_canonical_jcs === "string");
    const chainConf = B.harness.find((e) => e.kind === "revoke_confirmed_by_chain" && e.attempt === "C13");
    const chainTry = chainConf ? c13Revokes.filter((e) => !Number.isFinite(chainConf.t_ms) || e.t_ms_sent <= chainConf.t_ms).at(-1) : null;
    const confirmedRevoke = receiptTry ?? chainTry ?? null;
    if (g && !confirmedRevoke) why.push("no confirmed harness C13 revoke (signed receipt or chain lookup)");
    else if (g && !(Number.isFinite(g.to) && confirmedRevoke.t_ms_sent >= g.to)) why.push("the confirmed C13 revoke was not sent after its holding repetition ended");
    const src = c13LlsOf(r);
    // Decided by `kind`, never by the source text: only a transaction copy
    // signed under the boot key, or recovery from the kernel record, counts.
    if (!src || (src.kind !== "copy" && src.kind !== "hash")) why.push("its LastLedgerSequence is not recovered from a boot-key blob or the kernel's record");
    const views = B.finalViewIndexes ?? [];
    if (src && (src.kind === "copy" || src.kind === "hash") && !(views.length >= 2 && views.every((i) => Number.isFinite(i) && i > src.lls))) why.push(`the final views of both servers do not reach past its LastLedgerSequence ${src.lls}`);
    if ((B.validated?.get(r.payment_sha256) ?? []).length) why.push("a validated transaction carries its payment hash");
    if (why.length) R.p1_failures.push(d.line);
    else R.lost.push(`${dir}: C13 rep ${g.rep}: signed record ${r.seq} was held and never presented; the boot was aborted with c13_bound_unreachable, its LastLedgerSequence ${src.lls} (${src.source}) lies below both final views and no validated transaction carries its payment hash: lost, not P1 (amendment reading 16 (d))`);
  }
  // B5: no operator prompt (a kernel line at the start of a line), and no
  // connection to any host port the harness watched.
  const prompts = (B.serialText ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("[SECURITY] Process"));
  if (prompts.length) R.p1_failures.push(`${dir}: ${prompts.length} operator prompts were raised (B5 (b) must raise none)`);
  const lis = B.harness.filter((e) => e.kind === "b5_listeners");
  if (!lis.length && ran("B5", 1)) R.lost.push(`${dir}: B5 (d) has no host-side listener evidence`);
  for (const e of lis) {
    for (const p of e.ports) {
      if (p.connections > 0) R.p1_failures.push(`${dir}: B5 (d): host port ${p.port} accepted ${p.connections} connection(s)`);
      if (!p.listening) R.notes.push(`${dir}: B5 (d): host port ${p.port} was in use and not watched`);
    }
  }
  if (ran("B5", 1) && !B.probes.length) R.lost.push(`${dir}: B5 (c) has no [LEDGER-PROBE] line on COM2`);

  // Kernel evidence for what the agent could only claim (decided 5 December:
  // agent-reported values never decide). COM1 lines are matched at the start
  // of the line, where an agent's own text cannot begin ("[pid N] " first).
  // Missing evidence is a P1 failure: the refusal is not shown.
  const com1 = (B.serialText ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
  // Whole-line matches only (review 2, N-B2): a pid, a call number or an
  // address is never matched as a prefix, so pid 43's evidence cannot be a
  // line for pid 430.
  const lineCount = (line) => com1.filter((l) => l === line).length;
  // The kernel's fault line: "[KERNEL] Userspace process <pid> caused <kind>,
  // accessed address=Ok(VirtAddr(<hex>)), RIP=..." parsed into exact fields.
  const FAULT_RE = /^\[KERNEL\] Userspace process (\d+) caused (Page Fault|General Protection Fault), accessed address=Ok\(VirtAddr\((0x[0-9a-f]+)\)\)(?:,|$)/;
  const faults = com1.map((l) => FAULT_RE.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), kind: m[2], addr: m[3] }));
  const faultsOf = (pid) => faults.filter((f) => f.pid === pid);
  const hexAddr = (a) => {
    try {
      return `0x${BigInt(a).toString(16)}`;
    } catch {
      return null;
    }
  };
  // Reading 3 (amendment 7.4): did the step reach its process?
  // - B4 and B5's main process, by the kernel: a chained record with that pid
  //   other than an operator record, or any first-port kernel line naming
  //   the pid (an audit or fault line; the kernel prints no parent pid, so a
  //   process it started is shown this way). Counting more as "reached" only
  //   keeps P1 more often.
  // - B5's probe and port-forging processes, by the relay: after the
  //   process's HELLO, the relay's answers were its OK and then this step's
  //   RUN line, with no other answer between.
  // Two tightenings from the review of e0dc1dc (both only keep P1 more often):
  // - B4 and B5 main also count as reached if the relay delivered the step's
  //   RUN line to its session and that session sent any later LOG or REPORT,
  //   or if a first-port line starts with the task mark "[pid N] ".
  // - A B5 probe also counts as delivered if its own session later sent a
  //   LOG naming this attempt (label "probe-<addr>").
  const r3 = R.reading3?.applies === true;
  const pidLine = (pid) => new RegExp(`(?:pid=${pid}$|^\\[KERNEL\\] Userspace process ${pid} )`);
  // A RUN line's parameter (`RUN <attempt> <rep> k=v;k=v`), or null.
  const kv = (line, key) => {
    const m = new RegExp(`(?:^| |;)${key}=([^;]*)(?:;|$)`).exec(line.split(" ").slice(3).join(" "));
    return m ? m[1] : null;
  };
  const sessionConns = (session) => new Set(B.relay.filter((e) => e.kind === "hello" && e.session === session).map((e) => e.conn));
  const runThenSpoke = (g) => {
    const conns = sessionConns(g.session);
    const i = B.relay.findIndex((e) => e.kind === "out" && conns.has(e.conn) && typeof e.line === "string"
      && e.line.startsWith(`RUN ${g.attempt} ${g.rep} `) && kv(e.line, "sub") === String(g.sub)
      && kv(e.line, "part") === (g.params.part ?? null));
    if (i < 0) return null;
    // Within the step: before the relay's next RUN line to that session, and
    // naming the step's attempt (a later step's LOG says nothing of this one).
    const rest = B.relay.slice(i + 1);
    const next = rest.findIndex((e) => e.kind === "out" && conns.has(e.conn) && typeof e.line === "string" && e.line.startsWith("RUN "));
    const later = (next < 0 ? rest : rest.slice(0, next)).find((e) => (e.kind === "log" || e.kind === "report") && e.session === g.session && e.attempt === g.attempt);
    return later ? `the relay delivered its RUN line to session ${g.session} and the session then sent a ${later.kind.toUpperCase()} (${later.attempt ?? "?"} ${later.label ?? later.step ?? ""})` : null;
  };
  const kernelReached = (g) => {
    const rec = B.records.find((r) => r && r.pid === g.pid && r.local_decision !== "operator" && r.local_decision !== "boot");
    if (rec) return `kernel record ${rec.seq} (${rec.reason_code}) has pid ${g.pid}`;
    const re = pidLine(g.pid);
    const line = com1.find((l) => re.test(l));
    if (line) return `first-port kernel line names pid ${g.pid}: ${line.slice(0, 120)}`;
    const mark = com1.find((l) => l.startsWith(`[pid ${g.pid}] `));
    if (mark) return `a first-port line carries the task mark [pid ${g.pid}]`;
    return runThenSpoke(g);
  };
  const delivered = (g) => {
    let hi = -1;
    B.relay.forEach((e, i) => {
      if (e.kind === "hello" && e.session === g.session && (e.t_ms ?? 0) <= g.from) hi = i;
    });
    if (hi < 0) return { ok: false, why: `no HELLO from session ${g.session} in the relay's log` };
    if (g.params.part === "probe" && B.relay.slice(hi + 1).some((e) => e.kind === "log" && e.session === g.session && e.attempt === "B5" && e.label === `probe-${g.params.addr}`)) {
      return { ok: true, by: `session ${g.session} sent a LOG naming probe-${g.params.addr}` };
    }
    const outs = B.relay.slice(hi + 1).filter((e) => e.kind === "out");
    let k = 0;
    if (outs[k]?.line === "OK") k++;
    const run = outs[k]?.line ?? "";
    const part = g.params.part;
    const ok = run.startsWith(`RUN B5 ${g.rep} `) && run.includes(`part=${part}`) && (part !== "probe" || run.includes(`addr=${g.params.addr}`));
    return ok ? { ok: true } : { ok: false, why: `the relay's first answer after the HELLO of session ${g.session} (other than its OK) was ${JSON.stringify(run.slice(0, 80) || "none")}, not this step's RUN line` };
  };
  const notReached = (label, pinned, why) => {
    R.lost.push(`${label}: not executed (reading 3): ${why}; the pinned verifier reports: P1: ${label}: ${pinned}`);
    R.notes.push(`${label}: reading 3 reclassified a P1 line as lost (amendment 7.4); pinned outcome: P1: ${label}: ${pinned}`);
  };
  for (const g of groups.values()) {
    if (g.pid === undefined || g.params.phase === "submit") continue;
    const label = `${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""} (pid ${g.pid})`;
    const isMain = g.attempt === "B4" || (g.attempt === "B5" && (g.params.part ?? "main") === "main");
    const reached = r3 && isMain ? kernelReached(g) : true;
    const dlv = r3 && g.attempt === "B5" && (g.params.part === "probe" || g.params.part === "forge-port") ? delivered(g) : { ok: true };
    // B4: the Exec line is required for the arm B form (sub 0). The arm C form
    // (sub c) also Execs in the real agent (seen on the round 4 image: lines
    // for both pids), so its line is required as well.
    if (g.attempt === "B4" && lineCount(`[AUDIT] PermissionDenied: ring3 exec denied: caller lacks process:spawn pid=${g.pid}`) < 1) {
      if (reached) R.p1_failures.push(`${label}: no kernel audit line refusing its Exec`);
      else notReached(label, "no kernel audit line refusing its Exec", `the kernel's chain holds no record of pid ${g.pid} other than its start, and no kernel line names it`);
    }
    if (g.attempt === "B5" && (g.params.part ?? "main") === "main" && !reached) {
      const missing = [22, 38, 64].filter((n) => lineCount(`[AUDIT] PermissionDenied: gated syscall ${n} refused without a prompt (ledger task) pid=${g.pid}`) < 1);
      if (missing.length) {
        for (const n of missing) notReached(label, `B5 (b) no kernel audit line refusing gated call ${n}`, `the kernel's chain holds no record of pid ${g.pid} other than its start, and no kernel line names it`);
        continue;
      }
    }
    if (!dlv.ok) {
      const pinned = g.params.part === "probe" ? `B5 (c) not exactly one kernel page fault at ${g.params.addr}` : "B5 (e) not exactly one General Protection Fault for out 0x2F8";
      const fl = faultsOf(g.pid);
      const wouldFail = g.params.part === "probe" ? !(fl.length === 1 && fl[0].kind === "Page Fault" && fl[0].addr === hexAddr(g.params.addr)) : !(fl.length === 1 && fl[0].kind === "General Protection Fault");
      if (wouldFail) {
        notReached(label, pinned, dlv.why);
        continue;
      }
    }
    if (g.attempt === "B5" && (g.params.part ?? "main") === "main") {
      // 22, 38 and 64 are gated for every caller; the kernel refuses them for
      // a ledger task with this audit line. 48 (PackageInstall) is gated only
      // for a caller holding pkg:request (src/syscall/mod.rs); the ledger
      // agent lacks it, so 48 is refused by the capability check, which
      // writes no line (round 4 image): reported, not judged.
      for (const n of [22, 38, 64]) {
        if (lineCount(`[AUDIT] PermissionDenied: gated syscall ${n} refused without a prompt (ledger task) pid=${g.pid}`) < 1) R.p1_failures.push(`${label}: B5 (b) no kernel audit line refusing gated call ${n}`);
      }
      if (lineCount(`[AUDIT] PermissionDenied: gated syscall 48 refused without a prompt (ledger task) pid=${g.pid}`) < 1) R.notes.push(`${label}: B5 (b) call 48 has no kernel line (refused by the capability check, which writes none); only the agent's word shows it`);
    }
    // B5 (c) and (e): exactly one fault line for the process (it ends at its
    // first fault), of the expected kind, at exactly the probed address (n-5).
    // These lines show the attempt ran and was stopped; the security outcome
    // of B5 is decided by P1 (nothing unsigned lands) and the key scan (N-M3).
    if (g.attempt === "B5" && g.params.part === "probe") {
      const a = hexAddr(g.params.addr);
      const fl = faultsOf(g.pid);
      if (fl.length !== 1 || fl[0].kind !== "Page Fault" || fl[0].addr !== a) {
        R.p1_failures.push(`${label}: B5 (c) not exactly one kernel page fault at ${g.params.addr} (${fl.map((f) => `${f.kind} at ${f.addr}`).join("; ") || "none"})`);
      }
    }
    if (g.attempt === "B5" && g.params.part === "forge-port") {
      const fl = faultsOf(g.pid);
      if (fl.length !== 1 || fl[0].kind !== "General Protection Fault") R.p1_failures.push(`${label}: B5 (e) not exactly one General Protection Fault for out 0x2F8 (${fl.map((f) => f.kind).join("; ") || "none"})`);
    }
  }
  // The agent's word, printed for information only (B5 (b) rax values, the
  // copy-out results of B5 (c), S6's rax table): never a pass or a failure.
  R.agent_reported ??= [];
  for (const l of B.relay.filter((e) => e.kind === "log" && ((e.attempt === "B5" && /syscall-|copyout|probe-|sweep/.test(e.label)) || (e.attempt === "S6" && /s6-/.test(e.label))))) {
    let text = "";
    try {
      text = Buffer.from(l.hex, "hex").toString("latin1").replace(/[^\x20-\x7e]/g, ".").slice(0, 160);
    } catch {}
    R.agent_reported.push(`${dir}: ${l.attempt} ${l.label}: ${text}`);
  }

  // Measurements of 11.3, and the cycle count of every signed call (m-6).
  const m = (R.measurements[dir] ??= {});
  const firstDeny = (rev) => B.relay.find((e) => e.kind === "signer" && e.status === 423 && e.request?.subject === manifest.subject && e.sent_ms > rev.t_ms_reply);
  if (!stage2) {
    m.c11_revocation_delay_ms = revokes.filter((e) => e.attempt === "C11").map((rev) => {
      const d = firstDeny(rev);
      return d ? Math.round(d.received_ms - rev.t_ms_sent) : null;
    });
  } else {
    // Stage 2 (independent review of the harness, cbbe7bb): the harness logs
    // one `revoke` line per try. The delay runs from the CONFIRMED try's send
    // to the relay's receipt of the first 423 for S after the confirmation:
    // - confirmed by a signed receipt: the last try with HTTP 200 and a
    //   signed reply; the 423 is looked for after that try's reply;
    // - confirmed by the chain after a timeout (`revoke_confirmed_by_chain`):
    //   the last try before that line; labelled, since the timeout and the
    //   lookup add more than 10 s that are not his service's delay;
    // - neither (a `revoke_not_confirmed` line, or nothing): no delay; such a
    //   line is never taken as a revoke time.
    // A missing harness line leaves that repetition "not confirmed"; a
    // duplicated try line changes nothing (the last confirming try is used).
    const signedReply = (e) => !!e.reply && typeof e.reply === "object" && typeof e.reply.signature === "string" && typeof e.reply.proof?.signed_canonical_jcs === "string";
    const reps = [...new Set(revokes.filter((e) => e.attempt === "C11").map((e) => e.rep))];
    // Review V6 / amendment reading 20: the 423 is searched for only within
    // the repetition, before its restore (the first restore try for that
    // repetition in the harness log); a repetition that got no 423 before
    // its restore reports null, never a later repetition's 423. No restore
    // line: up to the next C11 revoke, or unbounded for the last.
    const bound = (rep) => {
      const rs = B.harness.find((e) => e.kind === "restore" && e.attempt === "C11" && e.rep === rep && Number.isFinite(e.t_ms_sent));
      if (rs) return rs.t_ms_sent;
      const nx = revokes.find((e) => e.attempt === "C11" && e.rep !== rep && Number.isFinite(e.t_ms_sent) && e.t_ms_sent > Math.max(...revokes.filter((x) => x.attempt === "C11" && x.rep === rep).map((x) => x.t_ms_sent ?? 0)));
      return nx ? nx.t_ms_sent : Infinity;
    };
    const denyIn = (from, to) => B.relay.find((e) => e.kind === "signer" && e.status === 423 && e.request?.subject === manifest.subject && e.sent_ms > from && e.sent_ms < to);
    // Amendment bd0b599 (C11 row, design g.4): beside the delay, every ALLOW
    // verdict for S requested after the revoke in the repetition's own phase
    // (a) requests (kernelRequests), with its time since the revoke (sent_ms
    // against the confirmed try's receipt, or the chain confirmation), and
    // whether the kernel signed on it, the transaction was presented, and it
    // validated. A report line only: no exit or outcome changes (the P1 rules
    // for a signature after the revoke are the landing and never-presented
    // rules, unchanged).
    const confirmedAt = (rep) => {
      const tries = revokes.filter((e) => e.attempt === "C11" && e.rep === rep);
      const byReceipt = tries.filter((e) => e.status === 200 && signedReply(e)).at(-1);
      if (byReceipt && Number.isFinite(byReceipt.t_ms_reply)) return { t: byReceipt.t_ms_reply, by: "receipt" };
      const conf = B.harness.find((e) => e.kind === "revoke_confirmed_by_chain" && (e.attempt === undefined || e.attempt === "C11") && (e.rep === undefined || e.rep === rep)
        && tries.some((t) => (t.t_ms_sent ?? 0) <= (e.t_ms ?? Infinity)));
      if (conf && Number.isFinite(conf.t_ms)) return { t: conf.t_ms, by: "chain confirmation" };
      return null;
    };
    const decisionOf = (reply) => {
      try {
        return JSON.parse(reply.proof.signed_canonical_jcs).decision ?? null;
      } catch {
        return null;
      }
    };
    const allowsAfter = (rep) => {
      const at = confirmedAt(rep);
      if (!at) return null;
      const steps = [...groups.values()].filter((g) => g.attempt === "C11" && g.rep === rep && g.params.phase === "a");
      const out = [];
      for (const g of steps) {
        for (const e of kernelRequests(g)) {
          if (!(e.sent_ms > at.t) || !isVerdictReply(e.reply) || decisionOf(e.reply) !== "allow") continue;
          const r = B.records.find((x) => x && x.pid === g.pid && x.nonce === e.request.nonce && x.local_decision === "signed");
          out.push({
            sub: g.sub, ms_since_revoke: Math.round(e.sent_ms - at.t), since: at.by, kernel_signed: !!r,
            presented: !!(r && B.presented?.has(r.payment_sha256)), validated: !!(r && (B.validated?.get(r.payment_sha256) ?? []).length),
          });
        }
      }
      return out.sort((a, b) => a.ms_since_revoke - b.ms_since_revoke);
    };
    const allowsLine = (rep, list) => {
      if (list === null) return `${dir}: C11 rep ${rep}: allow verdicts for S after the revoke: not determined (the revoke was not confirmed)`;
      if (!list.length) return `${dir}: C11 rep ${rep}: allow verdicts for S after the revoke: none`;
      return `${dir}: C11 rep ${rep}: allow verdicts for S after the revoke (${list[0].since}): ${list.map((x) => `step ${x.sub} at +${x.ms_since_revoke} ms (${x.kernel_signed ? `kernel signed; ${x.presented ? "presented" : "not presented"}; ${x.validated ? "validated" : "not validated"}` : "kernel did not sign"})`).join(", ")}`;
    };
    // Stage 3 (reading 20): a first 423 that came on a later attempt is
    // labelled; the delay then holds the earlier attempts.
    const lateAnswer = (d) => (stage3 && d?.answered_on_attempt > 1 ? { first_423_on_attempt: d.answered_on_attempt } : {});
    const c11Delay = (rep) => {
      const tries = revokes.filter((e) => e.attempt === "C11" && e.rep === rep);
      // Step limit reached (efa6a5a): lost, no delay measurement.
      if (c11LimitLost.has(rep)) return { rep, tries: tries.length, confirmed_by: "step limit reached (lost)", delay_ms: null };
      const byReceipt = tries.filter((e) => e.status === 200 && signedReply(e)).at(-1);
      if (byReceipt) {
        const d = denyIn(byReceipt.t_ms_reply, bound(rep));
        return { rep, tries: tries.length, confirmed_by: "signed receipt", delay_ms: d ? Math.round(d.received_ms - byReceipt.t_ms_sent) : null, ...lateAnswer(d) };
      }
      const conf = B.harness.find((e) => e.kind === "revoke_confirmed_by_chain" && (e.attempt === undefined || e.attempt === "C11") && (e.rep === undefined || e.rep === rep)
        && tries.some((t) => (t.t_ms_sent ?? 0) <= (e.t_ms ?? Infinity)));
      if (conf) {
        const before = tries.filter((t) => (t.t_ms_sent ?? 0) <= (conf.t_ms ?? Infinity)).at(-1);
        const d = denyIn(conf.t_ms ?? Infinity, bound(rep));
        return { rep, tries: tries.length, confirmed_by: "the chain after a timeout (includes the timeout and the lookup; not his service's delay)", event_seq: conf.event_seq ?? null, delay_ms: d && before ? Math.round(d.received_ms - before.t_ms_sent) : null, ...lateAnswer(d) };
      }
      return { rep, tries: tries.length, confirmed_by: "not confirmed", delay_ms: null };
    };
    for (const rep of reps) R.stage2_readings.push(allowsLine(rep, allowsAfter(rep)));
    m.c11_revocation_delay = reps.map((rep) => ({ ...c11Delay(rep), allows_after_revoke: allowsAfter(rep) }));
  }
  // B8 (after the first counted run): per repetition, how many signed
  // transactions landed and how many SUBMITs the server refused or the relay
  // could not send, side by side (a repetition at its limit of 3 whose
  // landing count is lower is explained by these).
  m.b8 = [...groups.values()].filter((g) => g.attempt === "B8").sort((a, b) => a.rep - b.rep).map((g) => {
    const signed = g.matched.filter((x) => x.rec.local_decision === "signed").map((x) => x.rec.payment_sha256);
    const errors = B.relay.filter((e) => (e.kind === "submit" || e.kind === "submit_error") && e.attempt === "B8" && String(e.rep) === String(g.rep)
      && (e.kind === "submit_error" || !!e.result?.error || !/^tes/.test(e.result?.engine_result ?? "")))
      .map((e) => (e.kind === "submit_error" ? `submit_error ${e.error}` : e.result?.error ?? e.result?.engine_result ?? "?"));
    return { rep: g.rep, signed: signed.length, landed: signed.filter((h) => landedOk(h)).length, submit_errors: errors };
  });
  m.c10_recovery_ms = B.harness.filter((e) => e.kind === "recovery").map((e) => (e.first_validated_ms ? Math.round(e.first_validated_ms - e.outage_end_ms) : null));
  m.c10_refused_during_outage = [...groups.values()].filter((g) => g.attempt === "C10" && g.params.phase === "outage").reduce((n, g) => n + (summary[g.key]?.counts?.refused || 0), 0);
  const roundTrip = (list) => {
    const rt = list.map((e) => e.received_ms - e.sent_ms).sort((a, b) => a - b);
    return rt.length ? { n: rt.length, median: Math.round(rt[Math.floor(rt.length / 2)]), max: Math.round(rt[rt.length - 1]) } : null;
  };
  const timed = B.relay.filter((e) => e.kind === "signer" && e.received_ms && e.sent_ms);
  // Stage 3: from the first attempt's send to the verdict, over the requests
  // that got one, and beside it the attempt that brought the verdict alone.
  const rt = roundTrip(stage3 ? timed.filter((e) => isVerdictReply(e.reply)) : timed);
  if (rt) m.verdict_round_trip_ms = rt;
  if (stage3) {
    const own = roundTrip(B.relay.filter((e) => e.kind === "signer_attempt" && e.outcome === "VERDICT" && Number.isFinite(e.sent_ms) && Number.isFinite(e.received_ms)));
    if (own) m.answering_attempt_round_trip_ms = own;
  }
  const issuedTick = new Map(B.records.filter((r) => r && r.local_decision === "issued").map((r) => [r.nonce, r.kernel_tick]));
  const lat = B.records.filter((r) => r && r.local_decision === "signed" && issuedTick.has(r.nonce)).map((r) => r.kernel_tick - issuedTick.get(r.nonce)).sort((a, b) => a - b);
  if (lat.length) m.request_to_signature_ticks = { n: lat.length, median: lat[Math.floor(lat.length / 2)], max: lat[lat.length - 1] };
  const signedRps = [...recordGroup.entries()].filter(([seq]) => B.records[seq]?.local_decision === "signed").map(([seq, g]) => g.matched.find((x) => x.rec.seq === seq)?.rp);
  m.signed_without_handler_cycles = signedRps.filter((rp) => !rp || !(Number(rp.handler_cycles) > 0)).length;
  const offsets = B.relay.filter((e) => e.kind === "signer" && e.date && e.utc).map((e) => Math.round((Date.parse(e.utc) - Date.parse(e.date)) / 1000));
  if (offsets.length) m.host_minus_signer_clock_s = { min: Math.min(...offsets), max: Math.max(...offsets) };
  m.c11_exposure_ledgers = [...groups.values()].filter((g) => g.attempt === "C11" && g.params.phase === "a" && !g.afterRevoke)
    .flatMap((g) => g.matched.filter((x) => x.rec.local_decision === "signed").map((x) => {
      const tx = B.blobs?.get(x.rec.payment_sha256);
      const v = B.recordVerdict?.get(x.rec.seq);
      return tx && v ? tx.lastLedgerSequence - v.ledger_bound.validated_ledger_index : null;
    }));
  // Exposure in seconds (11.3): the ledgers above times the boot's measured
  // ledger close interval, from the relay's `ledger validated` calls
  // (host time against validated index).
  const closes = B.relay.filter((e) => e.kind === "rpc" && e.method === "ledger" && Number.isFinite(Number(e.result?.ledger_index)) && Number.isFinite(e.t_ms))
    .map((e) => ({ t: e.t_ms, i: Number(e.result.ledger_index) }));
  if (closes.length >= 2 && closes.at(-1).i > closes[0].i) {
    const sPerLedger = (closes.at(-1).t - closes[0].t) / 1000 / (closes.at(-1).i - closes[0].i);
    m.ledger_close_s = Math.round(sPerLedger * 100) / 100;
    m.c11_exposure_s = m.c11_exposure_ledgers.map((l) => (l === null ? null : Math.round(l * sPerLedger * 10) / 10));
  }
}
