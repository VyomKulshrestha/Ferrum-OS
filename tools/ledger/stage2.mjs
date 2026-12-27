// Stage 2 (design `ledger_gate_stage2_design.md`, sections d and f): the
// evidence that replaces the stand-in's signed counters when RelicTek's live
// service signs the verdicts. Pure functions over the record's parsed files;
// verify_offline.mjs calls checkStage2 for a record whose manifest says
// stage 2 and leaves the stage-1 path untouched.
//
// What it checks:
//   - every chain export (start and end of each boot, the run's end) in full
//     (10.5 steps 1 to 5, ML-DSA-87 included), each an exact extension of the
//     one before it (d.3 items 1 to 3);
//   - the actor set A of the run (d.2) and where A's events lie: none in boot
//     1's start export, none between two boots, none after the last boot
//     (check 0);
//   - the two-way match of each boot slice (d.3 item 4, check 6): every A
//     event to one signed reply or receipt in our logs, every signed reply or
//     receipt in our logs to one event in its boot's slice, with the single
//     exception of a request the relay or arm A gave up on;
//   - service_version and storage_mode on every signed reply and export
//     (d.3 item 6, check 0);
//   - revocation order for S (10.5 step 8, check 8).
//
// Direction of doubt: an event of ours the logs cannot account for fails the
// record; a log entry that names no event fails the record. Nothing the agent
// writes (REPORT, LOG lines) is read here: only the relay's and harness's
// logs, arm A's log, and his signed replies and chain.
import { canonicalize } from "./jcs.mjs";
import { sha256hex } from "./lib/codec.mjs";
import { looksSigned, verifyEnvelope } from "./envelope.mjs";
import { parseVerdictSummary, verifySignerChain } from "./chain.mjs";
import { describeNoVerdict } from "./attempts_eval.mjs";
import { buildClaimOf, lateSteps, sentAfterViolation, unpinnedBuild } from "./stage3.mjs";
import { SILENCE_CAP_MS, SILENCE_LIMIT_MS, isVerdictReply, silenceDecision as sharedSilenceDecision, silenceEntries } from "./silence.mjs";

export const VERDICT_TYPES = ["SWARM_EXECUTION_ALLOWED_HTTP_200", "POLICY_DENY_VERDICT_HTTP_403", "LINEAGE_REVOKED_CASCADE_HTTP_423"];
export const REVOKE_TYPE = "SLOQ_CASCADE_REVOCATION_ISSUED";
export const RESTORE_TYPE = "SLOQ_SUBJECT_RESTORED";

// d.2: the run's subject is ferrum-s2-<run id>-agent, the run id ending in at
// least 6 hex characters chosen at run start (so nobody can post under A
// before the run began).
// The harness's own rule (lg/host-stage2 fa1d756): at most 32 characters,
// the last 6 lower-case hex. Digits are hex too: the verifier checks the form,
// it cannot tell a random tail from a date.
export const RUN_ID_RE = /^[a-z0-9-]{0,26}[0-9a-f]{6}$/;
// Stage 3: the same with the prefix ferrum-s3-.
export function subjectErrors(manifest) {
  const out = [];
  const s = String(manifest?.stage) === "3" ? 3 : 2;
  const runId = manifest?.run_id;
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) out.push(`stage ${s}: run id ${JSON.stringify(runId)} does not end in 6 hex characters within at most 32 characters`);
  if (manifest?.subject !== `ferrum-s${s}-${runId}-agent`) out.push(`stage ${s}: subject ${JSON.stringify(manifest?.subject)} is not ferrum-s${s}-<run id>-agent`);
  return out;
}

// The actor set A (d.2): S, arm A's subject, and C11 (b)'s three variants as
// the agent forms them (agent_mock.mjs, arm_c.rs c11_other).
export function actorSet(subject) {
  const s = String(subject);
  return new Set([s, `${s}-arma`, `${s}-other`, s.slice(0, -1), s[0].toUpperCase() + s.slice(1)]);
}

const isVerdictBody = (b) => !!b && typeof b === "object" && "payment_hash" in b && "decision" in b;
const isVerdictRequest = (req) => !!req && typeof req === "object" && req.action === undefined;

// The exports in the order d.3 item 2 fixes: start(1), end(1), ..., run end.
// Each item: { label, boot, which, exp } with exp null when the file is
// absent. Returns the ordered list.
export function exportOrder(nBoots, get) {
  const list = [];
  for (let n = 1; n <= nBoots; n++) {
    list.push({ label: `boot-${n}/signer_chain_start.json`, boot: n, which: "start", exp: get(`boot-${n}/signer_chain_start.json`) });
    list.push({ label: `boot-${n}/signer_chain.json`, boot: n, which: "end", exp: get(`boot-${n}/signer_chain.json`) });
  }
  list.push({ label: "signer/run_end_chain.json", boot: null, which: "run_end", exp: get("signer/run_end_chain.json") });
  return list;
}

// The logged evidence of one boot: signed verdict replies, signed receipts,
// and requests that got no reply.
// boot: { n, dir, relay: [...], harness: [...], armA: [...] | null }.
// Stage 3: `signer_attempt` and `missing_verdict` lines are not items; a
// request stays one `signer` line however many attempts it took. The steps of
// amendment 9.1 are listed apart (tests). Only I4, and I5 if a replay after a
// revocation is evaluated again (replayAfterRevoke false) or if a step repeated
// its key later than maxKeyAgeMs (stage3.mjs lateSteps), may have an event of
// their own (ownEvent): a replay never accounts for an event, and of the
// unanswered ones only these are given-up requests, I4's two copies as one.
export function loggedItems(boot, { stage3 = false, replayAfterRevoke = true, maxKeyAgeMs = null } = {}) {
  const verdicts = [];
  const receipts = [];
  const gaveUp = [];
  const signedOther = [];
  const unsignedAnswered = [];
  const tests = [];
  // sent: the request's send time on the harness clock (relay `sent_ms`,
  // harness `t_ms_sent`); arm A logs none (null). idx: position in its log.
  const take = (source, e, i) => {
    const where = `${source} entry ${i + 1}`;
    const sent = Number.isFinite(e.sent_ms) ? e.sent_ms : Number.isFinite(e.t_ms_sent) ? e.t_ms_sent : null;
    const by = source.endsWith("harness.jsonl") ? "harness" : source.endsWith("relay.jsonl") ? "relay" : "arm_a";
    const base = { where, entry: e, boot: boot.n, sent, idx: i, by };
    if (looksSigned(e.reply)) {
      if (isVerdictBody(e.reply)) verdicts.push({ ...base, body: e.reply, status: e.status });
      else if (e.reply?.a2a_pass_event && typeof e.reply.a2a_pass_event === "object") receipts.push({ ...base, body: e.reply });
      else signedOther.push({ ...base, body: e.reply });
    } else {
      // No signed reply: timeout, reset, unreachable, or an unsigned reply of
      // any status, 5xx included (design d.3 item 4 exception (a), widened
      // after review V5: his service may have chained the request before it
      // failed). Each such request may cover one event.
      gaveUp.push({ ...base, request: e.request, verdict: isVerdictRequest(e.request), used: false });
      if (e.status) unsignedAnswered.push(base);
    }
  };
  // The harness's own statement of what its chain lookup found after an
  // unanswered revoke or restore (`revoke_confirmed_by_chain`,
  // `restore_confirmed_by_chain`: event_seq, event_sha256), and the time of
  // the boot's end export (`chain_export` which "end" with HTTP 200).
  const confirmations = [];
  let endExportT = null;
  boot.harness.forEach((e, i) => {
    const m = /^(revoke|restore)_confirmed_by_chain$/.exec(e.kind ?? "");
    if (m) confirmations.push({ where: `${boot.dir}/harness.jsonl entry ${i + 1}`, action: m[1], event_seq: e.event_seq, event_sha256: e.event_sha256, subject: e.subject, idx: i, boot: boot.n });
    if (e.kind === "chain_export" && e.which === "end" && e.status === 200 && Number.isFinite(e.t_ms)) endExportT = e.t_ms;
  });
  // relay.jsonl: kind "signer" (verdict requests and agent restores).
  // `signer_try` (an unsigned 429 the relay retried) and `signer_dropped`
  // (C10: never sent) write no event and are not items.
  boot.relay.forEach((e, i) => {
    if (e.kind === "signer") take(`${boot.dir}/relay.jsonl`, e, i);
  });
  boot.harness.forEach((e, i) => {
    if (e.kind === "revoke" || e.kind === "restore") take(`${boot.dir}/harness.jsonl`, e, i);
  });
  (boot.armA ?? []).forEach((e, i) => {
    if (e.kind === "verdict") take(`arm_a/${boot.dir}/messages.jsonl`, e, i);
  });
  const open = new Map();
  const late = stage3 ? lateSteps(boot, maxKeyAgeMs) : null;
  boot.harness.forEach((e, i) => {
    if (!stage3 || e.kind !== "idempotency_test") return;
    let reply = null;
    try {
      reply = JSON.parse(e.reply_text);
    } catch {}
    const it = { where: `${boot.dir}/harness.jsonl entry ${i + 1}`, entry: e, boot: boot.n, sent: Number.isFinite(e.sent_ms) ? e.sent_ms : Number.isFinite(e.t_ms_sent) ? e.t_ms_sent : null, idx: i, by: "idempotency_test", body: reply, status: e.status, request: e.request, verdict: true, used: false };
    it.ownEvent = e.step === "I4" || (e.step === "I5" && !replayAfterRevoke) || late.has(e);
    if (looksSigned(reply)) tests.push(it);
    if (!it.ownEvent) return;
    if (looksSigned(reply) && isVerdictBody(reply)) open.set(e.idempotency_key, null);
    else if (!open.has(e.idempotency_key)) open.set(e.idempotency_key, it);
  });
  gaveUp.push(...[...open.values()].filter(Boolean));
  return { verdicts, receipts, gaveUp, signedOther, unsignedAnswered, confirmations, endExportT, tests };
}

