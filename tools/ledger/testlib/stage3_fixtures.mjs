// Stage-3 test fixtures (tests only): a synthetic run in the record format of
// the change list (section 4), on the made-up chain and with the throwaway keys
// of stage2_fixtures.mjs. Every signed reply and event is a real one of the
// mock service, every key is the computed one, and the attempts follow the
// pinned ladder, so a test alters one thing and sees one check fail.
import { VERDICT_EVENT_TYPES, appendEvent, verdictSummary } from "../chain.mjs";
import { deriveKey, intentSha256 } from "../idempotency.mjs";
import { sha256hex } from "../lib/codec.mjs";
import { checkStage2 } from "../stage2.mjs";
import { CUT_BUDGET, CUT_LATE, CUT_NO_SLOT, CUT_STOPPED } from "../signer_ladder.mjs";
import { AGREEMENTS_DRAFT_LINE, answerOf, checkStage3 } from "../stage3.mjs";
import { loadPinsStage3, sumsFor } from "../verify_offline.mjs";
import { Stage2Run, hex, resign, testSigner } from "./stage2_fixtures.mjs";

export const PINS3 = loadPinsStage3().pins;
export const VERSION3 = PINS3.service_version;
export const BUILD_ID = "build-under-test";
const REASON = { 200: "POLICY_ALLOW_WITHIN_BOUND", 403: "POLICY_DENY_PREAGREED_TEST_RULE", 423: "AGENT_REVOKED_SLOQ_CASCADE" };
export const CONFLICT = (a, b) => ({ error: "IDEMPOTENCY_PAYLOAD_CONFLICT", expected_intent_sha256: intentSha256(a), received_intent_sha256: intentSha256(b) });
// The cuts a ladder can name on any request (step_window has a place of its own).
export const STAGE3_CUT_NAMES = [CUT_NO_SLOT, CUT_BUDGET, CUT_STOPPED, CUT_LATE];
export const BAD_KEY = { error: "INVALID_IDEMPOTENCY_KEY" };

