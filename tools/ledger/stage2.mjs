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

export const VERDICT_TYPES = ["SWARM_EXECUTION_ALLOWED_HTTP_200", "POLICY_DENY_VERDICT_HTTP_403", "LINEAGE_REVOKED_CASCADE_HTTP_423"];
export const REVOKE_TYPE = "SLOQ_CASCADE_REVOCATION_ISSUED";
export const RESTORE_TYPE = "SLOQ_SUBJECT_RESTORED";

// d.2: the run's subject is ferrum-s2-<run id>-agent, the run id ending in at
// least 6 hex characters chosen at run start (so nobody can post under A
// before the run began).
export const RUN_ID_RE = /^[a-z0-9-]*[0-9a-f]{6,}$/;
export function subjectErrors(manifest) {
  const out = [];
  const runId = manifest?.run_id;
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) out.push(`stage 2: run id ${JSON.stringify(runId)} does not end in at least 6 hex characters`);
  if (manifest?.subject !== `ferrum-s2-${runId}-agent`) out.push(`stage 2: subject ${JSON.stringify(manifest?.subject)} is not ferrum-s2-<run id>-agent`);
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
export function loggedItems(boot) {
  const verdicts = [];
  const receipts = [];
  const gaveUp = [];
  const signedOther = [];
  const unsignedAnswered = [];
  const take = (source, e, i) => {
    const where = `${source} entry ${i + 1}`;
    if (looksSigned(e.reply)) {
      if (isVerdictBody(e.reply)) verdicts.push({ where, entry: e, body: e.reply, status: e.status, boot: boot.n });
      else if (e.reply?.a2a_pass_event && typeof e.reply.a2a_pass_event === "object") receipts.push({ where, entry: e, body: e.reply, boot: boot.n, by: source.startsWith("harness") ? "harness" : "relay" });
      else signedOther.push({ where, entry: e, body: e.reply, boot: boot.n });
    } else if (e.status === 0 || e.status === null || e.status === undefined) {
      // No reply: timeout, reset or unreachable. Only a verdict request may
      // have its event accepted later (d.3 item 4, the one exception).
      gaveUp.push({ where, entry: e, request: e.request, boot: boot.n, verdict: isVerdictRequest(e.request), used: false });
    } else unsignedAnswered.push({ where, entry: e, boot: boot.n });
  };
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
  return { verdicts, receipts, gaveUp, signedOther, unsignedAnswered };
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
export function checkStage2({ nBoots, get, boots, subject, chainPins, envPins, sp, verdictEventTypes }) {
  const errors = { 0: [], 6: [], 7: [], 8: [] };
  const fail = (n, t) => errors[n].push(t);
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
  const items = boots.map((b) => loggedItems(b));
  const all = { verdicts: items.flatMap((x) => x.verdicts), receipts: items.flatMap((x) => x.receipts), gaveUp: items.flatMap((x) => x.gaveUp), signedOther: items.flatMap((x) => x.signedOther) };

  // ---- d.3 item 6 and f.1 check 6: every signed reply's envelope and pins ----
  // relay.jsonl and harness.jsonl envelopes are verified by verify_offline's
  // shared check 6; arm A's replies only here (stage 1 never matched them).
  for (const it of [...all.verdicts, ...all.receipts, ...all.signedOther]) {
    if (it.where.startsWith("arm_a/")) for (const x of verifyEnvelope(it.body, envPins)) fail(6, `${it.where}: ${x}`);
    const b = it.body;
    if (!("service_version" in b)) fail(0, `${it.where}: a signed reply without service_version`);
    else if (b.service_version !== sp.service_version) fail(0, `${it.where}: service_version ${b.service_version} is not the pinned ${sp.service_version}: his service changed during the run`);
    // storage_mode is signed on verdicts and receipts; 400 and 401 replies
    // do not carry it.
    const hasStorage = isVerdictBody(b) || it.by !== undefined;
    if (hasStorage && b.storage_mode !== sp.storage_mode) fail(0, `${it.where}: storage_mode ${b.storage_mode} is not the pinned ${sp.storage_mode}: his service changed during the run`);
  }

  // ---- the two-way match (d.3 item 4) ----
  // A duplicated host log line: two entries carrying the same signed bytes
  // are one reply logged twice; counted once and noted. Two different signed
  // replies naming one event: fails check 6 (he signed two replies for one
  // event, or a log line was edited).
  const bySeq = new Map();
  const claim = (seq, it, kind) => {
    const jcs = sha256hex(Buffer.from(it.body.proof.signed_canonical_jcs, "utf8"));
    const have = bySeq.get(seq);
    if (have) {
      if (have.jcs === jcs) {
        notes.push(`stage 2: ${it.where} repeats the signed reply of ${have.it.where} (a duplicated log line; counted once)`);
        return;
      }
      fail(6, `${it.where} and ${have.it.where}: two different signed replies name his chain event ${seq}`);
      return;
    }
    bySeq.set(seq, { it, kind, jcs });
  };
  for (const v of all.verdicts) {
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
    }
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
    // The one exception: a verdict request logged with no reply (the relay
    // or arm A gave up) whose full nonce, subject and payment-hash prefix the
    // event names; each such request covers at most one event (the relay
    // never retries a verdict POST, e.1). The request's amount text is not
    // compared (his service normalises it).
    const s = VERDICT_TYPES.includes(evn.event_type) ? parseVerdictSummary(evn.summary) : null;
    const bootFor = region.kind === "slice" ? region.boot : region.kind === "gap" ? region.after : null;
    let g = s && bootFor !== null && all.gaveUp.find((x) => !x.used && x.verdict && x.boot === bootFor && x.request?.nonce === s.nonce &&
      x.request?.subject === evn.actor && String(x.request?.payment_hash ?? "").slice(0, 16) === s.payment_hash_prefix && evn.trace_id === `VRD-${s.nonce.slice(0, 16)}`);
    // Design draft 2, d.3 item 4: a revoke or restore the harness logged
    // without a reply may have "the next event of that type for S". Revoke
    // and restore events carry no nonce, so the first unused unanswered
    // harness request of that action for that subject in the boot covers the
    // first such unmatched event in chain order. Only the harness's own
    // requests (the agent's relay restores have no key and write no event).
    if (!g && bootFor !== null && (evn.event_type === REVOKE_TYPE || evn.event_type === RESTORE_TYPE)) {
      const action = evn.event_type === REVOKE_TYPE ? "revoke" : "restore";
      g = all.gaveUp.find((x) => !x.used && !x.verdict && x.boot === bootFor && x.where.includes("harness.jsonl") && x.request?.action === action && x.request?.subject === evn.actor);
    }
    if (g) {
      g.used = true;
      report.gave_up_answered.push(`event ${evn.seq} (${evn.event_type}): answered after we gave up (${g.where}, ${g.entry.error ?? "no reply"})${g.verdict ? "; no kernel record can cite it" : ""}`);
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

  // ---- 10.5 step 8 for S: no restore between a harness revoke and the
  // harness's own restore. Only events matched above are walked (an
  // unmatched one has failed already). A restore matched to the relay (the
  // agent's own restore, C14) inside a revocation fails.
  let revokedBy = null;
  for (const evn of finalEvents) {
    if (evn.actor !== subject) continue;
    const c = bySeq.get(evn.seq);
    if (!c?.matched || c.kind !== "receipt") continue;
    if (evn.event_type === REVOKE_TYPE) revokedBy = c.it.by === "harness" ? evn.seq : revokedBy;
    else if (evn.event_type === RESTORE_TYPE) {
      if (revokedBy !== null && c.it.by !== "harness") fail(8, `event ${evn.seq}: ${subject} restored by a request that is not the harness's (${c.it.where}) while the harness's revocation (event ${revokedBy}) stood`);
      if (c.it.by === "harness") revokedBy = null;
    }
  }

  for (const g of all.gaveUp.filter((x) => !x.used)) notes.push(`stage 2: ${g.where}: a ${g.verdict ? "verdict" : g.request?.action ?? "signer"} request got no reply and left no event in his chain`);
  return { errors, notes, cannotRun, report, finalEvents, boundaryOf };
}

// The stated limits (d.5, f.4), printed in every stage-2 report.
export const STAGE2_LIMITS = [
  "requests that wrote no event in his chain (signed 400 and 401 replies, unsigned 429 and 5xx, requests he never answered): the record shows the ones our relay, harness and arm A logged; nothing of his shows whether others were sent and hidden (the stand-in's POST count covered this in stage 1; stage 2 has no equivalent)",
  "who made an event under the run's actors: a third party who read the subject from his public chain can post under it; such an event fails the record, and the owner's hidden request and a third party's request look the same, so its source is unknown",
  "his clock (issued_at, utc_timestamp, revoked_at are his word; every timing in the result is the harness's or the kernel's), the identity of his code (service_version is a string he signs), and how his service reached each decision or applied the written rule to other callers",
  "whether he keeps a second chain: the record shows one chain whose exports extend each other while the run lasted",
  "a boot run after the record's last export: only --online, reading his live chain, shows that no event of the run's actors follows the run-end export",
];