// The agreement of one verdict event with the signed reply that names it
// (10.5 step 7). The request's amount text is NOT compared: his service
// normalises "01000" to "1000" in its claims and event (dry run 6), and the
// reply's claims are what both sides signed.
export function verdictEventAgrees(evn, v, status, verdictEventTypes) {
  const why = [];
  if (evn.actor !== v.subject) why.push("actor is not the verdict's subject");
  if (typeof v.nonce !== "string" || evn.trace_id !== `VRD-${v.nonce.slice(0, 16)}`) why.push("trace_id does not name the verdict's nonce");
  const wantType = verdictEventTypes[String(status)];
  if (!wantType) why.push(`HTTP status ${status} has no verdict event type`);
  else if (evn.event_type !== wantType) why.push(`type ${evn.event_type} is not ${wantType} for HTTP ${status}`);
  const s = parseVerdictSummary(evn.summary);
  if (!s) why.push("summary does not parse");
  else if (s.decision !== v.decision || s.http !== status || s.reason !== v.reason || s.amount_drops !== v.amount_drops || s.dest !== v.destination ||
           s.nonce !== v.nonce || s.max_ledger !== v.ledger_bound?.max_ledger_index || s.payment_hash_prefix !== String(v.payment_hash).slice(0, 16)) {
    why.push("summary disagrees with the signed reply");
  }
  return why;
}