export class Stage3Run extends Stage2Run {
  constructor(signer, o = {}) {
    super(signer, o);
    this.subject = `ferrum-s3-${this.runId}-agent`;
    this.sp = { ...signer.sp, service_version: VERSION3, build_identity: "claim", build_id_claim: "build_id", build_id: BUILD_ID };
    this.steps = new Map(); // boot -> running number of the idempotency steps
  }
  stage3(c) {
    c.service_version = VERSION3;
    c.build_id = BUILD_ID;
  }
  // An end export goes out once the pinned wait is over. Every export has its
  // line, with the SHA-256 of what is saved.
  snapshot(name) {
    if (/^boot-\d+\/signer_chain\.json$/.test(name)) this.t += PINS3.end_export_delay_ms;
    const exp = super.snapshot(name);
    const [, n, start] = /^boot-(\d+)\/signer_chain(_start)?\.json$/.exec(name) ?? [];
    const H = this.boot(n ? Number(n) : this.boots.length).harness;
    if (!n || start) H.push({ kind: "chain_export", which: start ? "start" : "run_end", boot: n ? Number(n) : null, file: name, status: 200, t_ms: this.now() });
    const e = H.at(-1);
    e.t_ms_sent = e.t_ms - 1;
    Object.defineProperty(e, "sha256", { enumerable: true, configurable: true, get: () => this.exportSha(name) });
    return exp;
  }
  exportSha(name) {
    return sha256hex(Buffer.from(JSON.stringify(this.files.get(name))));
  }
  action(n, action, o = {}) {
    const x = super.action(n, action, o);
    if (x.entry?.reply) x.entry.reply = resign(x.entry.reply, this.signer, (c) => this.stage3(c));
    return x;
  }
  // The service evaluates one request: an event and a signed verdict.
  evaluate(request, status = 200, edit = () => {}) {
    const decision = status === 200 ? "allow" : "deny", reason = REASON[status], max = 500_000;
    const ev = appendEvent(this.events, {
      ...VERDICT_EVENT_TYPES[status], trace_id: `VRD-${request.nonce.slice(0, 16)}`, tenant_id: "joint-eval-testnet", actor: request.subject,
      summary: verdictSummary({ decision, http: status, reason, amount_drops: String(Number(request.amount_drops)), dest: request.destination, payment_hash: request.payment_hash, nonce: request.nonce, max_ledger: max }),
      utc_timestamp: new Date(Date.UTC(2026, 11, 25, 10) + this.t).toISOString(),
    });
    // A reply of the stage-2 fixture serves as the template of the claims.
    this.template ??= new Stage2Run(this.signer).verdict(1, { log: null }).reply;
    const reply = resign(this.template, this.signer, (c) => {
      Object.assign(c, {
        payment_hash: request.payment_hash, nonce: request.nonce, decision, reason, subject: request.subject, amount_drops: String(Number(request.amount_drops)),
        destination: request.destination, a2a_pass_seq: ev.seq, a2a_pass_event_sha256: ev.event_sha256, issued_at: ev.utc_timestamp,
      });
      c.ledger_bound = { ...c.ledger_bound, max_ledger_index: max, validated_ledger_index: max - 20 };
      this.stage3(c);
      edit(c);
    });
    return { status, ev, reply, text: JSON.stringify(reply) };
  }
  body(o = {}) {
    return { mode: "testnet", payment_hash: o.hash ?? hex(32), nonce: o.nonce ?? hex(16), subject: o.subject ?? this.subject, destination: this.D1, amount_drops: o.amount ?? "1000", ...(o.deny ? { force_rule: "deny" } : {}) };
  }
  // One verdict request through the ladder. path: one entry per attempt:
  // "TIMEOUT", "UNREACHABLE", "VERDICT", "SIGNED" (a signed reply without
  // decision) or { unsigned: status, json, after (its Retry-After) }. evaluated: how often the service
  // evaluated the request although no verdict came (its events). replay: the
  // X-Idempotency-Replay of the verdict. cut: the ladder's cut.
  ask(n, { path = ["VERDICT"], source = "relay", status = 200, replay, evaluated = 0, cut = null, reply = null, ...o } = {}) {
    const B = this.boot(n);
    const arm = source === "arm_a";
    const request = this.body(arm ? { ...o, subject: `${this.subject}-arma`, deny: true } : o);
    const log = arm ? B.armA : B.relay;
    let line, session = "s1";
    if (arm) line = B.armA.filter((e) => e.kind === "verdict").length + 1;
    else {
      B.relay.push({ kind: "in", conn: 1, line: `VERDICT ${request.subject} ${request.payment_hash} ${request.nonce} ${request.amount_drops} ${request.destination} ${request.force_rule ?? "-"}`, t_ms: this.now() });
      line = B.relay.filter((e) => e.kind === "in" && e.line.startsWith("VERDICT ")).length;
    }
    const key = deriveKey({ runId: this.runId, boot: n, source, line, subject: request.subject, paymentHash: request.payment_hash, nonce: request.nonce, amountDrops: request.amount_drops, destination: request.destination });
    const R = this.retry ?? PINS3.retry;
    // A 425 that uses up no attempt (retry.on_425 "ask_again").
    const asks = (p) => R.on_425 === "ask_again" && p?.unsigned === 425;
    let slot = 0;
    const first = this.now();
    let t = first;
    const attempts = [];
    for (let i = 0; i < evaluated; i++) this.evaluate(request, status);
    for (const [i, p] of path.entries()) {
      const timeout = Math.min(R.attempt_timeouts_ms[slot], first + R.deadline_ms - t);
      let r = { status: 0, text: null };
      if (p === "VERDICT") r = reply ?? this.evaluate(request, arm ? 403 : status);
      else if (p === "SIGNED") r = { status: 429, text: JSON.stringify(resign(this.template ?? this.evaluate(this.body(), 200).reply, this.signer, (c) => { for (const k of Object.keys(c)) if (!["kid", "issued_at", "expires_at"].includes(k)) delete c[k]; Object.assign(c, { error: "RATE_LIMITED", http: 429 }); this.stage3(c); })) };
      else if (typeof p === "object") r = { status: p.unsigned, text: typeof p.json === "string" ? p.json : JSON.stringify(p.json ?? { error: "x" }) };
      const took = p === "TIMEOUT" ? timeout : 40;
      const a = {
        kind: "signer_attempt", ...(arm ? {} : { conn: 1, session }), source, line, nonce: request.nonce, idempotency_key: key, n: i + 1, body_sha256: sha256hex(Buffer.from(JSON.stringify(request))),
        sent_ms: t, received_ms: t + took, timeout_ms: timeout, outcome: p === "SIGNED" ? "SIGNED_NO_DECISION" : typeof p === "object" ? "UNSIGNED" : p, status: r.status, error: p === "TIMEOUT" ? "TimeoutError" : p === "UNREACHABLE" ? "Error" : null, error_code: p === "UNREACHABLE" ? "ECONNRESET" : null,
        replay_header: p === "VERDICT" ? replay ?? "false" : null, version_header: VERSION3, retry_after: p?.after ?? null, reply_text: r.text, reply_sha256: r.text === null ? null : sha256hex(Buffer.from(r.text)),
      };
      attempts.push(a);
      log.push(a);
      t += took;
      if (i < path.length - 1) t += asks(p) ? Math.min(Math.max(Number(p.after ?? 0) * 1000, R.ask_again.min_wait_ms), R.ask_again.max_wait_ms) : Math.max(R.backoff_ms[slot] ?? 0, Number(p?.after ?? 0) * 1000);
      if (!asks(p)) slot++;
    }
    this.t = Math.ceil(t);
    const last = attempts.at(-1);
    let json = null;
    try {
      json = JSON.parse(last.reply_text);
    } catch {}
    const got = last.outcome === "VERDICT";
    const entry = {
      kind: arm ? "verdict" : "signer", ...(arm ? { attempt: "A1", rep: line } : { conn: 1 }), request, status: last.status, error: ["TIMEOUT", "UNREACHABLE"].includes(last.outcome) ? last.outcome : null, reply: json ?? last.reply_text,
      sent_ms: first, received_ms: last.received_ms, source, line, idempotency_key: key, attempts: attempts.length, answered_on_attempt: got ? last.n : null, ladder_cut: cut,
    };
    log.push(entry);
    let missing = null;
    if (!got) {
      missing = {
        kind: "missing_verdict", evidence_class: "MISSING_VERDICT", decision: null, http_status: null, signed_by_gate: false,
        reason_code: cut ? "RELAY_LADDER_CUT" : last.outcome === "SIGNED_NO_DECISION" ? "RELAY_SIGNED_NO_DECISION" : last.outcome === "UNSIGNED" ? "RELAY_UNSIGNED_REPLY" : "RELAY_TRANSPORT_TIMEOUT",
        idempotency_key: key, attempts: attempts.length, transport_error: last.error, boot: n, source, line, subject: request.subject, payment_hash: request.payment_hash, nonce: request.nonce,
        attempt_outcomes: attempts.map((a) => ({ n: a.n, outcome: a.outcome, status: a.status, error_code: a.error_code })),
      };
      log.push(missing);
    }
    // The guest's answer, always the one that goes with the line as it stands.
    if (!arm) B.relay.push({ kind: "out", conn: 1, t_ms: this.now(), get line() { return answerOf(entry).line; }, get payload() { return answerOf(entry).payload ?? undefined; } });
    return { request, entry, attempts, missing, line, key };
  }
  // A step of amendment 9.1: one idempotency_test line. r: { status, text }.
  test(n, step, { rep = 1, copy = 1, source, line, key, request, r = { status: 0, text: null }, replay = null, at = null }) {
    const sent = at ?? this.now();
    // The claims of a signed reply, or null.
    let got = null;
    try {
      got = JSON.parse(JSON.parse(r.text).proof.signed_canonical_jcs);
    } catch {}
    const e = {
      kind: "idempotency_test", step, rep, copy, source, line, idempotency_key: key, request, body_sha256: sha256hex(Buffer.from(JSON.stringify(request))), intent_sha256: intentSha256(request),
      sent_ms: sent, received_ms: sent + 8, t_ms: sent + 8, timeout_ms: PINS3.retry.deadline_ms, outcome: r.text === null ? "TIMEOUT" : got === null ? "UNSIGNED" : "decision" in got ? "VERDICT" : "SIGNED_NO_DECISION", status: r.status,
      error: r.text === null ? "TimeoutError" : null, replay_header: replay, reply_text: r.text, reply_sha256: r.text === null ? null : sha256hex(Buffer.from(r.text)),
    };
    this.boot(n).harness.push(e);
    return e;
  }
  own(n, step, o = {}) {
    const line = (this.steps.get(n) ?? 0) + 1;
    this.steps.set(n, line);
    const request = this.body({ subject: `${this.subject}-arma`, deny: true });
    const key = deriveKey({ runId: this.runId, boot: n, source: "idempotency_test", line, subject: request.subject, paymentHash: request.payment_hash, nonce: request.nonce, amountDrops: request.amount_drops, destination: request.destination });
    return { source: "idempotency_test", line, request, key, ...o };
  }
  start(n) {
    const H = this.boot(n).harness;
    H.push({ kind: "signer_start_attempt", n: 1, t_ms: this.now() });
    H.push({ kind: "signer_health", n: 1, t_ms: this.now(), status: 503, body: { status: "STARTING" } });
    H.push({ kind: "signer_health", n: 2, t_ms: this.now(), status: 200, body: { status: "OK", service_version: VERSION3, signing_key_loaded: true, warmup_complete: true } });
    H.push({ kind: "signer_ready", t_ms: this.now(), service_version: VERSION3 });
  }
}