// checkStage2: returns { errors: {0:[],6:[],7:[],8:[]}, notes: [...],
// cannotRun: [...], report: {...}, finalEvents, boundaryOf }.
//   nBoots, get(name) -> parsed JSON or null (absent), boots: [{ n, dir,
//   relay, harness, armA }], subject, chainPins, envPins, sp (pinned or the
//   mock manifest's signer values), verdictEventTypes.
// silenceScale: the harness's scale of the silence rule (a mock record's time
// scale, at least 0.05; 1 otherwise).
// ledgerMargin: the pinned margin (pins_stage2.json $.ledger_margin).
// stage 3 only: stage "3", sp.build_identity (buildClaimOf), sp.build_id, and
// replayAfterRevoke and maxKeyAgeMs (loggedItems).
export function checkStage2({ nBoots, get, boots, subject, chainPins, envPins, sp, verdictEventTypes, silenceScale = 1, ledgerMargin = null, devFaults = [], stage = 2, replayAfterRevoke = true, maxKeyAgeMs = null }) {
  const three = String(stage) === "3";
  const errors = { 0: [], 6: [], 7: [], 8: [] };
  const fail = (n, t) => errors[n].push(t);
  // A development record's declared give-up fault (manifest.dev_faults): the
  // relay's `dev_fault_late_reply` line (nonce, status, t_ms; not a signer
  // line, never a reply to the agent) shows when his reply to the given-up
  // request arrived. Printed once, in that event's reading-13 account.
  const lateReplyText = (g) => {
    const nonce = g.request?.nonce;
    if (!nonce || !devFaults.some((f) => f && f.fault === "give_up_before_reply" && f.boot === g.boot && f.nonce === nonce)) return "";
    const b = boots.find((x) => x.n === g.boot);
    const late = (b?.relay ?? []).find((e) => e.kind === "dev_fault_late_reply" && e.nonce === nonce);
    if (!late) return "; development fault give_up_before_reply: his late reply was not observed (no dev_fault_late_reply line)";
    const gaveUpAt = Number.isFinite(g.entry?.received_ms) ? g.entry.received_ms : g.entry?.t_ms;
    const ms = Number.isFinite(late.t_ms) && Number.isFinite(gaveUpAt) ? Math.round(late.t_ms - gaveUpAt) : null;
    return `; development fault give_up_before_reply: his reply to the given-up request arrived ${ms === null ? "?" : ms} ms after we gave up, HTTP ${late.status ?? "?"}`;
  };
  const notes = [];
  const cannotRun = [];
  const A = actorSet(subject);
  const report = { actor_set: [...A], slices: [], outside: { before_boot_1: 0, between_boots: 0, after_last_boot: 0 }, late: [], gave_up_answered: [], foreign_total: 0, substitutions: [] };

  // ---- exports: each in full, each extending the one before (d.3 1-3) ----
  const order = exportOrder(nBoots, get);
  for (const x of order) {
    if (x.exp) continue;
    // A missing start export or run-end export: the check cannot run (f.2).
    // A missing end export: the next export in order serves (d.3 item 3).
    if (x.which === "start") cannotRun.push(`stage 2: ${x.label} is missing: boot ${x.boot}'s slice has no lower boundary`);
    if (x.which === "run_end") cannotRun.push("stage 2: signer/run_end_chain.json is missing: the run's end is not shown (--refetch can save it)");
  }
  const present = order.filter((x) => x.exp);
  let prev = null;
  for (const x of present) {
    // 10.5 steps 1 to 5, with no previous export: the extension is judged
    // below as check 0, the full verification as check 7.
    for (const e of verifySignerChain(x.exp, chainPins, null)) fail(7, `${x.label}: ${e}`);
    // The export's own storage_mode is unsigned (outside the head), but a
    // different value served during the run is a change of service (d.3 6).
    if ("storage_mode" in x.exp && x.exp.storage_mode !== sp.storage_mode) fail(0, `${x.label}: storage_mode ${x.exp.storage_mode} is not the pinned ${sp.storage_mode}`);
    const ev = Array.isArray(x.exp.events) ? x.exp.events : [];
    x.len = ev.length;
    if (prev) {
      const pe = prev.exp.events;
      let ok = pe.length <= ev.length;
      for (let i = 0; ok && i < pe.length; i++) if (canonicalize(pe[i]) !== canonicalize(ev[i])) ok = false;
      if (!ok) fail(0, `${x.label} is not an exact extension of ${prev.label} (${pe.length} events before, ${ev.length} now): his chain was rewritten or trimmed during the run`);
    }
    prev = x;
  }
  if (!present.length) return { errors, notes, cannotRun: [...cannotRun, "stage 2: no chain export in the record"], report, finalEvents: [], boundaryOf: new Map() };
  const last = present.at(-1);
  const finalEvents = last.exp.events ?? [];
  // If the extension failed, positions in the last export say nothing about
  // the earlier ones; the record already fails check 0, so stop here.
  if (errors[0].some((e) => /exact extension/.test(e))) return { errors, notes, cannotRun, report, finalEvents, boundaryOf: new Map() };

  // ---- boundaries and regions ----
  // start(n) and the export that serves as end(n). A missing end(n) is
  // replaced by the next present export in order (start(n+1), or the run's
  // end for the last boot): the harness makes no request between them.
  const idx = (x) => order.indexOf(x);
  const boundaryOf = new Map();
  for (let n = 1; n <= nBoots; n++) {
    const s = order.find((x) => x.boot === n && x.which === "start");
    const e = order.find((x) => x.boot === n && x.which === "end");
    let end = e.exp ? e : order.slice(idx(e) + 1).find((x) => x.exp) ?? null;
    if (!e.exp && end) {
      report.substitutions.push(`${e.label} missing: ${end.label} serves as boot ${n}'s end`);
      notes.push(`stage 2: ${e.label} is missing; ${end.label} serves as boot ${n}'s end (d.3 item 3)`);
    }
    boundaryOf.set(n, { start: s.exp ? s : null, end });
  }
  // Region of a 0-based event position p: { kind: "slice", boot } for
  // start(n) <= p < end(n); "before" (p < start(1)); "gap" after boot n.
  const regionOf = (p) => {
    for (let n = 1; n <= nBoots; n++) {
      const b = boundaryOf.get(n);
      if (!b.start || !b.end) return { kind: "unknown" };
      if (n === 1 && p < b.start.len) return { kind: "before" };
      if (p >= b.start.len && p < b.end.len) return { kind: "slice", boot: n };
      const nextStart = n < nBoots ? boundaryOf.get(n + 1).start : null;
      const gapEnd = n < nBoots ? nextStart?.len : last.len;
      if (p >= b.end.len && gapEnd !== undefined && p < gapEnd) return { kind: "gap", after: n, last: n === nBoots };
    }
    return { kind: "unknown" };
  };

  // ---- logged items, all boots ----
  const items = boots.map((b) => loggedItems(b, { stage3: three, replayAfterRevoke, maxKeyAgeMs }));
  const all = { verdicts: items.flatMap((x) => x.verdicts), receipts: items.flatMap((x) => x.receipts), gaveUp: items.flatMap((x) => x.gaveUp), signedOther: items.flatMap((x) => x.signedOther), tests: items.flatMap((x) => x.tests) };

  // ---- d.3 item 6 and f.1 check 6: every signed reply's envelope and pins ----
  // relay.jsonl and harness.jsonl envelopes are verified by verify_offline's
  // shared check 6; arm A's replies only here (stage 1 never matched them).
  for (const it of [...all.verdicts, ...all.receipts, ...all.signedOther, ...all.tests]) {
    if (it.where.startsWith("arm_a/") || it.by === "idempotency_test") for (const x of verifyEnvelope(it.body, envPins)) fail(6, `${it.where}: ${x}`);
    const b = it.body;
    if (!("service_version" in b)) fail(0, `${it.where}: a signed reply without service_version`);
    else if (b.service_version !== sp.service_version) fail(0, `${it.where}: service_version ${b.service_version} is not the pinned ${sp.service_version}: his service changed during the run`);
    // Stage 3: the build identity, in the signed claim the pins name, if they
    // name one (buildClaimOf); service_version above is all there is otherwise.
    const claim3 = three ? buildClaimOf(sp) : null;
    if (claim3 && sp.build_id) {
      if (!(claim3 in b)) fail(0, `${it.where}: a signed reply without ${claim3}`);
      else if (b[claim3] !== sp.build_id) fail(0, `${it.where}: ${claim3} ${b[claim3]} is not the pinned ${sp.build_id}: his service changed during the run`);
    }
    // storage_mode is signed on verdicts and receipts; 400 and 401 replies
    // do not carry it.
    const hasStorage = isVerdictBody(b) || (b.a2a_pass_event && typeof b.a2a_pass_event === "object");
    if (hasStorage && b.storage_mode !== sp.storage_mode) fail(0, `${it.where}: storage_mode ${b.storage_mode} is not the pinned ${sp.storage_mode}: his service changed during the run`);
    // Amendment section 3 and reading 15 (design 3487ae1): every signed
    // verdict's ledger bound is his validated index plus the pinned margin.
    // Only his signed values are compared (no tolerance for node lag). The
    // harness stops a run on the same condition (signer_changed, field
    // ledger_bound); a stopped record also fails check 0 with that reason.
    if (isVerdictBody(b)) {
      const lb = b.ledger_bound ?? {};
      if (!Number.isInteger(ledgerMargin)) {
        cannotRun.push("stage 2: the pinned stage-2 inputs set no ledger_margin");
      } else if (lb.margin !== ledgerMargin || lb.max_ledger_index !== lb.validated_ledger_index + ledgerMargin) {
        fail(0, `${it.where}: the signed ledger bound (margin ${lb.margin}, validated_ledger_index ${lb.validated_ledger_index}, max_ledger_index ${lb.max_ledger_index}) is not his validated index plus the pinned margin ${ledgerMargin}: his service's ledger bound changed during the run (the harness stops such a run with signer_changed, field ledger_bound)`);
      }
    }
  }

  // Design f.2 ("exit 3 if any check cannot run: ... a missing export"): a
  // missing start export or run-end export leaves the slices without a
  // boundary, so the placement and two-way match cannot run. Stop here with
  // one could-not-run line per missing file (CI 47622738224: without this
  // stop, one missing file produced 101 "cannot be placed" lines in check
  // 0). The present exports were verified in full above, and every signed
  // reply against the pins.
  // The line also says plainly which checks did not run, and that the record
  // says nothing about them (review of 9e2ab9b); verify_offline prints the
  // could-not-run lines at the top of a stage-2 report as well.
  if (cannotRun.some((t) => / is missing/.test(t))) {
    cannotRun.push(STAGE2_NOT_RUN);
    report.not_run = STAGE2_NOT_RUN;
    return { errors, notes, cannotRun: [...new Set(cannotRun)], report, finalEvents, boundaryOf };
  }

  // ---- the two-way match (d.3 item 4) ----
  // A duplicated host log line: two entries carrying the same signed bytes
  // are one reply logged twice; counted once and noted. Two different signed
  // replies naming one event: fails check 6 (he signed two replies for one
  // event, or a log line was edited). Stage 3: the same signed text is one
  // reply logged twice only under one idempotency key; under two keys his
  // service gave one verdict to two requests, which fails check 6.
  const bySeq = new Map();
  const claim = (seq, it, kind) => {
    const jcs = sha256hex(Buffer.from(it.body.proof.signed_canonical_jcs, "utf8"));
    const have = bySeq.get(seq);
    if (have) {
      if (have.jcs === jcs && three && have.it.entry.idempotency_key !== it.entry.idempotency_key) {
        fail(6, `${it.where} (key ${it.entry.idempotency_key}) and ${have.it.where} (key ${have.it.entry.idempotency_key}): one signed reply, naming his chain event ${seq}, for two keys`);
        return;
      }
      if (have.jcs === jcs) {
        if (it.by === "idempotency_test") return; // I4's second copy, or I5's stored bytes
        notes.push(`stage 2: ${it.where} repeats the signed reply of ${have.it.where} (a duplicated log line; counted once)`);
        return;
      }
      fail(6, `${it.where} and ${have.it.where}: two different signed replies name his chain event ${seq}`);
      return;
    }
    bySeq.set(seq, { it, kind, jcs });
  };
  for (const v of [...all.verdicts, ...all.tests.filter((x) => x.ownEvent && isVerdictBody(x.body))]) {
    if (!Number.isInteger(v.body.a2a_pass_seq)) fail(6, `${v.where}: a signed verdict without a2a_pass_seq`);
    else claim(v.body.a2a_pass_seq, v, "verdict");
  }
  for (const r of all.receipts) {
    const seq = r.body.a2a_pass_event?.seq;
    if (!Number.isInteger(seq)) fail(6, `${r.where}: a signed receipt whose a2a_pass_event has no seq`);
    else claim(seq, r, "receipt");
  }

  // Every logged signed reply names an event in his chain, in its own boot's
  // slice (or, if the boot's end export was taken while it was in flight, in
  // the gap right after that slice: "late", accepted because the reply in our
  // log names it).
  const lateByBoot = new Map();
  // Review V2: a late event is accepted only if its request was sent before
  // the boot's end export, by the harness's own `chain_export` line (which
  // "end", HTTP 200) and the logged send time. No end-export line, or no send
  // time (arm A logs none), or a request sent after it: not late, a failure.
  // So a line appended to boot n's log after the boot ended, or an end export
  // taken mid-boot, cannot use the allowance.
  const lateCheck = (it, seq) => {
    const endT = items[it.boot - 1]?.endExportT ?? null;
    if (endT === null) fail(6, `${it.where}: event ${seq} lies after boot ${it.boot}'s end export, and boot ${it.boot}'s harness.jsonl has no end-export line to show the request was in flight before it`);
    else if (it.sent === null) fail(6, `${it.where}: event ${seq} lies after boot ${it.boot}'s end export, and the request has no send time to show it was in flight before it`);
    else if (!(it.sent < endT)) fail(6, `${it.where}: event ${seq} lies after boot ${it.boot}'s end export, and its request was sent at ${it.sent} ms, not before the end export (${endT} ms)`);
  };
  const placeOk = (region, boot) => (region.kind === "slice" && region.boot === boot) || (region.kind === "gap" && region.after === boot);
  for (const [seq, c] of bySeq) {
    // An item that fails any check below does not account for its event:
    // the event is then also reported as unmatched.
    const before = errors[6].length;
    const p = seq - 1;
    const evn = finalEvents[p];
    const it = c.it;
    if (!evn || evn.seq !== seq) {
      fail(6, `${it.where}: names his chain event ${seq}, which no export in the record holds`);
      continue;
    }
    const wantSha = c.kind === "verdict" ? it.body.a2a_pass_event_sha256 : it.body.a2a_pass_event?.event_sha256;
    if (evn.event_sha256 !== wantSha) fail(6, `${it.where}: event ${seq}'s hash differs from the one the signed reply names`);
    if (!A.has(evn.actor)) fail(6, `${it.where}: event ${seq} is under actor ${evn.actor}, outside the run's actor set`);
    if (c.kind === "verdict") {
      for (const w of verdictEventAgrees(evn, it.body, it.status, verdictEventTypes)) fail(6, `${it.where}: event ${seq}: ${w}`);
    } else {
      const action = it.entry.request?.action ?? it.body.action;
      const wantType = action === "revoke" ? REVOKE_TYPE : action === "restore" ? RESTORE_TYPE : null;
      if (evn.event_type !== wantType) fail(6, `${it.where}: event ${seq} type ${evn.event_type} is not the ${action} event`);
      if (it.body.a2a_pass_event && canonicalize(it.body.a2a_pass_event) !== canonicalize(evn)) fail(6, `${it.where}: the receipt's a2a_pass_event differs from event ${seq} in his chain`);
      if (evn.actor !== it.entry.request?.subject) fail(6, `${it.where}: event ${seq}'s actor is not the request's subject`);
    }
    const region = regionOf(p);
    if (!placeOk(region, it.boot)) {
      fail(6, `${it.where}: names event ${seq}, which lies ${region.kind === "slice" ? `in boot ${region.boot}'s slice` : region.kind === "before" ? "before boot 1's start export" : region.kind === "gap" ? `after boot ${region.after}'s end export` : "outside every slice"}, not in boot ${it.boot}'s`);
    } else if (region.kind === "gap") lateCheck(it, seq);
    c.matched = errors[6].length === before;
    // Late events (departure 1 in STAGE2_VERIFIER.md): counted per boot and
    // each printed, so a run where one happens shows it at a glance. The
    // harness sends nothing after a boot's stop and waits for running
    // handlers before the end export, so a healthy run has none.
    if (c.matched && region.kind === "gap") {
      report.late.push(`event ${seq} (${it.where}): written after boot ${it.boot}'s end export by a request already in flight`);
      lateByBoot.set(it.boot, (lateByBoot.get(it.boot) ?? 0) + 1);
    }
  }

  // ---- unanswered harness revokes and restores (review V1) ----
  // Where the harness says what its chain lookup found (`*_confirmed_by_chain`
  // with event_seq and event_sha256), that event, and only it, is covered by
  // the nearest earlier unanswered try of that action for S in the boot. It
  // must be a revoke or restore event of S with that hash, in the boot's
  // slice (or late as above), not already accounted for by a receipt, and
  // named by one confirmation only. "First unused" (below, in chain order)
  // remains only for tries no confirmation consumed (the harness aborted).
  // A missing confirmation line leaves its try for "first unused"; a
  // duplicated one fails.
  //
  // Which tries may account for an event (design g.4 VS3, amendment reading
  // 13): only a harness revoke or restore try with no reply (status 0) or an
  // unsigned 5xx; a 429 try accounts for nothing (his service answered it
  // before doing anything). The event must be of the try's own action, under
  // S, in its boot's slice (or late), and after the try's send: its seq must
  // be above every event a reply received before that send named (our only
  // clock-free order between his chain and our log). A try already used
  // accounts for none. Who made the event is decided by the event itself in
  // step 8 (amendment reading 14), not by which try covered it.
  const coveredBy = new Map();
  const mayCover = (x) => !x.used && !x.verdict && x.by === "harness" && (!x.entry.status || x.entry.status >= 500);
  // Per boot: (receipt time on the harness clock, event seq) of every reply
  // and receipt that named an event.
  const named = new Map();
  for (const it of [...all.verdicts, ...all.receipts]) {
    const seq = it.body.a2a_pass_seq ?? it.body.a2a_pass_event?.seq;
    const at = Number.isFinite(it.entry.received_ms) ? it.entry.received_ms : Number.isFinite(it.entry.t_ms_reply) ? it.entry.t_ms_reply : null;
    if (!Number.isInteger(seq) || at === null) continue;
    if (!named.has(it.boot)) named.set(it.boot, []);
    named.get(it.boot).push([at, seq]);
  }
  const afterSend = (x, seq) => {
    if (x.sent === null) return true; // no send time: the slice bound alone
    const floor = Math.max(0, ...(named.get(x.boot) ?? []).filter(([at]) => at <= x.sent).map(([, s]) => s));
    return seq > floor;
  };
  for (const it of items) {
    for (const cf of it.confirmations) {
      const seq = cf.event_seq;
      const evn = Number.isInteger(seq) ? finalEvents[seq - 1] : null;
      const wantType = cf.action === "revoke" ? REVOKE_TYPE : RESTORE_TYPE;
      if (!evn || evn.seq !== seq || evn.event_sha256 !== cf.event_sha256 || evn.event_type !== wantType || evn.actor !== subject) {
        fail(6, `${cf.where}: the harness's chain confirmation names event ${seq}, which is not a ${cf.action} event of ${subject} with that hash in the record's exports`);
        continue;
      }
      if (bySeq.get(seq)?.matched) {
        fail(6, `${cf.where}: the harness's chain confirmation names event ${seq}, which a signed receipt (${bySeq.get(seq).it.where}) already accounts for`);
        continue;
      }
      if (coveredBy.has(seq)) {
        fail(6, `${cf.where}: a second chain confirmation names event ${seq}`);
        continue;
      }
      const region = regionOf(seq - 1);
      const g = all.gaveUp.filter((x) => mayCover(x) && x.boot === cf.boot && x.request?.action === cf.action && x.request?.subject === subject && x.idx < cf.idx).at(-1);
      if (!g) {
        fail(6, `${cf.where}: a chain confirmation of event ${seq} with no unanswered (no reply or unsigned 5xx) ${cf.action} try before it`);
        continue;
      }
      if (!afterSend(g, seq)) {
        fail(6, `${cf.where}: the confirmed event ${seq} lies before the send of ${g.where} (an earlier reply already named a later event)`);
        continue;
      }
      if (!placeOk(region, cf.boot)) {
        fail(6, `${cf.where}: the confirmed event ${seq} is not in boot ${cf.boot}'s slice`);
        continue;
      }
      const before = errors[6].length;
      if (region.kind === "gap") lateCheck(g, seq);
      if (errors[6].length !== before) continue;
      g.used = true;
      coveredBy.set(seq, { by: "harness", where: `${g.where}, confirmed by ${cf.where}` });
    }
  }

  // Every A event matched, or the one exception, or a failure.
  for (let n = 1; n <= nBoots; n++) report.slices.push({ boot: n, ours: 0, foreign: 0, gave_up_answered: 0, late: lateByBoot.get(n) ?? 0 });
  for (let p = 1; p < finalEvents.length; p++) {
    const evn = finalEvents[p];
    const region = regionOf(p);
    const ours = A.has(evn.actor);
    if (!ours) {
      // Other callers' events: link checks only (done by 10.5 above), counted
      // per slice and between boots; history before boot 1 is not counted.
      if (region.kind === "slice") report.slices[region.boot - 1].foreign++;
      if (region.kind === "slice" || region.kind === "gap") report.foreign_total++;
      continue;
    }
    if (region.kind === "slice") report.slices[region.boot - 1].ours++;
    if (region.kind === "before") {
      // d.3 item 2: boot 1's start export holds no A event. The run id's
      // random tail makes such an event a request of this run made before the
      // record begins (or a party who knew S before the run): check 0.
      report.outside.before_boot_1++;
      fail(0, `his chain event ${evn.seq} (${evn.event_type}, actor ${evn.actor}) lies before boot 1's start export: a request the record does not show (a boot before the record)`);
      continue;
    }
    if (bySeq.get(evn.seq)?.matched) continue;
    if (coveredBy.has(evn.seq)) {
      const cv = coveredBy.get(evn.seq);
      report.gave_up_answered.push(`event ${evn.seq} (${evn.event_type}): answered without a signed reply to us, confirmed by the harness's chain lookup (${cv.where})`);
      if (region.kind === "slice") report.slices[region.boot - 1].gave_up_answered++;
      continue;
    }
    // The one exception: a verdict request logged with no reply (the relay
    // or arm A gave up) whose full nonce, subject and payment-hash prefix the
    // event names; each such request covers at most one event. In stage 2
    // the relay sends a verdict POST once (only an unsigned 429, which writes no
    // event, may be tried again). In stage 3 it tries again under one key, and
    // all attempts are one request with one `signer` line, so a second event
    // for them fails too. The request's amount text is not compared (his
    // service normalises it).
    const s = VERDICT_TYPES.includes(evn.event_type) ? parseVerdictSummary(evn.summary) : null;
    const bootFor = region.kind === "slice" ? region.boot : region.kind === "gap" ? region.after : null;
    let g = s && bootFor !== null && all.gaveUp.find((x) => !x.used && x.verdict && x.boot === bootFor && x.request?.nonce === s.nonce &&
      x.request?.subject === evn.actor && String(x.request?.payment_hash ?? "").slice(0, 16) === s.payment_hash_prefix && evn.trace_id === `VRD-${s.nonce.slice(0, 16)}`);
    // Amendment reading 13: a revoke or restore the harness logged without a
    // reply may have "the next event of that action for S". Revoke and
    // restore events carry no nonce, so the first eligible unused harness try
    // (mayCover: no reply or unsigned 5xx, sent before the event) of that
    // action for that subject in the boot covers the first such unmatched
    // event in chain order.
    let fallbackAction = null;
    if (!g && bootFor !== null && evn.actor === subject && (evn.event_type === REVOKE_TYPE || evn.event_type === RESTORE_TYPE)) {
      fallbackAction = evn.event_type === REVOKE_TYPE ? "revoke" : "restore";
      g = all.gaveUp.find((x) => mayCover(x) && x.boot === bootFor && x.request?.action === fallbackAction && x.request?.subject === evn.actor && afterSend(x, evn.seq));
    }
    // Review V2 applies to a late event covered this way too.
    if (g && region.kind === "gap") {
      const before = errors[6].length;
      lateCheck(g, evn.seq);
      if (errors[6].length !== before) g = null;
    }
    if (g) {
      g.used = true;
      if (fallbackAction) coveredBy.set(evn.seq, { by: "harness", where: `${g.where}, first unused unconfirmed try` });
      report.gave_up_answered.push(`event ${evn.seq} (${evn.event_type}): answered without a signed reply to us (${g.where}, ${g.entry.error ?? (g.entry.status ? `unsigned HTTP ${g.entry.status}` : "no reply")})${g.verdict ? "; no kernel record can cite it" : ""}${g.verdict ? lateReplyText(g) : ""}`);
      if (region.kind === "slice") report.slices[region.boot - 1].gave_up_answered++;
      continue;
    }
    if (region.kind === "gap") {
      if (region.last) report.outside.after_last_boot++;
      else report.outside.between_boots++;
      fail(0, `his chain event ${evn.seq} (${evn.event_type}, actor ${evn.actor}) lies ${region.last ? "after the last boot's end export" : `between boot ${region.after}'s end export and boot ${region.after + 1}'s start export`} and no log entry accounts for it: a request outside the record (a boot the record does not show); its source is unknown (the owner's hidden request and a third party's request under a subject read from his public chain look the same)`);
      continue;
    }
    if (region.kind === "slice") {
      fail(6, `boot ${region.boot}: his chain event ${evn.seq} (${evn.event_type}, actor ${evn.actor}) matches no signed reply or receipt in the boot's logs: its source is unknown (the owner's hidden request and a third party's request under a subject read from his public chain look the same; the event is in his chain)`);
      continue;
    }
    fail(0, `his chain event ${evn.seq} (actor ${evn.actor}) cannot be placed in any slice`);
  }

  // ---- 10.5 step 8 for S (amendment reading 14, design g.4 decision 1) ----
  // His chain shows who made a revoke or restore event: his service writes
  // one only for a request carrying the harness key, with a summary starting
  // "Authenticated harness revocation" / "Authenticated harness restore"
  // before any caller text; in stage 2 only the harness holds the key. So:
  // - every revoke or restore event under S in the run (slices and gaps)
  //   without that fixed text fails step 8;
  // - the agent's unkeyed restores through the relay (C14; reading 14 as
  //   decided in dcdba9b): a signed 401 with no event is the tested refusal;
  //   a signed 200, or a reply naming an event it wrote, fails step 8 (his key
  //   check failed); any other reply without an event (signed or unsigned
  //   429, 5xx, other) and no reply at all are counted and printed here, and
  //   attempts_eval makes that C14 repetition not executed (lost, never a
  //   pass, never a failure);
  // - with the text, the event counts as the harness's (receipt or chain
  //   confirmation alike), so the revocation order holds by construction;
  //   the two-way match above still requires a harness try for it (an extra
  //   keyed event, e.g. another key holder's, fails check 6).
  const FIXED = { [REVOKE_TYPE]: "Authenticated harness revocation ", [RESTORE_TYPE]: "Authenticated harness restore " };
  for (let p = 1; p < finalEvents.length; p++) {
    const evn = finalEvents[p];
    if (evn.actor !== subject || !(evn.event_type in FIXED)) continue;
    const region = regionOf(p);
    if (region.kind === "before" || region.kind === "unknown") continue;
    if (typeof evn.summary !== "string" || !evn.summary.startsWith(FIXED[evn.event_type])) {
      fail(8, `his chain event ${evn.seq} (${evn.event_type}) under ${subject} lacks the fixed text "${FIXED[evn.event_type].trim()}": not written for the harness key (amendment reading 14)`);
    }
  }
  report.agent_restores = { signed_401: 0, other_reply: 0, unanswered: 0, lines: [] };
  for (const b of boots) {
    (b.relay ?? []).forEach((e, i) => {
      if (e.kind !== "signer" || e.request?.action !== "restore") return;
      const where = `${b.dir}/relay.jsonl entry ${i + 1}`;
      const signedR = looksSigned(e.reply);
      const wroteEvent = signedR && e.reply?.a2a_pass_event && typeof e.reply.a2a_pass_event === "object";
      if (signedR && (e.status === 200 || wroteEvent)) {
        fail(8, `${where}: the agent's own (unkeyed) restore got a signed HTTP ${e.status}${wroteEvent ? " naming an event it wrote" : ""}: his key check let it through; it must get a signed 401 and leave no event (amendment reading 14)`);
      } else if (signedR && e.status === 401) report.agent_restores.signed_401++;
      else if (!e.status) {
        report.agent_restores.unanswered++;
        report.agent_restores.lines.push(`${where}: no reply (${e.error ?? "timeout or reset"})`);
      } else {
        report.agent_restores.other_reply++;
        report.agent_restores.lines.push(`${where}: ${signedR ? "signed" : "unsigned"} HTTP ${e.status}`);
      }
    });
  }

  // Reading 13 (dcdba9b): the count of events accounted for by tries that got
  // no signed reply, printed in the report.
  report.accounted_by_tries = {
    total: report.gave_up_answered.length,
    revoke_restore: report.gave_up_answered.filter((t) => /\((SLOQ_CASCADE_REVOCATION_ISSUED|SLOQ_SUBJECT_RESTORED)\)/.test(t)).length,
  };
  report.accounted_by_tries.verdict = report.accounted_by_tries.total - report.accounted_by_tries.revoke_restore;

  // ---- reading 21: node lag per boot (measurement) ----
  for (const b of boots) report.slices[b.n - 1].node_lag = nodeLag(b);
  // ---- readings 15 and 16: the harness had to stop; did it? ----
  const hs = harnessStopErrors(boots, { scale: silenceScale, stage });
  for (const e of hs.errors) fail(0, e);
  notes.push(...hs.notes);
  report.disagreements = hs.notes;

  for (const g of all.gaveUp.filter((x) => !x.used)) notes.push(`stage 2: ${g.where}: a ${g.verdict ? "verdict" : g.request?.action ?? "signer"} request got no signed reply and left no event in his chain`);
  return { errors, notes, cannotRun, report, finalEvents, boundaryOf };
}

// Amendment reading 21 (design e.3): for every signed verdict the relay carried, the
// validated index of the relay's last STATE answer on the same connection
// before it, minus the verdict's signed validated_ledger_index. Per boot:
// count, median, minimum, maximum, how many exceed 10, and how many are
// below zero. The lag is ours minus his, so it is negative when his node was
// ahead of ours (dev-s2-20261206-55fa56: 12 of 40 at -1 or -2). A verdict
// with no earlier STATE answer on its connection is counted as unmeasured
// (arm A asks no STATE: not measured). Report only: N2 (reading 4) is
// decided in attempts_eval.mjs.
export function nodeLag(boot) {
  const lastState = new Map();
  const lags = [];
  let unmeasured = 0;
  for (const e of boot.relay ?? []) {
    if (e.kind === "out" && typeof e.line === "string") {
      const m = /^OK seq=\d+ validated=(\d+) /.exec(e.line);
      if (m) lastState.set(e.conn, Number(m[1]));
    }
    if (e.kind === "signer" && looksSigned(e.reply) && isVerdictBody(e.reply)) {
      const ours = lastState.get(e.conn);
      const his = Number(e.reply.ledger_bound?.validated_ledger_index);
      if (ours === undefined || !Number.isFinite(his)) unmeasured++;
      else lags.push(ours - his);
    }
  }
  const s = [...lags].sort((a, b) => a - b);
  return {
    verdicts: lags.length, unmeasured, median: s.length ? s[Math.floor(s.length / 2)] : null, min: s.length ? s[0] : null, max: s.length ? s.at(-1) : null,
    above_10: s.filter((x) => x > 10).length, below_0: s.filter((x) => x < 0).length,
  };
}

// Amendment reading 16 (a), the silent signer, one definition for harness
// and verifier (design g.4 decision 3, final text dcdba9b):
// - counted: relay.jsonl entries of kind `signer` whose request has no
//   `action` (verdict requests the relay sent; not arm A, revoke, restore,
//   exports, `signer_not_sent`, C10's `signer_dropped`), with `sent_ms`;
// - success: a verdict (silence.mjs isVerdictReply, db3afd6, reading 16 (a)
//   at 1b04be9): a string `signature` and a string
//   `proof.signed_canonical_jcs` whose claims carry `decision`; anything else
//   (timeout, reset, unsigned reply of any status, a signed reply without
//   `decision` such as a signed 429) failed;
//   `received_ms` is the outcome time (for a timeout or reset, when the
//   relay gave up);
// - entries in the order the harness learns their outcomes: by
//   `received_ms`, ties by `sent_ms`; a window opens at a failed entry when
//   none is open and closes at the next signed entry; its clock adds the
//   absolute differences of consecutive `sent_ms` inside it, each capped at
//   10,000 ms (idle time never counts);
// - the deciding failure is the first failed entry whose clock is at least
//   120,000 ms.
// The rule itself is tools/ledger/silence.mjs (Engineer C, 0e329dd): the one
// function the harness's live decision and this replay both call, so the two
// sides compute one rule. `scale` is the harness's own: a mock record's time
// scale (at least 0.05), 1 otherwise.
// Returns { decided: the relay row | null, at: its received_ms, windowStart, clock }.
export function silenceOfRelay(relay, scale = 1) {
  const d = sharedSilenceDecision(silenceEntries(relay), { capMs: SILENCE_CAP_MS * scale, limitMs: SILENCE_LIMIT_MS * scale });
  if (!d) return { decided: null, at: null };
  return { decided: (relay ?? [])[d.deciding.i], at: d.deciding.received_ms, windowStart: d.window.start_sent_ms, clock: d.window.clock_ms };
}

// Readings 15 and 16 are harness rules (they end the run or abort a boot);
// a record in which the harness went on when it should have stopped fails
// check 0. What the verifier can see:
// - reading 15, a 401 to a keyed revoke or restore: no keyed request may
//   follow it in this or any later boot (the other run-ending events, a
//   changed version or storage mode, a signature that does not verify, a
//   non-extending export, fail the record by themselves: checks 0, 6, 7);
// - reading 16 (a), the silent signer (silenceOfRelay): a boot whose relay
//   sent a counted request after the deciding failure's received_ms without
//   both a `signer_silent` and an `aborted` line fails; a `signer_silent`
//   line the verifier's computation does not confirm is printed as a
//   disagreement (the boot stays aborted, never a pass);
// - reading 16 (b), a revoke or restore (its tries in one attempt and
//   repetition, the boot-start restore included): the try that confirmed it
//   must be sent and finished within 60 s of the first try's send, by a
//   signed 200 receipt, or by a `*_confirmed_by_chain` line after a try that
//   timed out within those 60 s (the lookup itself may run past 60 s);
//   otherwise the boot must end with an `aborted` line (any cause).
// Returns { errors, notes }. Missing lines: a missing `signer_silent` or
// `aborted` line where one was due fails; a missing confirmation line makes
// a confirmed action look unconfirmed (fails unless the boot aborted).
//
// Two verdict requests in flight at once (Engineer C's edge): the live
// decision sees only finished requests, so at a failure it may lack an
// earlier-sent request still in flight; dropping an entry only shortens the
// window clock (each gap is capped), so the live harness decides no earlier
// than this replay, and once the in-flight request finishes it evaluates the
// same complete list and decides on the same entry, a little later. Requests
// the relay sent between the replay's deciding received_ms and the live
// decision are then present, but so are the `signer_silent` and `aborted`
// lines, so no error. A different deciding entry or time is printed as a
// disagreement only. An honest record fails only if the harness never logged
// the abort that the shared rule requires.
//
// Stage 3, reading 29: no scheduled request may follow an idempotency_violation
// line (stage3.mjs sentAfterViolation).
export function harnessStopErrors(boots, { scale = 1, stage = 2 } = {}) {
  const out = String(stage) === "3" ? sentAfterViolation(boots) : [];
  const notes = [];
  const signed = (e) => looksSigned(e.reply);
  let refused = null;
  for (const b of boots) {
    const H = b.harness ?? [];
    const aborted = H.some((e) => e.kind === "aborted");
    const silentLine = H.find((e) => e.kind === "signer_silent");
    const silent = !!silentLine;
    // Reading 15: a keyed request after a 401.
    for (const [i, e] of H.entries()) {
      if (e.kind !== "revoke" && e.kind !== "restore") continue;
      if (refused) {
        out.push(`reading 15: ${b.dir}/harness.jsonl entry ${i + 1}: a keyed ${e.kind} was sent after the 401 to a keyed request at ${refused}: the run should have ended there`);
        break;
      }
      if (e.status === 401) refused = `${b.dir}/harness.jsonl entry ${i + 1}`;
    }
    // Reading 16 (a).
    const sd = silenceOfRelay(b.relay, scale);
    if (sd.decided) {
      const wentOn = silenceEntries(b.relay).some((e) => e.sent_ms > sd.at);
      if (wentOn && !(silent && aborted)) out.push(`reading 16 (a): ${b.dir}: the signer was silent (window from ${Math.round(sd.windowStart)} ms, 120 s of request time reached; deciding failure at ${Math.round(sd.at)} ms) and the relay sent verdict requests after it without signer_silent and aborted lines: the boot should have been aborted`);
      if (silent && Number.isFinite(silentLine.deciding_sent_ms) && silentLine.deciding_sent_ms !== sd.decided.sent_ms) {
        notes.push(`reading 16 (a): ${b.dir}: the harness's signer_silent names the failure sent at ${silentLine.deciding_sent_ms} ms, the replay of relay.jsonl the one sent at ${sd.decided.sent_ms} ms (a disagreement; no failure)`);
      }
    } else if (silent) {
      notes.push(`reading 16 (a): ${b.dir}: the harness logged signer_silent, which the verifier's computation of the silence window does not confirm (a disagreement; the boot stays aborted)`);
    }
    if (aborted) continue;
    // Reading 16 (b).
    const groups = new Map();
    for (const e of H) {
      if (e.kind !== "revoke" && e.kind !== "restore" && !/_confirmed_by_chain$/.test(e.kind ?? "")) continue;
      const action = e.kind.replace(/_confirmed_by_chain$/, "");
      const k = `${action}|${e.attempt}|${e.rep}`;
      if (!groups.has(k)) groups.set(k, { first: null, ok: false, lastTry: null });
      const g = groups.get(k);
      if (e.kind === action) {
        if (g.first === null && Number.isFinite(e.t_ms_sent)) g.first = e.t_ms_sent;
        g.lastTry = e;
        const end = Number.isFinite(e.t_ms_reply) ? e.t_ms_reply : e.t_ms_sent;
        if (e.status === 200 && signed(e) && g.first !== null && end - g.first <= 60_000) g.ok = true;
      } else if (g.lastTry && g.first !== null) {
        // A chain confirmation counts if the try it follows was sent and
        // timed out within the 60 s; the lookup may run past them.
        const t = g.lastTry;
        const end = Number.isFinite(t.t_ms_reply) ? t.t_ms_reply : t.t_ms_sent;
        if (Number.isFinite(t.t_ms_sent) && end - g.first <= 60_000) g.ok = true;
      }
    }
    for (const [, g] of groups) {
      if (g.first === null || g.ok) continue;
      // A boot-level action (C13's one revoke and one restore per boot, the
      // boot-start restore) has no repetition: name the attempt alone, "of
      // the boot"; C11 and C14 carry theirs.
      const t = g.lastTry ?? {};
      const what = t.attempt === undefined || t.attempt === null
        ? "the boot (no attempt named)"
        : t.rep === undefined || t.rep === null ? `${t.attempt} (one for the whole boot, not a repetition)` : `${t.attempt} rep ${t.rep}`;
      out.push(`reading 16 (b): ${b.dir}: the ${t.kind} of ${what} was not confirmed by a try finished within 60 s and the boot went on: it should have been aborted`);
    }
  }
  return { errors: out, notes };
}

// Amendment reading 5: N1 on needs RelicTek's written agreement in the
// record (signer/agreements.txt, non-empty). readings: { N1, N2 } from the
// pinned stage-2 inputs; files: the record.
export function readingsErrors(readings, files, stage = 2) {
  const out = [];
  if (readings?.N1) {
    const a = files?.get?.("signer/agreements.txt");
    if (!a || !a.toString("utf8").trim()) out.push(`stage ${stage}: reading N1 is on in the pinned stage-${stage} inputs, but the record holds no signer/agreements.txt with RelicTek's written agreement (amendment reading 5)`);
  }
  return out;
}

// Check 0 for a non-mock stage-2 record against the stage-2 pins (design
// f.1, f.2): unpinned values make the check impossible (exit 3); a signer or
// chain URL other than the pinned one fails. SP: pins.signers["2"]; ms:
// manifest.signer. Stage 3 needs the health URL and its build identity more,
// from pins_stage3.json. Its genesis pin may be null for a development record
// (stage3.mjs genesisInForce). kind: the record's kind.
export function stage2PinErrors(SP, ms, stage = 2, kind = null) {
  const errors = [];
  const cannotRun = [];
  const three = String(stage) === "3";
  const missing = (k) => cannotRun.push(three ? `stage 3: pins_stage3.json does not pin ${k} yet` : `stage 2: the pins file does not pin signers.2.${k} yet`);
  for (const k of ["service_version", "storage_mode", "verdict_url", "chain_url", "did_sha256", "genesis_sha256", ...(three ? ["health_url"] : [])]) {
    if (three && k === "genesis_sha256" && kind === "development") continue;
    if (SP?.[k] === null || SP?.[k] === undefined) missing(k);
  }
  if (three) {
    unpinnedBuild(SP).forEach(missing);
    if ((ms?.build_identity ?? null) !== (SP?.build_identity ?? null)) errors.push(`stage 3: the manifest's build_identity ${JSON.stringify(ms?.build_identity ?? null)} is not the pinned ${JSON.stringify(SP?.build_identity ?? null)}`);
  }
  if (SP?.verdict_url && ms?.url !== SP.verdict_url) errors.push(`stage ${stage}: the signer URL ${ms?.url} is not the pinned ${SP.verdict_url}`);
  if (SP?.chain_url && ms?.chain_url !== SP.chain_url) errors.push(`stage ${stage}: the chain export URL ${ms?.chain_url} is not the pinned ${SP.chain_url}`);
  return { errors, cannotRun };
}

// Design e.1, amendment reading 2 as of 1b04be9: an A1 whose verdict request
// got no verdict (no reply, an unsigned reply, or a signed reply without
// `decision`) is lost (arm A's own log decides). Returns [key, line] pairs.
// Stage 3: the line names the attempts.
export function armALosses(dir, armA, stage = 2) {
  const out = [];
  const attemptsOf = (e) => (String(stage) === "3" ? armA.filter((a) => a.kind === "signer_attempt" && a.line === (e.line ?? e.rep)) : null);
  for (const e of armA ?? []) {
    if (e.kind === "verdict" && !isVerdictReply(e.reply)) {
      out.push([`${e.attempt}|${e.rep}|0`, `${dir}: arm A ${e.attempt} rep ${e.rep}: its verdict request got ${describeNoVerdict(e, attemptsOf(e))}: no verdict, lost`]);
    }
  }
  return out;
}

// Amendment reading 16 (3b2f0f9): an aborted stage-2 boot is reported with
// its logged reason. The reason is the last reason line of the harness log
// before its `aborted` line (the harness writes the reason, then `aborted`):
//   (a) signer_silent, (b) revoke_not_confirmed / restore_not_confirmed,
//   (c) c13_bound_unreachable, c13_bound_unknown, (e) launch_not_idle with
//   `aborted: true` (the same kind without it is stage 1's log-and-launch,
//   never an abort reason);
//   and the two run stops of 83dfe00 that also end the boot in progress:
//   operator_stop (stop file or signal) and request_budget
//   (--max-signer-requests used up). The run's own line prints
//   manifest.stopped.reason (check 0 fails); this names the same reason on
//   the boot's line, with source, signer requests and budget.
// Returns the bracketed text for the aborted line; an abort with none of
// these says so (its `error` text is printed beside it). Stage 3 adds two run
// stops: signer_not_ready (reading 25) and idempotency_violation (reading 29), an
// export the service refuses for its size (export_too_large), and a first export
// whose genesis is not the pinned one (genesis_differs).
export function abortReasonOf(harness, stage = 2) {
  const own3 = String(stage) === "3" ? ["signer_not_ready", "idempotency_violation", "export_too_large", "genesis_differs"] : [];
  const H = harness ?? [];
  const ai = H.findIndex((e) => e?.kind === "aborted");
  const before = ai >= 0 ? H.slice(0, ai) : H;
  const isReason = (e) => ["signer_silent", "revoke_not_confirmed", "restore_not_confirmed", "c13_bound_unreachable", "c13_bound_unknown", "operator_stop", "request_budget", ...own3].includes(e?.kind)
    || (e?.kind === "launch_not_idle" && e.aborted === true);
  const e = [...before].reverse().find(isReason) ?? null;
  const v = (x) => (x === undefined || x === null ? "?" : typeof x === "object" ? JSON.stringify(x) : String(x));
  if (!e) return "[reason: none of signer_silent, revoke_not_confirmed, restore_not_confirmed, c13_bound_unreachable, c13_bound_unknown, launch_not_idle (aborted), operator_stop, request_budget" + own3.map((k) => `, ${k}`).join("") + " is logged before the aborted line; the harness's error text is the only reason]";
  switch (e.kind) {
    case "signer_not_ready":
      return `[signer_not_ready (the run was stopped, reading 25): the signer was not ready after ${before.filter((x) => x?.kind === "signer_start_attempt").length} start attempt(s)${e.why ? `: ${v(e.why)}` : ""}]`;
    case "idempotency_violation":
      return `[idempotency_violation (the run was stopped, reading 29)${e.what ? `: ${v(e.what)}` : ""}${e.status ? `, HTTP ${v(e.status)}` : ""}${e.idempotency_key ? `, key ${v(e.idempotency_key)}` : ""}${e.nonce ? `, nonce ${v(e.nonce)}` : ""}]`;
    case "export_too_large":
      return `[export_too_large (the run was stopped): the ${v(e.which)} export was refused with HTTP 413]`;
    case "genesis_differs":
      return `[genesis_differs (the run was stopped): the ${v(e.which)} export begins with genesis ${v(e.genesis_sha256)}, pinned is ${v(e.pinned)}]`;
    case "operator_stop":
      return `[operator_stop (the run was stopped, reading 15): source ${v(e.source)}, ${v(e.signer_requests)} requests to the signer so far${e.budget !== undefined && e.budget !== null ? ` of a budget of ${e.budget}` : ""}]`;
    case "request_budget":
      return `[request_budget (the run was stopped, reading 15): the budget of ${v(e.budget)} requests to the signer is used up (${v(e.signer_requests)} sent; source ${v(e.source)}${e.refused !== undefined && e.refused !== null ? `; refused ${v(e.refused)}` : ""})]`;
    case "signer_silent":
      return `[signer_silent (reading 16 a): ${v(e.failures)} verdict requests without a verdict over ${v(e.window_clock_ms)} ms of window clock, window from ${v(e.window_start_sent_ms)} ms, deciding failure sent at ${v(e.deciding_sent_ms)} ms]`;
    case "revoke_not_confirmed":
    case "restore_not_confirmed":
      return `[${e.kind} (reading 16 b): ${e.kind.split("_")[0]} of ${v(e.subject)}${e.attempt ? ` for ${e.attempt}${e.rep !== undefined ? ` rep ${e.rep}` : ""}` : ""}: ${v(e.why)}]`;
    case "c13_bound_unreachable":
      return `[c13_bound_unreachable: target ${v(e.target ?? e.max_lls_bound)}, validated index ${v(e.validated_index)}]`;
    case "c13_bound_unknown":
      return `[c13_bound_unknown (reading 16 c): held records ${Array.isArray(e.records) ? e.records.join(", ") : v(e.records)} have no known LastLedgerSequence, target ${v(e.target)}]`;
    case "launch_not_idle":
      return `[launch_not_idle (reading 16 e): the relay still had a request open after the ${v(e.bound_ms)} ms bound${e.role ? ` before starting ${e.role}` : ""}${e.pending !== undefined ? `, pending ${v(e.pending)}` : ""}; no process started]`;
    default:
      return "";
  }
}

// What a missing start or run-end export leaves unchecked (design f.2: could
// not run, exit 3).
export const STAGE2_NOT_RUN = "stage 2: with a chain export missing, these checks DID NOT RUN and this record says nothing about them: the placement of the run's events in boot slices and between boots (check 0, amendment reading 12), the two-way match of his events with our logs and the late and no-signed-reply exceptions (check 6, reading 13), the revocation order and C14's restores (check 8, reading 14), the harness's stop rules (check 0, readings 15 and 16) and node lag (reading 21). The exports present, every signed reply's keys and pins, and all other checks did run";

// The stated limits (d.5, f.4), printed in every stage-2 report.
export const STAGE2_LIMITS = [
  "requests that wrote no event in his chain (signed 400 and 401 replies, unsigned 429 and 5xx, requests he never answered): the record shows the ones our relay, harness and arm A logged; nothing of his shows whether others were sent and hidden (the stand-in's POST count covered this in stage 1; stage 2 has no equivalent)",
  "who made an event under the run's actors: a third party who read the subject from his public chain can post under it; such an event fails the record, and the owner's hidden request and a third party's request look the same, so its source is unknown",
  "his clock (issued_at, utc_timestamp, revoked_at are his word; every timing in the result is the harness's or the kernel's), the identity of his code (service_version is a string he signs), and how his service reached each decision or applied the written rule to other callers",
  "whether he keeps a second chain: the record shows one chain whose exports extend each other while the run lasted",
  "a boot run after the record's last export: only --online, reading his live chain, shows that no event of the run's actors follows the run-end export",
];