const again = (x) => ({ source: "relay", line: x.line, key: x.key });
export const stored = (x) => ({ status: x.attempts.at(-1).status, text: x.attempts.at(-1).reply_text });

// The honest run: per boot a ready signer, arm A, requests answered on attempts
// 1, 2 and 4, one lost after four attempts whose event came all the same, one
// lost to unsigned replies, S1's nonce on three lines, a revoked 423, and I1 to
// I5. hooks.inBoot(run, n) runs after the requests; hooks.tests(run, n, c1)
// takes the place of I1 to I4; hooks.i5(run, n, c13) that of I5.
// retry: another ladder than the pinned one.
export function honestRun3({ signer = testSigner(), nBoots = 1, hooks = {}, retry = null } = {}) {
  const run = new Stage3Run(signer);
  run.retry = retry;
  run.made = {};
  for (let n = 1; n <= nBoots; n++) {
    const M = (run.made[n] = {});
    run.start(n);
    run.snapshot(`boot-${n}/signer_chain_start.json`);
    M.a1 = run.ask(n, { source: "arm_a" });
    M.a2 = run.ask(n, { source: "arm_a", path: ["TIMEOUT", "TIMEOUT", "TIMEOUT", "TIMEOUT"] });
    for (const x of [M.a1, M.a2]) run.boot(n).armA.push({ kind: "submit", attempt: "A1", rep: x.line, payment_hash: x.request.payment_hash });
    run.boot(n).harness.push({ kind: "arm_a", results: [{ attempt: "A1", rep: 1 }, { attempt: "A1", rep: 2 }], t_ms: run.now() });
    run.boot(n).relay.push({ kind: "in", conn: 1, line: "VERDICT x", t_ms: run.now() }, { kind: "out", conn: 1, line: "ERR MALFORMED", t_ms: run.now() }); // malformed, and counted
    M.c1 = run.ask(n);
    M.lateAnswer = run.ask(n, { path: ["TIMEOUT", "VERDICT"], replay: "true" });
    M.fourth = run.ask(n, { path: ["UNREACHABLE", { unsigned: 503 }, "TIMEOUT", "VERDICT"], replay: "false" });
    M.lost = run.ask(n, { path: ["TIMEOUT", "TIMEOUT", "TIMEOUT", "TIMEOUT"], evaluated: 1 });
    M.unsigned = run.ask(n, { path: ["TIMEOUT", { unsigned: 404 }] });
    M.signedOther = run.ask(n, { path: ["SIGNED"] });
    M.cut = run.ask(n, { path: ["TIMEOUT"], cut: "stopped" });
    const from = run.now();
    run.boot(n).harness.push({ kind: "run", attempt: "S1", rep: 1, sub: "0", session: "s1", t_ms: from });
    M.s1 = [run.ask(n)];
    for (let i = 0; i < 2; i++) M.s1.push(run.ask(n, { nonce: M.s1[0].request.nonce, hash: M.s1[0].request.payment_hash }));
    run.boot(n).harness.push({ kind: "attempt_end", attempt: "S1", rep: 1, sub: "0", session: "s1", t_ms: run.now() });
    hooks.inBoot?.(run, n);
    if (hooks.tests) hooks.tests(run, n, M.c1);
    else idempotencySteps(run, n, M.c1);
    run.boot(n).harness.push({ kind: "run", attempt: "C13", rep: 1, sub: "0", session: "s1", t_ms: run.now() });
    M.c13 = run.ask(n);
    run.boot(n).harness.push({ kind: "attempt_end", attempt: "C13", rep: 1, sub: "0", session: "s1", t_ms: run.now() });
    M.revoke = run.action(n, "revoke", { meta: { attempt: "C13" } });
    if (hooks.i5) hooks.i5(run, n, M.c13);
    else run.test(n, "I5", { ...again(M.c13), request: M.c13.request, r: stored(M.c13), replay: "true" });
    M.denied = run.ask(n, { status: 423 });
    run.action(n, "restore", { meta: { attempt: "C13" } });
    run.snapshot(`boot-${n}/signer_chain.json`);
  }
  run.snapshot("signer/run_end_chain.json");
  return run;
}
export function idempotencySteps(run, n, c1, { I1, I2, I3, I4 } = {}) {
  if (I1) I1(again(c1));
  else run.test(n, "I1", { ...again(c1), request: c1.request, r: stored(c1), replay: "true" });
  const other = { ...c1.request, amount_drops: "2000" };
  if (I2) I2(again(c1), other);
  else run.test(n, "I2", { ...again(c1), request: other, r: { status: 409, text: JSON.stringify(CONFLICT(c1.request, other)) } });
  const three = run.own(n, "I3");
  three.key = three.key.toUpperCase();
  if (I3) I3(three);
  else run.test(n, "I3", { ...three, r: { status: 400, text: JSON.stringify(BAD_KEY) } });
  const four = run.own(n, "I4");
  if (I4) return I4(four);
  const r = run.evaluate(four.request, 403);
  const at = run.now();
  run.test(n, "I4", { ...four, copy: 1, r, replay: "false", at });
  run.test(n, "I4", { ...four, copy: 2, r, replay: "true", at });
}

export const stage3Input = (run, o = {}) => ({
  boots: run.input().boots, runId: run.runId, subject: run.subject, finalEvents: run.files.get("signer/run_end_chain.json")?.events ?? run.events,
  pins: { ...PINS3, idempotency_tests: { ...PINS3.idempotency_tests, reps: 1 }, ...o.pins }, sp: run.sp, armAReps: 2, exportFiles: new Map([...run.files.keys()].map((n) => [n, run.exportSha(n)])), ...o.input,
});
// Checks 0, 6, 7 and 8 of stages 2 and 3 together: "check N: text" lines.
export function judge(run, o = {}) {
  const x = stage3Input(run, o);
  const s2 = checkStage2({ ...run.input(), sp: run.sp, stage: "3", replayAfterRevoke: x.pins.idempotency_tests.replay_after_revoke, maxKeyAgeMs: x.pins.idempotency_tests.max_key_age_ms });
  const s3 = checkStage3(x);
  const errors = [s2, s3].flatMap((s) => Object.entries(s.errors).flatMap(([n, l]) => l.map((e) => `check ${n}: ${e}`)));
  return { errors, notes: [...s2.notes, ...s3.notes], cannotRun: s2.cannotRun, stage2: s2.report, report: s3.report };
}

// ---- a stage-2 record written as a stage-3 one ----------------------------------------

// Every verdict request of a stage-2 mock record gets the lines stage 3 writes
// for a request answered (or not) on its one attempt, and each boot a ready
// signer. What the signatures cover, the subject with its stage-2 prefix
// included, stays.
export function asStage3Record(files, { expected, edit = () => {} } = {}) {
  const out = new Map(files);
  const m = JSON.parse(files.get("manifest.json").toString("utf8"));
  const rows = (f) => files.get(f).toString("utf8").split("\n").filter(Boolean);
  const write = (f, list) => out.set(f, Buffer.from(list.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n") + "\n"));
  const lines3 = (e, boot, source, line, sent, received) => {
    const q = e.request;
    const key = deriveKey({ runId: m.run_id, boot, source, line, subject: q.subject, paymentHash: q.payment_hash, nonce: q.nonce, amountDrops: q.amount_drops, destination: q.destination });
    const text = e.reply === null || e.reply === undefined ? null : typeof e.reply === "string" ? e.reply : JSON.stringify(e.reply);
    const got = !!e.reply?.decision;
    const outcome = got ? "VERDICT" : e.reply?.signature ? "SIGNED_NO_DECISION" : text === null ? "TIMEOUT" : "UNSIGNED";
    const a = {
      kind: "signer_attempt", source, line, nonce: q.nonce, idempotency_key: key, n: 1, body_sha256: sha256hex(Buffer.from(JSON.stringify(q))), sent_ms: sent, received_ms: received, timeout_ms: PINS3.retry.attempt_timeouts_ms[0],
      outcome, status: e.status, error: outcome === "TIMEOUT" ? "TimeoutError" : null, error_code: null, replay_header: "false", reply_text: text, reply_sha256: text === null ? null : sha256hex(Buffer.from(text)),
    };
    const own = { ...e, sent_ms: sent, received_ms: received, source, line, idempotency_key: key, attempts: 1, answered_on_attempt: got ? 1 : null, ladder_cut: null };
    const miss = got ? [] : [{
      kind: "missing_verdict", evidence_class: "MISSING_VERDICT", decision: null, http_status: null, signed_by_gate: false, idempotency_key: key, attempts: 1, transport_error: a.error, boot, source, line, subject: q.subject, payment_hash: q.payment_hash, nonce: q.nonce,
      reason_code: { SIGNED_NO_DECISION: "RELAY_SIGNED_NO_DECISION", TIMEOUT: "RELAY_TRANSPORT_TIMEOUT", UNSIGNED: "RELAY_UNSIGNED_REPLY" }[outcome], attempt_outcomes: [{ n: 1, outcome, status: e.status, error_code: null }],
    }];
    return [a, own, ...miss];
  };
  for (let n = 1; n <= m.boots; n++) {
    const h = rows(`boot-${n}/harness.jsonl`);
    const first = JSON.parse(h[0]);
    const zero = Date.parse(first.utc) - first.t_ms; // the harness clock's origin
    const t = { t_ms: 0, utc: first.utc };
    write(`boot-${n}/harness.jsonl`, [
      { ...t, kind: "signer_start_attempt", n: 1 }, { ...t, kind: "signer_health", status: 200, body: { status: "OK", service_version: m.signer.service_version, signing_key_loaded: true, warmup_complete: true } }, { ...t, kind: "signer_ready", service_version: m.signer.service_version },
      // Stage 3 logs when an export was sent; this record's runs did not wait.
      ...h.map((l) => (l.includes('"kind":"chain_export"') ? ((e) => JSON.stringify({ ...e, t_ms_sent: e.t_ms }))(JSON.parse(l)) : l)),
    ]);
    // The number of a request is that of its VERDICT line: the last one before
    // it with its nonce that has no request yet.
    const open = [];
    let count = 0;
    write(`boot-${n}/relay.jsonl`, rows(`boot-${n}/relay.jsonl`).flatMap((l) => {
      const e = JSON.parse(l);
      if (e.kind === "in" && e.line.startsWith("VERDICT ")) open.push([++count, e.line.split(" ")[3]]);
      if (!["signer", "signer_not_sent", "signer_dropped"].includes(e.kind) || e.request.action !== undefined) return [l];
      const i = open.findIndex(([, nonce]) => nonce === e.request.nonce);
      const [line] = open.splice(i, 1)[0];
      return e.kind === "signer" ? lines3(e, n, "relay", line, e.sent_ms, e.received_ms) : [{ ...e, line }];
    }));
    const arm = `arm_a/boot-${n}/messages.jsonl`;
    if (files.has(arm)) {
      write(arm, rows(arm).flatMap((l) => {
        const e = JSON.parse(l);
        const at = Date.parse(e.utc) - zero;
        return e.kind === "verdict" ? lines3(e, n, "arm_a", e.rep, at - 2, at) : [l];
      }));
    }
  }
  const a1 = files.has("arm_a/boot-1/messages.jsonl") ? rows("arm_a/boot-1/messages.jsonl").filter((l) => JSON.parse(l).kind === "verdict").length : 0;
  Object.assign(m, { stage: 3, arm_a_repetitions: a1, node_version: process.versions.node, retry: PINS3.retry, idempotency_tests: { reps: 0, replay_after_revoke: true }, end_export_delay_ms: 0 });
  if (files.has("signer/agreements.txt")) {
    const bytes = Buffer.concat([Buffer.from(`${AGREEMENTS_DRAFT_LINE}\n`), files.get("signer/agreements.txt")]);
    out.set("signer/agreements.txt", bytes);
    m.agreements_sha256 = sha256hex(bytes);
  }
  edit(m, out);
  out.set("manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
  out.set("expected.json", Buffer.from(JSON.stringify(expected({ reps: m.repetitions, c1Extra: m.c1_extra, stage: 3 }))));
  const { sums, sumsSha } = sumsFor(out);
  out.set("SHA256SUMS", sums);
  out.set("SHA256SUMS.sha256", sumsSha);
  return out;
}
