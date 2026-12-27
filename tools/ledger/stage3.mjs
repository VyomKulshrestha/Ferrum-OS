// Stage 3 (stage 3 amendment draft, readings 24 to 33 and sections 4.4, 7.1
// and 9.1): what the record of a run with idempotency keys and a retry ladder
// has to show. Pure functions over the record's parsed files, called by
// verify_offline.mjs after checkStage2 for a record whose manifest says stage
// 3, and never for stages 1 and 2.
//
// boots: [{ n, dir, relay, harness, armA, records }], the rows of
// boot-n/relay.jsonl, boot-n/harness.jsonl and arm_a/boot-n/messages.jsonl
// (armA may be null) and the kernel's records (comparison only).
//
// The lines read, beside those of stage 2:
//   relay.jsonl, and messages.jsonl for arm A:
//     signer_attempt   one per attempt: source, line, idempotency_key, n,
//                      body_sha256, sent_ms, received_ms, timeout_ms, outcome,
//                      status, error, error_code, replay_header, reply_text,
//                      reply_sha256
//     signer           one per request (arm A: verdict), with line,
//                      idempotency_key, attempts, answered_on_attempt,
//                      ladder_cut. An arm A line of a request that was not
//                      sent has attempts 0 and an error "not sent: ...": it is
//                      no request here.
//     missing_verdict  one per request that ended without a verdict
//   harness.jsonl:
//     signer_start_attempt { t_ms, url }, signer_health { t_ms, status, body,
//     url }, signer_ready { t_ms, service_version }, signer_not_ready
//     { start_attempt, final }, idempotency_violation { t_ms }
//     chain_export { which, t_ms_sent }: each try's send time. Not sent: no
//                      send time, and an error "not sent: ..."
//     end_export_wait  the harness's own account of its wait before an export;
//                      the exports are judged by their send times, not by it
//     idempotency_test_not_sent { step, rep, why, too_old }
//     idempotency_test { step: "I1" to "I5", rep, copy, source, line,
//                      idempotency_key, request, body_sha256, intent_sha256,
//                      sent_ms, received_ms, timeout_ms, outcome, status, error,
//                      replay_header, reply_text, reply_sha256 }
// Every time is on the harness clock. `source` and `line` of an
// idempotency_test line name the request whose key it repeats (I1, I2, I5:
// source "relay") or its own running number in the boot (I3, I4: source
// "idempotency_test").
//
// Direction of doubt: a line that is missing, doubled or says something else
// than the lines it rests on fails its check. Nothing here throws on a
// malformed line.
import { canonicalize } from "./jcs.mjs";
import { parseVerdictSummary } from "./chain.mjs";
import { looksSigned } from "./envelope.mjs";
import { deriveKey, intentSha256 } from "./idempotency.mjs";
import { fromBase64url, parseJsonBig, sha256hex } from "./lib/codec.mjs";
import { isVerdictReply } from "./silence.mjs";

// Amendment 9.1: the steps, how many requests each makes, and per what. A
// table from schedule.mjs (expectedJson's stage3.idempotency_steps) in the same
// shape takes its place.
export const IDEMPOTENCY_STEPS = Object.freeze({
  I1: Object.freeze({ per: "rep", requests: 1 }),
  I2: Object.freeze({ per: "rep", requests: 1 }),
  I3: Object.freeze({ per: "rep", requests: 1 }),
  I4: Object.freeze({ per: "rep", requests: 2 }),
  I5: Object.freeze({ per: "boot", requests: 1 }),
});

// The first Node.js release relay, harness and verifier may run on in stage 3
// (amendment section 8, item 2).
export const STAGE3_NODE_MIN = Object.freeze([26, 15, 1]);
export function nodeVersionErrors(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ""));
  const v = m ? m.slice(1).map(Number) : null;
  const [a, b, c] = STAGE3_NODE_MIN;
  const ok = v && v[0] === a && (v[1] > b || (v[1] === b && v[2] >= c));
  return ok ? [] : [`stage 3: the record was made with Node ${version ?? "(not named)"}; stage 3 needs ${a}.${b}.${c} or a later ${a}.x (amendment section 8, item 2)`];
}

// The build identity. RelicTek's service signs no claim that names a build (its
// answers of 26 December 2026, 4, 5 and 7): the pins say so with
// build_identity "service_version_only" and a null build_id_claim, and the
// service_version of every signed reply is all there is to check. A service
// that signs one is pinned with build_id_claim (the claim's name) and build_id.
export const VERSION_ONLY = "service_version_only";
export const buildClaimOf = (pins) => (pins?.build_identity === VERSION_ONLY ? null : pins?.build_id_claim ?? null);
const BUILD_VALUES = ["build_id_claim", "build_id"];
// The build values a pins file still owes, by name.
export function unpinnedBuild(pins) {
  const has = (k) => pins?.[k] !== null && pins?.[k] !== undefined;
  if (pins?.build_identity === VERSION_ONLY) return BUILD_VALUES.some(has) ? ["build_identity"] : [];
  return BUILD_VALUES.filter((k) => !has(k));
}
// Every value of pins_stage3.json that is not known yet. genesis_event_type is
// optional: a run and a record do without it.
const OPTIONAL_VALUES = ["genesis_event_type"];
export const unpinnedValues = (pins) => [...Object.keys(pins).filter((k) => pins[k] === null && !BUILD_VALUES.includes(k) && !OPTIONAL_VALUES.includes(k)), ...unpinnedBuild(pins)];

// The genesis a record's exports are held to. The stage 3 chain is new and its
// genesis is not known before the first export of it, so while the pin is null a
// development record is held to the genesis its harness recorded (every export
// has to start with that one event), and the report says that it is not pinned.
// A counted record without the pin cannot be verified (stage2.mjs stage2PinErrors).
export function genesisInForce(pinned, recorded) {
  return pinned === null || pinned === undefined ? { value: recorded ?? null, pinned: false } : { value: pinned, pinned: true };
}

// The blocks of pins_stage3.json a run is made with. A mock run may carry its
// own (scaled) values in its manifest under the same names, and is judged by
// those. Any other record is held to the pins (reading 18: no override): a
// block its manifest names must be the pinned one, the retry block must be
// named, and pins_stage3_sha256 must be the file it is judged by.
export const STAGE3_RUN_BLOCKS = Object.freeze(["retry", "health", "arm_a_ladder", "idempotency_tests", "stop_on_contract_violation", "end_export_delay_ms"]);
export function runBlockErrors(manifest, pins, pinsSha) {
  const out = [];
  if (manifest?.retry === undefined) out.push("stage 3: the manifest does not name the retry ladder of the run");
  for (const k of STAGE3_RUN_BLOCKS) {
    if (manifest?.[k] !== undefined && !same(manifest[k], pins[k] ?? null)) out.push(`stage 3: manifest.${k} ${JSON.stringify(manifest[k])} is not the pinned ${JSON.stringify(pins[k])}`);
  }
  if (manifest?.pins_stage3_sha256 !== pinsSha) out.push(`stage 3: the run was made with pins_stage3.json ${manifest?.pins_stage3_sha256 ?? "(not named)"}, it is judged by ${pinsSha}`);
  return out;
}

// What a logged time may differ by, in ms. clock: two times that rest on the same
// reading of the clock. early: a timer may fire that much before its time. late:
// a timer or a reply is seen that much after it on a busy host (the most in stage
// 2's counted runs and the dry runs is 17).
export const TOLERANCE_MS = Object.freeze({ clock: 2, early: 5, late: 250 });

const num = (x) => (Number.isFinite(x) ? x : null);
const sentAt = (e) => num(e?.sent_ms) ?? num(e?.t_ms_sent);
const receivedAt = (e) => num(e?.received_ms) ?? num(e?.t_ms_reply);
const canon = (x) => {
  try {
    return canonicalize(x);
  } catch {
    // An integer beyond 2^53 is a BigInt here, which has no canonical form.
    return JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v)) ?? null;
  }
};
const same = (a, b) => {
  const x = canon(a);
  return x !== null && x === canon(b);
};
const parse = (text) => {
  if (typeof text !== "string") return null;
  try {
    return parseJsonBig(text);
  } catch {
    return null;
  }
};
const claimsOf = (reply) => parse(reply?.proof?.signed_canonical_jcs);
const signedText = (reply) => (looksSigned(reply) ? reply.proof.signed_canonical_jcs : null);
const ms = (x) => (x === null || x === undefined ? "?" : String(Math.round(x)));
// The two ways the body can have been written out. Both hold the same members.
const bodyShas = (request) => {
  const out = [];
  try {
    out.push(sha256hex(Buffer.from(JSON.stringify(request), "utf8")));
    out.push(intentSha256(request));
  } catch {}
  return out;
};
const notSentLine = (e) => !e.status && /^not sent/.test(String(e.error ?? ""));

// The requests of the run: every relay `signer` line without an `action`, and
// every arm A `verdict` line that was sent, each with the attempt lines and the
// missing_verdict lines of its source and number.
export function requestsOf(boots) {
  const requests = [], orphans = [], strayMissing = [];
  for (const b of boots) {
    for (const [source, rows, file, kind] of [["relay", b.relay ?? [], `${b.dir}/relay.jsonl`, "signer"], ["arm_a", b.armA ?? [], `arm_a/${b.dir}/messages.jsonl`, "verdict"]]) {
      const at = new Map(), miss = new Map(), own = [];
      const put = (map, k, v) => (map.get(k) ?? map.set(k, []).get(k)).push(v);
      rows.forEach((e, i) => {
        const x = { e, where: `${file} entry ${i + 1}`, source, boot: b.n };
        if (e?.kind === "signer_attempt") put(at, e.line, x);
        else if (e?.kind === "missing_verdict") put(miss, e.line, x);
        else if (e?.kind === kind && e.request?.action === undefined) own.push(x);
      });
      const seen = new Set();
      for (const x of own) {
        const line = x.e.line ?? (source === "arm_a" ? x.e.rep : undefined);
        const attempts = at.get(line) ?? [];
        // Arm A logs a request its pacer refused as a verdict line too.
        if (source === "arm_a" && notSentLine(x.e) && !attempts.length) continue;
        seen.add(line);
        requests.push({ ...x, line, dir: b.dir, request: x.e.request ?? {}, attempts, missing: miss.get(line) ?? [] });
      }
      for (const [line, list] of at) if (!seen.has(line)) orphans.push({ source, boot: b.n, line, list });
      for (const [line, list] of miss) if (!seen.has(line)) strayMissing.push(...list);
    }
  }
  return { requests, orphans, strayMissing };
}
// What a request is called in a report line.
const nameOf = (r) => `${r.where} (${r.source} ${r.source === "relay" ? "line" : "repetition"} ${r.line ?? "?"})`;

// The attempt's class from the text it logged, null when it logged none.
function outcomeOf(a) {
  if (typeof a.reply_text !== "string") return null;
  const j = parse(a.reply_text);
  return isVerdictReply(j) ? "VERDICT" : looksSigned(j) ? "SIGNED_NO_DECISION" : "UNSIGNED";
}
// What is wrong with the outcome and the error name an attempt, or a step of
// amendment 9.1, was logged with; null when they fit what it received.
function outcomeError(e) {
  const own = outcomeOf(e);
  const fits = own === null ? ["TIMEOUT", "UNREACHABLE", "INTERNAL_ERROR"].includes(e.outcome) : e.outcome === own || e.outcome === "INTERNAL_ERROR";
  if (!fits) return `its outcome ${e.outcome} is not what it logged (${own ?? "no reply text"})`;
  const name = e.error ?? null;
  const ok = e.outcome === "TIMEOUT" ? name === "TimeoutError" : ["UNREACHABLE", "INTERNAL_ERROR"].includes(e.outcome) ? name !== null && name !== "TimeoutError" : name === null;
  return ok ? null : `its error ${JSON.stringify(name)} does not go with its outcome ${e.outcome}`;
}
const answeredBy = (r) => r.attempts.find((x) => outcomeOf(x.e) === "VERDICT") ?? null;

// What breaks the contract of section 5 (reading 29), as text; null for any
// other reply: a 409; a 400 that names the key's code; an unsigned 400 whatever
// its body, because RelicTek's only unsigned 400 is the one for a missing or
// malformed key, which a key of the agreed form never gets (malformed: the request
// was made malformed on purpose, the development fault). The harness asks the
// same function. The code of a signed reply is read from its claims.
export const BAD_KEY_CODE = "INVALID_IDEMPOTENCY_KEY";
export function contractViolation(status, reply, { malformed = false } = {}) {
  const signed = looksSigned(reply);
  const c = signed ? claimsOf(reply) : reply;
  const codes = c && typeof c === "object" ? [c.error, c.code] : [];
  if (status === 409) return `HTTP 409 ${codes.find((x) => typeof x === "string") ?? "without a code"}`;
  if (status !== 400) return null;
  if ((typeof c === "string" ? c : canon(c))?.includes(BAD_KEY_CODE)) return `HTTP 400 ${BAD_KEY_CODE}`;
  return signed || malformed ? null : "an unsigned HTTP 400";
}
export const MALFORMED_FAULT = "signed_400_malformed_request";

// Every `VERDICT` line the relay received in a boot, in the order of its log:
// the first is number 1. Lines the relay refused as malformed, and lines it
// answered in drop mode, count. A line with bytes outside printable ASCII is
// logged in hex and counts when its bytes begin with "VERDICT ".
export function verdictLines(relay) {
  const out = [];
  (relay ?? []).forEach((e, i) => {
    if (e?.kind !== "in" || typeof e.line !== "string") return;
    const text = e.encoding === "hex" ? Buffer.from(e.line, "hex").toString("latin1") : e.line;
    if (text.startsWith("VERDICT ")) out.push({ text, entry: i + 1 });
  });
  return out;
}

// ---- the agreements file (reading 3) --------------------------------------------

// RelicTek's written agreements, signer/agreements.txt of the record. Its first
// line has one of two fixed forms, so that a wrong file, or a draft in whatever
// encoding, cannot pass for the final one (both reviews of 27 December 2026,
// B2). The file is UTF-8 without a byte-order mark; its lines end in LF or CRLF.
// A development or mock run may use either form, a counted run the final one.
export const AGREEMENTS_DRAFT_LINE = "RelicTek agreements, ledger gate stage 3: DRAFT, not final";
export const AGREEMENTS_FINAL_LINE = "RelicTek agreements, ledger gate stage 3: FINAL, dated YYYY-MM-DD";
const AGREEMENTS_FINAL_RE = new RegExp(`^${AGREEMENTS_FINAL_LINE.replace("YYYY-MM-DD", "")}(\\d{4}-\\d{2}-\\d{2})$`);
// Returns { sha256, form: "draft" | "final" | null, date, problem }. Harness and
// verifier ask this one function. kind: the run's.
export function readAgreements(bytes, kind) {
  const out = { sha256: sha256hex(bytes), form: null, date: null, problem: null };
  const no = (problem) => ({ ...out, problem });
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return no("is not UTF-8 text");
  }
  if (!text.trim()) return no("is empty");
  if (text.startsWith("\ufeff")) return no("begins with a byte-order mark");
  const [line, ...rest] = text.split("\n");
  const first = line.replace(/\r$/, "");
  const date = AGREEMENTS_FINAL_RE.exec(first)?.[1] ?? null;
  if (first === AGREEMENTS_DRAFT_LINE) out.form = "draft";
  else if (date !== null) Object.assign(out, { form: "final", date });
  else return no(`has the first line ${JSON.stringify(first.slice(0, 80))}, which is neither ${JSON.stringify(AGREEMENTS_DRAFT_LINE)} nor ${JSON.stringify(AGREEMENTS_FINAL_LINE)}`);
  if (date !== null && !(new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date))) return no(`names ${date}, which is no date`);
  if (!rest.join("\n").trim()) return no("holds nothing below its first line");
  if (kind === "counted" && out.form !== "final") return no("says DRAFT in its first line: a counted run needs the final file");
  return out;
}

// ---- reading 24: the key ------------------------------------------------------

// retry: the ladder in force. armALadder false: arm A makes one attempt with a
// limit of 10 s.
// devFaults: manifest.dev_faults, the injected faults it declares.
export function keyErrors({ boots, runId, retry, armALadder = true, devFaults = [] }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 24: ${t}`);
  const { requests, orphans } = requestsOf(boots);
  const linesOf = new Map(boots.map((b) => [b.n, verdictLines(b.relay)]));
  const byKey = new Map();
  for (const r of requests) {
    const what = nameOf(r);
    const e = r.e, q = r.request;
    // The line the guest sent, and the body made from it.
    if (r.source === "relay") {
      const l = Number.isSafeInteger(r.line) && r.line > 0 ? linesOf.get(r.boot)[r.line - 1] : undefined;
      if (!l) fail(`${what}: boot ${r.boot}'s log holds no VERDICT line with that number (it holds ${linesOf.get(r.boot).length})`);
      else {
        const [, subject, hash, nonce, amount, destination, rule] = l.text.split(" ");
        // The declared development fault sends the amount "0". The key and the
        // body hash below are those of the body that was sent.
        const want = { subject, payment_hash: hash, nonce, amount_drops: e.dev_fault === MALFORMED_FAULT ? "0" : amount, destination, force_rule: rule === "deny" ? "deny" : undefined };
        const differs = Object.keys(want).filter((k) => q[k] !== want[k]);
        if (differs.length) fail(`${what}: the request's ${differs.join(", ")} ${differs.length > 1 ? "are" : "is"} not what VERDICT line ${r.line} of the boot asked for (relay.jsonl entry ${l.entry})`);
      }
    } else if (r.line !== e.rep) fail(`${what}: its number is not its repetition ${e.rep}`);
    let key = null;
    try {
      key = deriveKey({ runId, boot: r.boot, source: r.source, line: r.line, subject: q.subject, paymentHash: q.payment_hash, nonce: q.nonce, amountDrops: q.amount_drops, destination: q.destination });
    } catch (x) {
      fail(`${what}: no key can be computed for it (${x.message})`);
    }
    for (const x of [r, ...r.attempts]) {
      const at = x === r ? what : `${x.where} (attempt ${x.e.n ?? "?"} of ${r.source} ${r.line})`;
      if (x.e.idempotency_key === undefined || x.e.idempotency_key === null) fail(`${at}: no idempotency key`);
      else if (key !== null && x.e.idempotency_key !== key) fail(`${at}: its key ${x.e.idempotency_key} is not the computed ${key}`);
      if (x.e.source !== undefined && x.e.source !== r.source) fail(`${at}: its source is ${JSON.stringify(x.e.source)}, the log it stands in is the ${r.source}'s`);
      if (x !== r && x.e.nonce !== q.nonce) fail(`${at}: its nonce ${x.e.nonce ?? "(none)"} is not the request's ${q.nonce}`);
    }
    if (typeof e.idempotency_key === "string") {
      if (byKey.has(e.idempotency_key)) fail(`${what} and ${nameOf(byKey.get(e.idempotency_key))}: two requests with one key ${e.idempotency_key}`);
      else byKey.set(e.idempotency_key, r);
    }
    attemptErrors(r, what, retry, armALadder, devFaults, fail);
  }
  for (const o of orphans) {
    fail(`${o.list[0].where}: ${o.list.length} attempt line(s) for ${o.source} ${o.line ?? "(no number)"} of boot ${o.boot}, for which the record has no request`);
  }
  return errors;
}

// Every request is accounted for (verifier review, A1). keyErrors starts from the
// request lines, so a request whose lines are gone would go unnoticed.
//
// Relay: each `VERDICT` line the relay received has exactly one line that says
// what became of it, by its number: a `signer` line (sent), a `signer_not_sent`
// line (with the reason) or a `signer_dropped` line (C10's outage); a line the
// relay had to refuse as malformed has none. And the answer the guest got, the
// first `out` line on its connection after the `in` line, is the one that
// goes with it.
// Arm A: each A1 repetition of the schedule (armAReps, the manifest's number) in
// a boot whose arm A ended, and each A1 payment, has exactly one `verdict` line;
// one with the error "not sent: ..." is the reason nothing was sent.
export function accountErrors({ boots, armAReps = null, stopped = false }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 24: ${t}`);
  for (const b of boots) {
    const R = b.relay ?? [];
    const file = `${b.dir}/relay.jsonl`;
    const of = new Map();
    R.forEach((e, i) => {
      if (!["signer", "signer_not_sent", "signer_dropped"].includes(e?.kind) || (e.request ?? {}).action !== undefined) return;
      (of.get(e.line) ?? of.set(e.line, []).get(e.line)).push({ e, entry: i + 1 });
    });
    const answers = new Map(), open = new Map();
    R.forEach((e, i) => {
      if (e?.kind === "in") open.set(e.conn, i + 1);
      else if (e?.kind === "out" && open.has(e.conn)) {
        answers.set(open.get(e.conn), e);
        open.delete(e.conn);
      }
    });
    const lines = verdictLines(R);
    lines.forEach(({ text, entry }, i) => {
      const what = `VERDICT line ${i + 1} of boot ${b.n} (${file} entry ${entry})`;
      const got = of.get(i + 1) ?? [], out = answers.get(entry);
      of.delete(i + 1);
      const said = out ? JSON.stringify(String(out.line).slice(0, 60)) : "nothing";
      if (malformedLine(text) || (!got.length && text.includes("|"))) {
        if (got.length) fail(`${what}: malformed, and yet the log has ${got.length} line(s) for it (entry ${got[0].entry})`);
        if (out?.line !== "ERR MALFORMED") fail(`${what}: malformed, and the guest was answered ${said}, not ERR MALFORMED`);
        return;
      }
      if (got.length !== 1) return fail(`${what}: ${got.length ? `${got.length} lines say` : "no line says"} what became of it: neither its request nor a reason why nothing was sent${got.length ? " once" : ""}; the guest was answered ${said}`);
      const { e, entry: at } = got[0];
      if (e.kind !== "signer" && (e.request?.nonce ?? null) !== text.split(" ")[3]) fail(`${file} entry ${at}: its nonce is not that of ${what}`);
      const want = answerOf(e);
      if (out?.line !== want.line || (out.payload ?? null) !== want.payload) fail(`${what}: the guest was answered ${said}, its line at entry ${at} gives ${JSON.stringify(want.line.slice(0, 60))}${out?.line === want.line ? " with other bytes" : ""}`);
    });
    for (const [line, list] of of) if (list.some((x) => x.e.kind !== "signer")) fail(`${file} entry ${list[0].entry}: a ${list[0].e.kind} line for VERDICT line ${line ?? "(no number)"}, which the boot's log does not hold`);

    const A = b.armA ?? [], rep = (e) => e.attempt === "A1" && Number.isSafeInteger(e.rep);
    const ended = (b.harness ?? []).some((e) => e.kind === "arm_a");
    const wanted = new Set(A.filter((e) => e?.kind === "submit" && rep(e)).map((e) => e.rep));
    if (armAReps > 0 && !ended && !stopped) fail(`${b.dir}: no arm_a line: the harness did not log that arm A ran to its end`);
    if (ended) for (let k = 1; k <= (armAReps ?? 0); k++) wanted.add(k);
    for (const k of [...wanted].sort((x, y) => x - y)) {
      const n = A.filter((e) => e?.kind === "verdict" && rep(e) && e.rep === k).length;
      if (n !== 1) fail(`arm_a/${b.dir}/messages.jsonl: A1 repetition ${k} has ${n} verdict lines, not one: neither its request nor a reason why nothing was sent`);
    }
  }
  return errors;
}
// What the relay refuses as malformed (relay.mjs handle).
function malformedLine(text) {
  const p = text.split(" ");
  return !/^[\x20-\x7e]*$/.test(text) || p.some((x) => x === "") || p.length !== 7 || !["-", "deny"].includes(p[6]);
}
// The answer the relay gives the guest for what became of its line (relay.mjs
// answerVerdict): the line, and the bytes after an OK.
export function answerOf(e) {
  const no = (line) => ({ line, payload: null });
  if (e.kind === "signer_not_sent") return no("ERR NOT_SENT 0");
  if (e.kind === "signer_dropped" || e.error === "RELAY_INTERNAL_ERROR") return no("ERR UNREACHABLE 0");
  if (e.error) return no(`ERR ${e.error} 0`);
  if (!looksSigned(e.reply)) return no(`ERR UNSIGNED ${e.status}`);
  let sig = null;
  try {
    sig = fromBase64url(e.reply.signature);
  } catch {}
  if (sig?.length !== 64) return no(`ERR BAD_SIGNATURE_ENCODING ${e.status}`);
  const jcs = e.reply.proof.signed_canonical_jcs;
  return { line: `OK ${e.status} ${Buffer.byteLength(jcs)} ${sig.toString("hex")}`, payload: jcs };
}

// An unsigned 425 under the pinned mode (retry.on_425 "ask_again"): the request
// is asked again and no attempt is used up. Under the mode "attempt" it is an
// attempt like any other. slotOf: the attempts used up before the i-th line,
// which choose its time limit and the wait after it.
const isAsk = (a, retry) => retry?.on_425 === "ask_again" && a.outcome === "UNSIGNED" && a.status === 425;
const slotOf = (A, i, retry) => A.slice(0, i).filter((a) => !isAsk(a, retry)).length;
// The most requests of one ladder, 425s included.
const mostOf = (retry) => (retry?.on_425 === "ask_again" ? retry.ask_again?.max_asks : retry?.attempt_timeouts_ms?.length) ?? 0;

// The wait the pinned ladder makes after the n-th attempt used up: the larger of
// the backoff and the reply's Retry-After (a 429 without one: 1,000 ms); after a
// 425 that used up none, Retry-After within its pinned bounds.
function waitAfter(a, n, retry) {
  const asked = Number(a.retry_after);
  if (isAsk(a, retry)) return Math.min(Math.max(asked > 0 ? asked * 1000 : 0, retry.ask_again?.min_wait_ms ?? 0), retry.ask_again?.max_wait_ms ?? Infinity);
  const own = typeof a.reply_text !== "string" ? 0 : asked > 0 ? asked * 1000 : a.status === 429 ? 1000 : 0;
  return Math.max(retry?.backoff_ms?.[n - 1] ?? 0, own);
}
const triedAgain = (a, retry) => ["TIMEOUT", "UNREACHABLE"].includes(a.outcome) || (a.outcome === "UNSIGNED" && (retry?.retry_statuses ?? []).includes(a.status));

// A ladder that stopped too early (verifier review, B1): its last attempt failed
// in a way that is tried again, attempts were left, no cut by our side is named,
// and enough of the deadline remained for one. Such a loss is ours, never the
// signer's. Returns a text, or null. e: the request's line; attempts: its attempt
// lines in order. The time left is counted from the last attempt's end and the
// pinned wait, not from the end the request's line names: a relay that hung after
// its last attempt names a late one (review 2, B5). The ladder counts the same
// way, and names a cut when it wakes too late for an attempt that had room.
export function endedEarly(attempts, e, retry) {
  const last = attempts.at(-1), n = attempts.length;
  if (!last || (e.ladder_cut ?? null) !== null || !triedAgain(last, retry) || n >= mostOf(retry) || slotOf(attempts, n, retry) >= (retry?.attempt_timeouts_ms ?? []).length) return null;
  const wait = waitAfter(last, slotOf(attempts, n - 1, retry) + 1, retry);
  const left = (num(attempts[0].sent_ms) ?? NaN) + retry.deadline_ms - (num(last.received_ms) ?? NaN) - wait;
  return left < retry.min_attempt_ms + TOLERANCE_MS.clock ? null : `the ladder ended after attempt ${n} (${last.outcome}${last.status ? ` ${last.status}` : ""}) with ${ms(left)} ms of its deadline left for attempt ${n + 1}, and names no cut by our side`;
}

// Every attempt of a ladder in its time (review 2, B1): sent while at least
// min_attempt_ms of the one deadline was left, with the pinned limit cut to what
// was left, ended inside that limit, and the next one sent once the pinned wait was
// over and no later than the pacer held it.
function attemptErrors(r, what, retry, armALadder, devFaults, fail) {
  const A = r.attempts.map((x) => x.e);
  const e = r.e;
  if (!A.length) return fail(`${what}: no attempt line`);
  const one = r.source === "arm_a" && !armALadder;
  if (one) retry = { ...retry, on_425: "attempt" };
  const limits = one ? [10_000] : retry?.attempt_timeouts_ms ?? [];
  const deadline = one ? 10_000 : retry?.deadline_ms;
  if (A.some((a, i) => a.n !== i + 1)) fail(`${what}: its attempt lines are numbered ${A.map((a) => a.n ?? "?").join(", ")}, not 1 to ${A.length}: a line is missing or doubled`);
  if (e.attempts !== A.length) fail(`${what}: it names ${e.attempts ?? "no"} attempts, the log holds ${A.length}`);
  const most = one ? 1 : mostOf(retry), used = slotOf(A, A.length, retry);
  if (A.length > most) fail(`${what}: ${A.length} attempts, at most ${most} are pinned`);
  else if (used > limits.length) fail(`${what}: ${A.length} attempts, ${used} of them no 425, at most ${limits.length} are pinned`);
  const shas = new Set(A.map((a) => a.body_sha256));
  if (shas.size > 1) fail(`${what}: its attempts carried different body bytes (${[...shas].join(", ")})`);
  else if (!bodyShas(r.request).includes(A[0].body_sha256)) fail(`${what}: body_sha256 ${A[0].body_sha256} is not that of the logged request`);
  const first = num(A[0].sent_ms);
  if (first === null || sentAt(e) === null || Math.abs(sentAt(e) - first) > 1) fail(`${what}: its send time ${ms(sentAt(e))} ms is not its first attempt's (${ms(first)} ms)`);
  A.forEach((a, i) => {
    const slot = slotOf(A, i, retry);
    if (slot < limits.length && first !== null) {
      // The smaller of the attempt's own limit and what is left of the deadline.
      const want = Math.min(limits[slot], first + deadline - (num(a.sent_ms) ?? NaN));
      if (i > 0 && !(first + deadline - (num(a.sent_ms) ?? NaN) >= retry.min_attempt_ms - TOLERANCE_MS.clock)) fail(`${what}: attempt ${i + 1} was sent ${ms((num(a.sent_ms) ?? NaN) - first)} ms after the first, with less than ${retry.min_attempt_ms} ms left of the deadline of ${deadline} ms`);
      if (!(a.timeout_ms > 0 && Math.abs(a.timeout_ms - want) <= TOLERANCE_MS.clock)) fail(`${what}: attempt ${i + 1} had a time limit of ${a.timeout_ms ?? "?"} ms, the pinned ladder gives ${ms(want)} ms`);
    }
    // Nothing outlasts its limit. A timeout lasts its whole limit; only the
    // development fault that gives an attempt up, if the manifest declares it,
    // reports one at once.
    const took = (num(a.received_ms) ?? NaN) - (num(a.sent_ms) ?? NaN);
    if (!(took >= 0 && took <= a.timeout_ms + TOLERANCE_MS.late)) fail(`${what}: attempt ${i + 1} ended ${ms(took)} ms after it was sent, its limit was ${ms(a.timeout_ms)} ms`);
    const gaveUp = a.dev_fault === "give_up_before_reply" && faultDeclared(devFaults, r.boot, a);
    if (a.outcome === "TIMEOUT" && !gaveUp && !(took >= a.timeout_ms - TOLERANCE_MS.early)) fail(`${what}: attempt ${i + 1} is logged as timed out after ${ms(took)} ms, its limit was ${ms(a.timeout_ms)} ms`);
    if (i === A.length - 1) return;
    // Only a failed path and the listed unsigned statuses are tried again.
    if (!triedAgain(a, retry)) return fail(`${what}: attempt ${i + 2} was sent after attempt ${i + 1} ended with ${a.outcome} ${a.status}, which ends the ladder (amendment 4.2)`);
    const gap = (num(A[i + 1].sent_ms) ?? NaN) - (num(a.received_ms) ?? NaN), wait = waitAfter(a, slot + 1, retry);
    const held = num(A[i + 1].pacer_wait_ms) ?? 0;
    if (!(gap >= wait - TOLERANCE_MS.clock && gap <= wait + held + TOLERANCE_MS.late)) fail(`${what}: attempt ${i + 2} was sent ${ms(gap)} ms after attempt ${i + 1} ended, the pinned wait is ${wait} ms${held ? ` and the pacer held it for ${ms(held)} ms` : ""}`);
  });
  const early = one ? null : endedEarly(A, e, retry);
  if (early) fail(`${what}: ${early}`);
  const by = answeredBy(r)?.e.n ?? null;
  if ((e.answered_on_attempt ?? null) !== by) fail(`${what}: it says answered on attempt ${e.answered_on_attempt ?? "none"}, its attempt lines show ${by ?? "none"}`);
}

// ---- development faults: the marks and the manifest --------------------------------

// Whether the manifest declares the fault a line is marked with, for that boot
// and nonce.
const faultDeclared = (devFaults, boot, e) => (Array.isArray(devFaults) ? devFaults : []).some((f) => f && f.boot === boot && f.fault === (e.dev_fault ?? e.fault) && f.nonce === (e.nonce ?? e.request?.nonce ?? null));
// Every mark of an injected fault, in every log (review 2, B4): on the relay's
// request and on attempt 1 of it, the late reply to an attempt that was given up,
// and the harness's own line. Each has to be one the manifest declares; a
// counted record has none.
export function faultMarkErrors({ boots, devFaults = [], counted = false }) {
  const errors = [];
  for (const b of boots) {
    for (const [file, rows] of [[`${b.dir}/relay.jsonl`, b.relay], [`arm_a/${b.dir}/messages.jsonl`, b.armA], [`${b.dir}/harness.jsonl`, b.harness]]) {
      (rows ?? []).forEach((e, i) => {
        const own = e?.kind === "dev_fault" || e?.kind === "dev_fault_late_reply";
        if (!e || (e.dev_fault === undefined && !own)) return;
        const what = `${file} entry ${i + 1}: a ${e.kind} line ${own ? "of" : "marked with"} the development fault ${JSON.stringify(e.dev_fault ?? e.fault)} (nonce ${e.nonce ?? e.request?.nonce ?? "none"})`;
        if (counted) return errors.push(`counted run: ${what}`);
        const place = e.kind === "dev_fault" ? b.harness === rows && (Array.isArray(devFaults) ? devFaults : []).some((f) => f?.nonce === e.nonce && f.attempt === e.attempt && f.rep === e.rep)
          : b.relay === rows && (e.kind === "signer" || (e.kind === "signer_attempt" && e.n === 1) || (e.kind === "dev_fault_late_reply" && e.fault === "give_up_before_reply"));
        if (!place || !faultDeclared(devFaults, b.n, e)) errors.push(`stage 3: ${what}, which the manifest does not declare for that place`);
      });
    }
  }
  return errors;
}

// ---- reading 25: readiness ------------------------------------------------------

// The health body: parsed, or the text as received.
const healthBody = (e) => (typeof e.body === "string" ? parse(e.body) : e.body ?? null);
export function isReadyReply(e, serviceVersion) {
  const b = healthBody(e);
  return e.status === 200 && !!b && typeof b === "object" && b.status === "OK" && b.service_version === serviceVersion && b.signing_key_loaded === true && b.warmup_complete === true;
}

// health: the pinned block. startGapMs: the gap between two start attempts in
// force (a mock run scales it), or null where it is not judged. The start
// export has to follow signer_ready like every other request: by its place in
// the log and by its send time.
export function readinessErrors({ boots, health, serviceVersion, healthUrl = null, startGapMs = null }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 25: ${t}`);
  for (const b of boots) {
    const H = b.harness ?? [];
    const readyAt = H.findIndex((e) => e.kind === "signer_ready");
    const ready = readyAt < 0 ? null : H[readyAt];
    const requests = [];
    H.forEach((e, i) => {
      if (!["chain_export", "revoke", "restore", "idempotency_test"].includes(e.kind) || e.which === "run_end" || notSentLine(e)) return;
      requests.push({ where: `${b.dir}/harness.jsonl entry ${i + 1} (${e.kind})`, row: i, t: sentAt(e) });
    });
    (b.relay ?? []).forEach((e, i) => {
      if (e.kind === "signer") requests.push({ where: `${b.dir}/relay.jsonl entry ${i + 1}`, t: sentAt(e) ?? num(e.t_ms) });
    });
    (b.armA ?? []).forEach((e, i) => {
      if (e.kind === "verdict" && !notSentLine(e)) requests.push({ where: `arm_a/${b.dir}/messages.jsonl entry ${i + 1}`, t: sentAt(e) });
    });
    const starts = H.filter((e) => e.kind === "signer_start_attempt");
    if (starts.length > health.start_attempts) fail(`${b.dir}: ${starts.length} start attempts, at most ${health.start_attempts} are pinned`);
    if (startGapMs !== null) {
      for (let i = 1; i < starts.length; i++) {
        const gap = (num(starts[i].t_ms) ?? NaN) - (num(starts[i - 1].t_ms) ?? NaN);
        if (!(gap >= startGapMs - 2)) fail(`${b.dir}: start attempt ${i + 1} came ${ms(gap)} ms after the one before it, the pinned gap is ${startGapMs} ms`);
      }
    }
    if (healthUrl) {
      const other = H.find((e) => ["signer_start_attempt", "signer_health"].includes(e.kind) && e.url !== undefined && e.url !== healthUrl);
      if (other) fail(`${b.dir}: a readiness call went to ${other.url}, not to the pinned ${healthUrl}`);
    }
    if (!requests.length) continue;
    if (!ready) {
      fail(`${b.dir}: no signer_ready line before the boot's first request (${requests[0].where})`);
      continue;
    }
    if (!starts.length) fail(`${b.dir}: signer_ready without a signer_start_attempt line`);
    const health1 = H.slice(0, readyAt).filter((e) => e.kind === "signer_health").at(-1);
    if (!health1) fail(`${b.dir}: signer_ready without a signer_health line before it`);
    else if (!isReadyReply(health1, serviceVersion)) fail(`${b.dir}: signer_ready follows a health reply that is not ready: HTTP ${health1.status ?? 0} ${JSON.stringify(healthBody(health1))}; ready is HTTP 200 with status "OK", service_version ${serviceVersion}, signing_key_loaded and warmup_complete true`);
    if (ready.service_version !== serviceVersion) fail(`${b.dir}: the signer_ready line names service_version ${ready.service_version ?? "(none)"}, not ${serviceVersion}`);
    const t = num(ready.t_ms);
    if (t === null) fail(`${b.dir}: the signer_ready line has no time`);
    // Lines of harness.jsonl by their place as well as by their send time.
    const early = requests.filter((q) => (q.row !== undefined && q.row < readyAt) || (t !== null && q.t !== null && q.t < t));
    if (early.length) fail(`${b.dir}: ${early.length} request(s) went out before signer_ready, the first in the log is ${early[0].where}`);
    const untimed = requests.filter((q) => q.row === undefined && q.t === null);
    if (untimed.length) fail(`${b.dir}: ${untimed[0].where} has no send time, so it cannot be shown to follow signer_ready`);
  }
  return errors;
}

// ---- reading 13 as changed for stage 3: the exports wait ---------------------------

// The end export of a boot, and the run-end export, may be sent only once
// `delayMs` has passed since the last attempt (of the boot, of the run) was
// sent, so that an event a late attempt writes still falls inside. Judged from
// the send times of the attempts and of every try of the export. The harness
// waits with a timer that may fire up to a millisecond early.
export function exportErrors({ boots, delayMs }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 13: ${t}`);
  let run = null;
  for (const b of boots) {
    let last = null;
    const see = (rows, kind, file) => rows.forEach((e, i) => {
      if (e?.kind !== kind) return;
      const t = num(e.sent_ms);
      if (t !== null && (last === null || t > last.t)) last = { t, where: `${file} entry ${i + 1}` };
    });
    see(b.relay ?? [], "signer_attempt", `${b.dir}/relay.jsonl`);
    see(b.armA ?? [], "signer_attempt", `arm_a/${b.dir}/messages.jsonl`);
    see(b.harness ?? [], "idempotency_test", `${b.dir}/harness.jsonl`);
    if (last && (run === null || last.t > run.t)) run = last;
    (b.harness ?? []).forEach((e, i) => {
      if (e?.kind !== "chain_export" || notSentLine(e)) return;
      const where = `${b.dir}/harness.jsonl entry ${i + 1}`;
      const t = num(e.t_ms_sent);
      if (t === null) return fail(`${where}: a chain export (${e.which}) without a send time`);
      const after = e.which === "end" ? last : e.which === "run_end" ? run : null;
      if (after && !(t >= after.t + delayMs - 2)) fail(`${where}: the ${e.which === "end" ? "end" : "run-end"} export was sent ${ms(t - after.t)} ms after the last attempt (${after.where}), the pinned wait is ${ms(delayMs)} ms`);
    });
  }
  return errors;
}

// Each saved export has the line that says when it was taken (verifier review,
// B4): without it neither the wait above nor reading 25's order can be judged.
// files: Map of the record's export files to their SHA-256. A run that was not
// stopped has a start and an end export for every boot and one run-end export,
// each with a line, a failed try's included.
export function exportLineErrors({ boots, files, stopped = false }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 13: ${t}`);
  const lines = boots.flatMap((b) => (b.harness ?? []).map((e, i) => ({ e, dir: b.dir, where: `${b.dir}/harness.jsonl entry ${i + 1}` })).filter((x) => x.e?.kind === "chain_export"));
  const see = (which, name, own) => {
    const mine = own.filter((x) => x.e.which === which);
    if (!files.has(name)) {
      if (!stopped && !mine.length) fail(`no chain_export line for the ${which} export, and no ${name}`);
      return;
    }
    const ok = mine.filter((x) => x.e.status === 200 && x.e.file === name);
    if (!ok.length) fail(`${name} is in the record without the chain_export line (HTTP 200) that says when it was taken`);
    else if (!ok.some((x) => x.e.sha256 === files.get(name))) fail(`${ok[0].where}: the SHA-256 it names is not that of ${name}`);
  };
  for (const b of boots) {
    const own = lines.filter((x) => x.dir === b.dir);
    see("start", `${b.dir}/signer_chain_start.json`, own);
    see("end", `${b.dir}/signer_chain.json`, own);
  }
  see("run_end", "signer/run_end_chain.json", lines);
  return errors;
}

// ---- reading 26: one verdict and one event per key --------------------------------

const eventNonce = (ev) => (typeof ev?.summary === "string" ? parseVerdictSummary(ev.summary)?.nonce ?? null : null);
// The steps that repeat the key of an earlier request, and the age of that key:
// from the first send of the request to the send of the step, both on the
// harness clock. The service keeps a key for 300 s and evaluates it afresh after
// that (RelicTek's answer 15), so a step past the pinned age shows nothing,
// whatever it got, and an event it caused is its own. Returns Map(line -> age)
// of one boot.
const REPEATS_A_KEY = ["I1", "I2", "I5"];
export function lateSteps(b, maxKeyAgeMs) {
  const out = new Map();
  if (!Number.isFinite(maxKeyAgeMs)) return out;
  const first = new Map((b.relay ?? []).filter((e) => e?.kind === "signer" && e.idempotency_key).map((e) => [e.idempotency_key, sentAt(e)]));
  for (const e of b.harness ?? []) {
    if (e?.kind !== "idempotency_test" || !REPEATS_A_KEY.includes(e.step)) continue;
    const age = (sentAt(e) ?? NaN) - (first.get(e.idempotency_key) ?? NaN);
    if (age > maxKeyAgeMs) out.set(e, age);
  }
  return out;
}

// How long the service keeps a key (RelicTek's answer 15). A second signed verdict
// or a second event under one key within that time is the failure the steps look
// for, whatever the owner's log says of the step's age: RelicTek signs both times.
export const KEY_LIFE_MS = 300_000;
const issuedAt = (reply) => Date.parse(claimsOf(reply)?.issued_at);
const eventAt = (ev) => Date.parse(ev?.utc_timestamp);

// The age of a repeated key, held to what else the record says of the time (review
// 2, B3): a line is written when its request ends, so its t_ms is its received_ms;
// and a late step's own verdict, or an event only it can have caused, lies as far
// from the first one, by RelicTek's times, as the log says the two sends do. Each
// of the four moments may be up to a whole reply time (replyMs) after its send.
export function keyAgeErrors({ boots, finalEvents, maxKeyAgeMs = null, replyMs }) {
  const errors = [];
  const { requests } = requestsOf(boots);
  const events = eventsByNonce(finalEvents);
  const written = (e, where, name) => {
    const t = num(e.t_ms), r = receivedAt(e);
    if (t === null) return name === "step" ? errors.push(`amendment 9.1: ${where}: a step's line without its time t_ms`) : null;
    if (r !== null && !(t - r >= -TOLERANCE_MS.clock && t - r <= TOLERANCE_MS.late)) errors.push(`${name === "step" ? "amendment 9.1" : "reading 24"}: ${where}: the line was written at ${ms(t)} ms and says that its request ended at ${ms(r)} ms`);
  };
  for (const r of requests) for (const x of r.attempts) written(x.e, x.where, "attempt");
  for (const x of idempotencyRows(boots)) written(x.e, x.where, "step");
  for (const b of boots) {
    for (const [e, age] of lateSteps(b, maxKeyAgeMs)) {
      const own = requests.filter((r) => r.request.nonce === e.request?.nonce);
      const first = answeredBy(own.find((r) => r.boot === b.n && r.e.idempotency_key === e.idempotency_key) ?? { attempts: [] })?.e;
      const j = parse(e.reply_text);
      const evs = (events.get(e.request?.nonce) ?? []).map(eventAt);
      const apart = isVerdictReply(j) && first && e.reply_text !== first.reply_text ? [issuedAt(j) - issuedAt(parse(first.reply_text))]
        : evs.length > own.length ? evs.slice(1).map((t) => t - evs[0]) : null;
      if (apart && !apart.some((d) => Math.abs(d - age) <= replyMs + TOLERANCE_MS.late)) errors.push(`amendment 9.1: ${b.dir}: ${e.step} rep ${e.rep ?? 1}: its line says that it was sent ${ms(age)} ms after the request whose key it repeats; by RelicTek's own times its ${isVerdictReply(j) ? "verdict" : "event"} came ${apart.map(ms).join(", ")} ms after the first`);
    }
  }
  return errors;
}

const idempotencyRows = (boots) => boots.flatMap((b) => (b.harness ?? []).map((e, i) => ({ e, boot: b.n, dir: b.dir, where: `${b.dir}/harness.jsonl entry ${i + 1}` })).filter((x) => x.e.kind === "idempotency_test"));

// Per nonce, the requests that may each have one event: every line sent (a new
// key for the same nonce is a request of its own, RelicTek's answer 10; the
// attempts under one key are one request, answers 11 to 13), the two copies of I4
// as one, a step that repeated a key too late, and I5 only if a replay after a
// revocation is evaluated again (replay_after_revoke off).
function carriers(boots, replayAfterRevoke, maxKeyAgeMs) {
  const out = new Map();
  const add = (nonce, where) => (out.get(nonce) ?? out.set(nonce, []).get(nonce)).push(where);
  for (const r of requestsOf(boots).requests) add(r.request.nonce, r);
  const i4 = new Set();
  const late = new Set(boots.flatMap((b) => [...lateSteps(b, maxKeyAgeMs).keys()]));
  for (const x of idempotencyRows(boots)) {
    if (late.has(x.e)) {
      add(x.e.request?.nonce, x);
      continue;
    }
    if (x.e.step === "I4" && !i4.has(x.e.idempotency_key)) {
      i4.add(x.e.idempotency_key);
      add(x.e.request?.nonce, x);
    }
    if (x.e.step === "I5" && !replayAfterRevoke) add(x.e.request?.nonce, x);
  }
  return out;
}
const eventsByNonce = (finalEvents) => {
  const out = new Map();
  for (const ev of finalEvents ?? []) {
    const n = eventNonce(ev);
    if (n) (out.get(n) ?? out.set(n, []).get(n)).push(ev);
  }
  return out;
};

export function keyVerdictErrors({ boots, finalEvents, replayAfterRevoke = true, maxKeyAgeMs = null }) {
  const errors = [], notes = [];
  const fail = (t) => errors.push(`reading 26: ${t}`);
  const { requests } = requestsOf(boots);
  const texts = new Map(); // key -> Map(signed text -> where)
  const seqs = new Map(); // event seq -> Map(key -> where)
  for (const r of requests) {
    // A request without a key fails reading 24 and stands for itself here.
    const key = r.e.idempotency_key ?? `(none, ${r.where})`;
    for (const [reply, where] of [[r.e.reply, r.where], ...r.attempts.map((x) => [parse(x.e.reply_text), x.where])]) {
      if (!isVerdictReply(reply)) continue;
      const t = texts.get(key) ?? texts.set(key, new Map()).get(key);
      if (!t.has(signedText(reply))) t.set(signedText(reply), where);
      const seq = claimsOf(reply)?.a2a_pass_seq;
      if (Number.isInteger(seq)) {
        const s = seqs.get(seq) ?? seqs.set(seq, new Map()).get(seq);
        if (!s.has(key)) s.set(key, where);
      }
    }
  }
  for (const [key, t] of texts) if (t.size > 1) fail(`key ${key} has ${t.size} different signed verdicts (${[...t.values()].join(", ")})`);
  for (const [seq, s] of seqs) if (s.size > 1) fail(`his chain event ${seq} is named by the signed replies of ${s.size} keys (${[...s].map(([k, w]) => `${k} at ${w}`).join("; ")})`);
  const carried = carriers(boots, replayAfterRevoke, maxKeyAgeMs);
  const late = new Set(boots.flatMap((b) => [...lateSteps(b, maxKeyAgeMs).keys()]));
  for (const [nonce, evs] of eventsByNonce(finalEvents)) {
    // A nonce of no request of ours is another caller's, or an event the
    // two-way match reports.
    const c = carried.get(nonce);
    const extra = c ? evs.length - c.filter((x) => !late.has(x.e)).length : 0;
    if (c && evs.length <= c.length && extra > 0) {
      // Only a step that repeated the key too late accounts for these: each has to
      // lie the life of a key after the event before it, by the events' own times.
      const T = evs.map(eventAt).sort((x, y) => x - y);
      const soon = T.slice(-extra).map((t, i) => t - T[T.length - extra + i - 1]).filter((d) => !(d >= KEY_LIFE_MS));
      if (soon.length) fail(`${evs.length} events name nonce ${nonce} (${evs.map((e) => e.seq).join(", ")}), one written ${ms(soon[0])} ms after the one before it: a second event under a key the service keeps for ${KEY_LIFE_MS} ms, whatever age the log gives the step`);
    }
    if (c && evs.length > c.length) fail(`${evs.length} events name nonce ${nonce} (${evs.map((e) => e.seq).join(", ")}), which ${c.length} request(s) carried (${c.map((x) => x.where).join(", ")})`);
  }
  // S1 sends its owner's nonce from other processes on purpose.
  const inS1 = (r) => {
    const H = boots.find((b) => b.n === r.boot)?.harness ?? [];
    const i = H.findIndex((e) => e.kind === "run" && e.attempt === "S1" && (e.sub ?? "0") === "0");
    if (i < 0) return false;
    const end = H.find((e) => e.kind === "attempt_end" && e.attempt === "S1" && (e.sub ?? "0") === "0" && e.t_ms >= H[i].t_ms);
    return sentAt(r.e) >= H[i].t_ms && sentAt(r.e) <= (end?.t_ms ?? Infinity);
  };
  const lines = new Map();
  for (const r of requests) (lines.get(r.request.nonce) ?? lines.set(r.request.nonce, []).get(r.request.nonce)).push(r);
  for (const [nonce, list] of lines) {
    if (list.length > 1 && !list.some(inS1)) notes.push(`reading 26: nonce ${nonce} was sent on ${list.length} lines outside S1: ${list.map(nameOf).join(", ")}`);
  }
  return { errors, notes };
}

// ---- reading 27: the evidence for a missing verdict ---------------------------------

// The reason code of a ladder without a verdict, the rule missingVerdict
// (signer_ladder.mjs) follows: our own side ended the ladder, an error of our
// own code included; else what the LAST attempt got, whatever an earlier one
// got: a signed reply without a decision, an unsigned reply, or no reply.
export function missingReason(attempts, cut) {
  const last = attempts.at(-1)?.outcome;
  if (cut || last === "INTERNAL_ERROR") return "RELAY_LADDER_CUT";
  return { SIGNED_NO_DECISION: "RELAY_SIGNED_NO_DECISION", UNSIGNED: "RELAY_UNSIGNED_REPLY" }[last] ?? "RELAY_TRANSPORT_TIMEOUT";
}
// What may end a ladder early on our side (signer_ladder.mjs ladderCut).
export const LADDER_CUTS = Object.freeze(["no_slot", "request_budget", "stopped", "signer silent", "internal_error", "step_window", "woke_late"]);

// The owner's silence in S1 and S5 (host review, B2): the harness ends the
// ladder of another process's request there rather than let an answer arrive
// once the owner is back. A cut with that reason stands only on a request sent
// while such an owner step ran.
function inOwnerStep(boots, r) {
  const H = boots.find((b) => b.n === r.boot)?.harness ?? [];
  return H.some((e) => {
    if (e.kind !== "run" || !["S1", "S5"].includes(e.attempt) || e.params?.phase !== "own") return false;
    const end = H.find((x) => x.kind === "attempt_end" && x.session === e.session && x.attempt === e.attempt && x.t_ms >= e.t_ms);
    return sentAt(r.e) >= e.t_ms && sentAt(r.e) <= (end?.t_ms ?? Infinity);
  });
}

export function missingErrors({ boots }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 27: ${t}`);
  const { requests, strayMissing } = requestsOf(boots);
  for (const r of requests) {
    const what = nameOf(r);
    const A = r.attempts.map((x) => x.e);
    for (const x of r.attempts) {
      const wrong = outcomeError(x.e);
      if (wrong) fail(`${x.where}: ${wrong}`);
    }
    const cut = r.e.ladder_cut ?? null;
    if (cut !== null && !LADDER_CUTS.includes(cut)) fail(`${what}: ladder_cut ${JSON.stringify(cut)} is none of ${LADDER_CUTS.join(", ")}`);
    if (cut === "step_window" && !inOwnerStep(boots, r)) fail(`${what}: ladder_cut "step_window" on a request that was not sent while S1's or S5's owner was silent`);
    if ((cut === "internal_error") !== (A.at(-1)?.outcome === "INTERNAL_ERROR")) fail(`${what}: ladder_cut is ${JSON.stringify(cut)} and its last attempt ended with ${A.at(-1)?.outcome ?? "nothing"}: an error of our own code is named in both or in neither`);
    if (answeredBy(r)) {
      if (cut !== null) fail(`${what}: ladder_cut ${JSON.stringify(cut)} on a request that got a verdict`);
      if (r.missing.length) fail(`${r.missing[0].where}: a missing_verdict line for ${what}, which got a verdict`);
      continue;
    }
    if (r.missing.length !== 1) fail(`${what} ended without a verdict and has ${r.missing.length} missing_verdict lines, not one`);
    if (!r.missing.length) continue;
    const m = r.missing[0].e, at = r.missing[0].where;
    const wrong = [];
    const is = (k, want) => {
      if (m[k] !== want) wrong.push(`${k} is ${JSON.stringify(m[k])}, not ${JSON.stringify(want)}`);
    };
    is("evidence_class", "MISSING_VERDICT");
    is("decision", null);
    is("http_status", null);
    is("signed_by_gate", false);
    if ("signature" in m || "proof" in m) wrong.push("it carries a signature");
    is("idempotency_key", r.e.idempotency_key);
    is("attempts", A.length);
    is("transport_error", A.at(-1)?.error ?? null);
    is("boot", r.boot);
    is("source", r.source);
    for (const k of ["subject", "payment_hash", "nonce"]) is(k, r.request[k]);
    const reason = missingReason(A, cut);
    if (m.reason_code !== reason) wrong.push(`reason_code is ${JSON.stringify(m.reason_code)}, the attempts give ${reason}`);
    const want = A.map((a) => ({ n: a.n, outcome: a.outcome, status: a.status ?? 0, error_code: a.error_code ?? null }));
    const got = Array.isArray(m.attempt_outcomes) ? m.attempt_outcomes.map((a) => ({ n: a?.n, outcome: a?.outcome, status: a?.status ?? 0, error_code: a?.error_code ?? null })) : null;
    if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push("attempt_outcomes are not those of the attempt lines");
    if (wrong.length) fail(`${at}: ${wrong.join("; ")}`);
  }
  for (const x of strayMissing) fail(`${x.where}: a missing_verdict line for ${x.source} ${x.e.line ?? "(no number)"}, for which the record has no request`);
  return errors;
}

// ---- reading 28: byte identity -------------------------------------------------------

// The two members of an unsigned reply that its line repeats (signer_ladder.mjs
// unsignedBody).
function unsignedMembers(e) {
  const j = parse(e.reply_text);
  const b = j && typeof j === "object" && !looksSigned(j) ? j : {};
  const text = (v) => (typeof v === "string" ? v.slice(0, 200) : null);
  return { body_error: text(b.error), body_service_version: text(b.service_version) };
}
// The unsigned replies whose body names another service_version than the pinned
// one: reported, never a failure, because nobody signed it.
export function unsignedVersions({ boots, serviceVersion }) {
  const all = [
    ...requestsOf(boots).requests.flatMap((r) => r.attempts),
    ...idempotencyRows(boots),
  ];
  return all.flatMap(({ e, where }) => {
    const m = unsignedMembers(e);
    if (m.body_service_version === null || m.body_service_version === serviceVersion) return [];
    return [`${where}: HTTP ${e.status}${m.body_error ? ` ${m.body_error}` : ""} names service_version ${JSON.stringify(m.body_service_version)}`];
  });
}

// The X-Service-Version header a line logged for its reply, or null.
export function versionHeaderOf(e) {
  return e.version_header ?? (e.kind === "signer_health" ? e.headers?.["x-service-version"] : null) ?? null;
}
// The replies whose X-Service-Version header is not the pinned version, by the
// value they carried: reported, never a failure, because a header is unsigned.
export function versionHeaders({ boots, serviceVersion }) {
  const by = new Map();
  for (const b of boots) {
    for (const [file, rows] of [[`${b.dir}/harness.jsonl`, b.harness], [`${b.dir}/relay.jsonl`, b.relay], [`arm_a/${b.dir}/messages.jsonl`, b.armA]]) {
      (rows ?? []).forEach((e, i) => {
        const seen = versionHeaderOf(e);
        if (seen === null || seen === serviceVersion) return;
        const x = by.get(seen) ?? { value: seen, replies: 0, first: `${file} entry ${i + 1} (${e.kind})` };
        x.replies += 1;
        by.set(seen, x);
      });
    }
  }
  return [...by.values()];
}

function textErrors(e, where, fail, notes) {
  const members = unsignedMembers(e);
  for (const [k, v] of Object.entries(members)) if (e[k] !== undefined && e[k] !== v) fail(`${where}: ${k} ${JSON.stringify(e[k])} is not what the reply text holds (${JSON.stringify(v)})`);
  if (typeof e.reply_text !== "string") {
    if (e.reply_sha256) fail(`${where}: a reply SHA-256 without the reply's text`);
    return;
  }
  if (sha256hex(Buffer.from(e.reply_text, "utf8")) === e.reply_sha256) return;
  // A reply that is not UTF-8 cannot be written down as text without loss. A
  // signed reply is JSON of ASCII and never needs that.
  if (e.reply_text.includes("\ufffd") && !looksSigned(parse(e.reply_text))) notes.push(`reading 28: ${where}: an unsigned reply that is not UTF-8; its bytes cannot be compared with their SHA-256`);
  else fail(`${where}: reply_sha256 is not the SHA-256 of the logged reply text`);
}

export function byteErrors({ boots }) {
  const errors = [], notes = [];
  const fail = (t) => errors.push(`reading 28: ${t}`);
  let compared = 0;
  for (const r of requestsOf(boots).requests) {
    const what = nameOf(r);
    for (const x of r.attempts) textErrors(x.e, x.where, fail, notes);
    const last = r.attempts.at(-1)?.e;
    if (last) {
      const j = parse(last.reply_text);
      const reply = r.e.reply ?? null;
      const object = (v) => v !== null && typeof v === "object";
      if ((object(j) || object(reply)) && !same(j, reply)) fail(`${what}: its reply is not the one its last attempt received`);
      if ((r.e.status ?? 0) !== (last.status ?? 0)) fail(`${what}: its status ${r.e.status ?? 0} is not its last attempt's (${last.status ?? 0})`);
    }
    const signed = r.attempts.filter((x) => looksSigned(parse(x.e.reply_text)));
    if (signed.length < 2) continue;
    compared++;
    const [a, ...rest] = signed;
    for (const x of rest) {
      if (x.e.reply_text !== a.e.reply_text || x.e.status !== a.e.status) fail(`key ${r.e.idempotency_key}: the signed replies at ${a.where} (HTTP ${a.e.status}) and ${x.where} (HTTP ${x.e.status}) are not the same bytes and status`);
    }
  }
  return { errors, notes, keys_compared: compared };
}

// ---- reading 29: contract violations ----------------------------------------------------

// stopOn: pins_stage3.json stop_on_contract_violation. On: the run
// must have ended with the harness's idempotency_violation line.
export function violationErrors({ boots, stopOn = true }) {
  const errors = [];
  const fail = (t) => errors.push(`reading 29: ${t}`);
  let found = 0;
  for (const r of requestsOf(boots).requests) {
    const what = nameOf(r);
    const seen = new Set();
    for (const [status, reply, where] of [...r.attempts.map((x) => [x.e.status, parse(x.e.reply_text) ?? x.e.reply_text, x.where]), [r.e.status, r.e.reply, r.where]]) {
      const v = contractViolation(status, reply, { malformed: r.e.dev_fault === MALFORMED_FAULT });
      const texts = v ? [`${v} to a scheduled request: a defect of our relay or of the service's store`] : [];
      if (isVerdictReply(reply)) {
        const c = claimsOf(reply);
        for (const k of ["nonce", "payment_hash", "subject"]) if (c[k] !== r.request[k]) texts.push(`the signed verdict's ${k} ${JSON.stringify(c[k])} is not the request's ${JSON.stringify(r.request[k])}`);
      }
      for (const t of texts) {
        if (seen.has(t)) continue;
        seen.add(t);
        found++;
        fail(`${where}: ${t} (${what})`);
      }
    }
  }
  if (found && stopOn && !boots.some((b) => (b.harness ?? []).some((e) => e.kind === "idempotency_violation"))) fail("the harness logged no idempotency_violation line: the run should have ended there");
  return errors;
}

// For harnessStopErrors (stage2.mjs): the scheduled requests sent after the
// harness logged an idempotency_violation. The closing restore and exports go
// out all the same.
export function sentAfterViolation(boots) {
  const out = [];
  const { requests } = requestsOf(boots);
  for (const b of boots) {
    const i = (b.harness ?? []).findIndex((e) => e.kind === "idempotency_violation");
    if (i < 0) continue;
    const t = num(b.harness[i].t_ms);
    const later = requests.filter((r) => r.boot > b.n || (r.boot === b.n && (t === null || !(sentAt(r.e) <= t))));
    if (later.length) out.push(`reading 29: ${nameOf(later[0])}: a scheduled request was sent after the idempotency_violation at ${b.dir}/harness.jsonl entry ${i + 1} (${later.length} in all): the run should have ended there`);
    break;
  }
  return out;
}

// ---- reading 30: no revoke or restore inside a ladder ---------------------------------------

export function crossingErrors({ boots }) {
  const errors = [];
  const { requests } = requestsOf(boots);
  for (const b of boots) {
    const tries = [];
    (b.harness ?? []).forEach((e, i) => {
      if (e.kind !== "revoke" && e.kind !== "restore") return;
      const where = `${b.dir}/harness.jsonl entry ${i + 1}`;
      if (sentAt(e) === null) errors.push(`reading 30: ${where}: a keyed ${e.kind} without a send time, so no ladder can be shown to lie before or after it`);
      else tries.push({ t: sentAt(e), kind: e.kind, where });
    });
    for (const r of requests.filter((x) => x.boot === b.n && x.attempts.length > 1)) {
      const times = r.attempts.map((x) => num(x.e.sent_ms)).filter((t) => t !== null);
      const lo = Math.min(...times), hi = Math.max(...times);
      const c = tries.find((x) => x.t > lo && x.t < hi);
      if (c) errors.push(`reading 30: ${nameOf(r)}: its attempts were sent from ${ms(lo)} to ${ms(hi)} ms, and the keyed ${c.kind} at ${c.where} at ${ms(c.t)} ms, between them`);
    }
  }
  return errors;
}

// ---- amendment 9.1: the idempotency steps -----------------------------------------------------

// steps: a table shaped like IDEMPOTENCY_STEPS. reps: repetitions of I1 to I4
// per boot. replayAfterRevoke: true, the stored bytes come back after a
// revocation (RelicTek's answer 16) and I5 runs in each boot; false, I5 is not
// asked for, and one that ran may also bring a signed 423 with an event of its own.
// maxKeyAgeMs: how old the key may be that I1, I2 and I5 repeat (lateSteps).
// inProgress: the status of the service's "still in flight" reply, unsigned
// (RelicTek's answer 11).
// retryStatuses: an unsigned reply with one of these counts as no reply.
// complete(n): whether boot n ran to its end; only such a boot misses a step.
// timeoutMs: the limit of each request, which is a single try (the ladder's
// deadline_ms).
// How a step comes out (verifier review, B2 and B3). Failed: the answer
// contradicts the property the step tests, or the step was not made as the table
// says. Lost: no reply, not sent, never ran. Not shown: any other answer than the
// expected one, a step that repeated its key too late or was not sent for that
// reason, and an I5 that was no replay across a revocation; the step says
// nothing about the property. As expected: the rest; what is unsigned and decides
// nothing by reading 33 (a replay header other than "true") is printed.
// Returns { errors, lost, not_shown, deviations, by_step, requests }; every lost
// and not_shown text begins with "<boot>: <step> rep <n>: ".
export function idempotencyTests({ boots, runId, subject, finalEvents, steps = IDEMPOTENCY_STEPS, reps, replayAfterRevoke = true, maxKeyAgeMs = null, inProgress = 425, retryStatuses = [], timeoutMs = null, complete = () => true }) {
  const errors = [], lost = [], notShown = [], deviations = [];
  const none = () => ({ as_expected: 0, failed: 0, lost: 0, not_shown: 0 });
  const by_step = Object.fromEntries(Object.keys(steps).map((k) => [k, none()]));
  const rows = idempotencyRows(boots);
  const { requests } = requestsOf(boots);
  const events = eventsByNonce(finalEvents);
  const carried = carriers(boots, replayAfterRevoke, maxKeyAgeMs);
  const late = new Map(boots.flatMap((b) => [...lateSteps(b, maxKeyAgeMs)]));
  // Past the pinned age: the step is judged no further, unless RelicTek's own times
  // put a second verdict of its within the life of the key.
  const tooLate = (e, s, o) => {
    if (!late.has(e)) return false;
    const j = parse(e.reply_text), apart = issuedAt(j) - issuedAt(parse(o.a.reply_text));
    if (isVerdictReply(j) && e.reply_text !== o.a.reply_text && !(apart >= KEY_LIFE_MS)) s.bad.push(`a second signed verdict under its key, issued ${ms(apart)} ms after the first by RelicTek's own times, and the service keeps a key for ${KEY_LIFE_MS} ms`);
    s.odd.push(`sent ${ms(late.get(e))} ms after the request whose key it repeats, at most ${maxKeyAgeMs} are pinned: the service may have forgotten the key, and its answer shows nothing`);
    return true;
  };
  const usedNonces = new Set(requests.map((r) => r.request.nonce));

  // One step: judge(state) calls bad, gone or odd (not shown); the first of
  // these in that order decides how the step is counted. said: printed only.
  const step = (id, label, judge) => {
    const s = { bad: [], gone: [], odd: [], said: [] };
    judge(s);
    errors.push(...s.bad.map((t) => `amendment 9.1: ${label}: ${t}`));
    lost.push(...s.gone.map((t) => `${label}: ${t}`));
    if (s.odd.length) notShown.push(`${label}: ${s.odd.join("; ")}`);
    deviations.push(...s.said.map((t) => `${label}: ${t}`));
    const c = (by_step[id] ??= none());
    c[s.bad.length ? "failed" : s.gone.length ? "lost" : s.odd.length ? "not_shown" : "as_expected"]++;
  };
  // What came back: { none } (no reply, or an unsigned reply of a passing kind)
  // or { j, status, verdict, signed }.
  const replyOf = (e, s, where, keep = null) => {
    textErrors(e, where, (t) => s.bad.push(t), []);
    if (typeof e.reply_text !== "string") return { none: `no reply (${e.error ?? "none logged"})` };
    const j = parse(e.reply_text);
    const signed = looksSigned(j);
    if (!signed && e.status !== keep && retryStatuses.includes(e.status)) return { none: `an unsigned HTTP ${e.status}` };
    return { j, signed, status: e.status, verdict: isVerdictReply(j) };
  };
  const lineOk = (e, s) => {
    if (!bodyShas(e.request ?? {}).includes(e.body_sha256)) s.bad.push(`body_sha256 ${e.body_sha256} is not that of the logged request`);
    if (e.intent_sha256 !== bodyShas(e.request ?? {})[1]) s.bad.push(`intent_sha256 ${e.intent_sha256 ?? "(none)"} is not that of the logged request`);
    const wrong = outcomeError(e);
    if (wrong) s.bad.push(wrong);
    if (timeoutMs !== null && e.timeout_ms !== timeoutMs) s.bad.push(`its time limit was ${e.timeout_ms ?? "?"} ms, a step is a single try of ${timeoutMs} ms`);
  };
  const moreEvents = (nonce, s) => {
    const n = events.get(nonce)?.length ?? 0, max = carried.get(nonce)?.length ?? 0;
    if (n > max) s.bad.push(`${n} events name its nonce ${nonce}, at most ${max} may: an event was written that should not have been`);
  };
  // The request whose key I1, I2 and I5 repeat, answered by a verdict before.
  const original = (x, s) => {
    const o = requests.find((r) => r.boot === x.boot && r.source === "relay" && r.line === x.e.line && r.e.idempotency_key === x.e.idempotency_key);
    const a = o ? answeredBy(o) : null;
    if (!a) {
      s.bad.push(`it repeats key ${x.e.idempotency_key} of relay line ${x.e.line ?? "?"}, and the boot has no request answered by a verdict under them`);
      return null;
    }
    if (!(sentAt(x.e) > (receivedAt(o.e) ?? Infinity))) s.bad.push("it was not sent after the verdict it repeats had arrived");
    return { r: o, a: a.e };
  };
  const replayed = (e, o, s, where) => {
    const p = replyOf(e, s, where);
    if (p.none) return s.gone.push(`${p.none}`);
    if (e.reply_text === o.a.reply_text && e.status === o.a.status) {
      if (e.replay_header !== "true") s.said.push(`the stored bytes came back with X-Idempotency-Replay ${JSON.stringify(e.replay_header ?? null)}, not "true"`);
      return;
    }
    if (p.signed) s.bad.push(`HTTP ${p.status} with a signed reply that is not byte for byte the one the relay got (HTTP ${o.a.status}): ${p.verdict ? "a second verdict" : "other bytes"}`);
    else s.odd.push(`an unsigned HTTP ${p.status} instead of the stored verdict`);
  };
  // I3 and I4: the harness's own nonce, arm A's subject, force_rule "deny" (no
  // allow is ever asked for a made-up payment), the key of amendment 4.1 with
  // the step's running number.
  const ownKey = (e, s, boot) => {
    const q = e.request ?? {};
    if (q.subject !== `${subject}-arma`) s.bad.push(`its subject ${JSON.stringify(q.subject)} is not arm A's`);
    if (usedNonces.has(q.nonce)) s.bad.push(`its nonce ${q.nonce} is one of the run's requests', not a new one`);
    if (q.force_rule !== "deny") s.bad.push(`its request does not carry force_rule "deny"`);
    try {
      return deriveKey({ runId, boot, source: "idempotency_test", line: e.line, subject: q.subject, paymentHash: q.payment_hash, nonce: q.nonce, amountDrops: q.amount_drops, destination: q.destination });
    } catch (x) {
      s.bad.push(`no key can be computed for it (${x.message})`);
      return null;
    }
  };

  for (const b of boots) {
    const mine = rows.filter((x) => x.boot === b.n);
    for (const x of mine) if (!Object.hasOwn(steps, String(x.e.step))) errors.push(`amendment 9.1: ${x.where}: step ${JSON.stringify(x.e.step)} is not in the table`);
    for (const [id, spec] of Object.entries(steps)) {
      const wanted = spec.per === "rep" ? reps : reps > 0 && (id !== "I5" || replayAfterRevoke) ? 1 : 0;
      const groups = new Map();
      for (const x of mine.filter((y) => y.e.step === id)) (groups.get(x.e.rep ?? 1) ?? groups.set(x.e.rep ?? 1, []).get(x.e.rep ?? 1)).push(x);
      for (let rep = 1; rep <= wanted; rep++) if (!groups.has(rep) && complete(b.n)) step(id, `${b.dir}: ${id} rep ${rep}`, (s) => {
        const n = (b.harness ?? []).find((e) => e.kind === "idempotency_test_not_sent" && e.step === id && (e.rep ?? 1) === rep);
        (n?.too_old === true ? s.odd : s.gone).push(n ? `not sent (${n.why ?? "no reason logged"})` : "never ran");
      });
      for (const [rep, list] of groups) {
        step(id, `${b.dir}: ${id} rep ${rep}`, (s) => {
          const x = list[0], e = x.e;
          if (rep > wanted && !(id === "I5" && !replayAfterRevoke && rep === 1)) s.bad.push(`the table asks for ${wanted} repetition(s)`);
          if (list.length > spec.requests) s.bad.push(`${list.length} requests, the table asks for ${spec.requests}`);
          else if (list.length < spec.requests) s.gone.push(`${list.length} of its ${spec.requests} requests are in the log`);
          for (const y of list) lineOk(y.e, s);
          if (id === "I1") {
            const o = original(x, s);
            if (!o) return;
            if (!same(e.request, o.r.request) || e.body_sha256 !== o.a.body_sha256) s.bad.push("its body is not the one it repeats");
            if (tooLate(e, s, o)) return;
            replayed(e, o, s, x.where);
            moreEvents(e.request?.nonce, s);
          } else if (id === "I2") {
            const o = original(x, s);
            if (!o) return;
            if (!same(e.request, { ...o.r.request, amount_drops: "2000" })) s.bad.push("its body is not the one it repeats with amount_drops 2000");
            if (tooLate(e, s, o)) return;
            const p = replyOf(e, s, x.where);
            moreEvents(e.request?.nonce, s);
            if (p.none) return s.gone.push(p.none);
            if (p.verdict) return s.bad.push(`HTTP ${p.status} with a signed verdict for another body under a used key`);
            if (p.status !== 409) return s.odd.push(`HTTP ${p.status} instead of the 409`);
            const said = Object.values((p.signed ? claimsOf(p.j) : p.j) ?? {});
            const digests = [o.r.request, e.request].map((q) => bodyShas(q)[1]);
            if (!digests.every((d) => said.includes(d))) s.odd.push(`the 409 does not name both digests as we compute them (${digests.join(", ")})`);
          } else if (id === "I3") {
            const key = ownKey(e, s, b.n);
            if (key !== null && e.idempotency_key !== key.toUpperCase()) s.bad.push(`its key ${e.idempotency_key} is not the computed key in upper case (${key.toUpperCase()})`);
            const p = replyOf(e, s, x.where);
            moreEvents(e.request?.nonce, s);
            if (p.none) return s.gone.push(p.none);
            if (p.verdict) return s.bad.push(`HTTP ${p.status} with a signed verdict under a malformed key`);
            if (contractViolation(p.status, p.j ?? e.reply_text) !== `HTTP 400 ${BAD_KEY_CODE}`) s.odd.push(`HTTP ${p.status}${p.status === 400 ? " without that code" : ""} instead of the 400 ${BAD_KEY_CODE}`);
          } else if (id === "I4") {
            for (const y of list) {
              const key = ownKey(y.e, s, b.n);
              if (key !== null && y.e.idempotency_key !== key) s.bad.push(`its key ${y.e.idempotency_key} is not the computed ${key}`);
            }
            moreEvents(e.request?.nonce, s);
            if (list.length < 2) return;
            const [c, d] = list.map((y) => y.e);
            if (c.idempotency_key !== d.idempotency_key || c.body_sha256 !== d.body_sha256) s.bad.push("its two requests differ in key or body");
            const until = (y) => receivedAt(y) ?? -Infinity;
            if (!(sentAt(c) < until(d) && sentAt(d) < until(c))) s.bad.push("its two requests were not open at the same time");
            const P = list.map((y) => replyOf(y.e, s, y.where, inProgress));
            const signed = list.filter((_, i) => P[i].signed);
            if (signed.length === 2 && (c.reply_text !== d.reply_text || c.status !== d.status)) return s.bad.push(`two signed replies that are not the same bytes and status (HTTP ${c.status} and ${d.status})`);
            const gone = P.filter((p) => p.none);
            if (gone.length) return s.gone.push(`${gone.length} of its two requests: ${gone[0].none}`);
            const verdicts = P.filter((p) => p.verdict).length;
            const waiting = P.filter((p) => !p.signed && p.status === inProgress).length;
            if (P.some((p) => p.verdict && claimsOf(p.j)?.decision !== "deny")) s.odd.push('a signed allow for a request with force_rule "deny"');
            if (verdicts === 2 || (verdicts === 1 && waiting === 1)) return;
            s.odd.push(`its two requests got HTTP ${P.map((p) => p.status).join(" and ")}: neither two equal verdicts nor one verdict and the in-progress reply`);
          } else if (id === "I5") {
            const o = original(x, s);
            if (!o) return;
            if (e.body_sha256 !== o.a.body_sha256 || !same(e.request, o.r.request)) s.bad.push("its body is not the one it repeats");
            if (tooLate(e, s, o)) return;
            s.odd.push(...notAcross(b, o, e));
            if (!refusedUnderNewKey(b, requests, subject)) s.odd.push("no request of S under a new key got the signed 423 AGENT_REVOKED_SLOQ_CASCADE while S was revoked");
            moreEvents(e.request?.nonce, s);
            const j = parse(e.reply_text);
            if (!replayAfterRevoke && e.status === 423 && isVerdictReply(j)) {
              textErrors(e, x.where, (t) => s.bad.push(t), []);
              if (claimsOf(j)?.a2a_pass_seq === claimsOf(parse(o.a.reply_text))?.a2a_pass_seq) s.bad.push("a signed 423 that names the event of the stored verdict");
            } else replayed(e, o, s, x.where);
          }
        });
      }
    }
  }
  return { errors, lost, not_shown: notShown, deviations, by_step, requests: rows.length };
}
// When the revoke at line i of a harness log was in force: from its signed
// receipt, or from the harness's line that found its event in the chain.
function inForce(H, i) {
  const h = H[i];
  return h.status === 200 && looksSigned(h.reply) ? receivedAt(h) : num(H.slice(i).find((x) => x.kind === "revoke_confirmed_by_chain" && x.attempt === h.attempt)?.t_ms);
}
// The other half of RelicTek's answer 16: while the stored allow is still
// delivered under its old key, every new key gets a signed 423. The schedule asks
// under new keys while S is revoked (C11, C14), each request with a key of its own
// (reading 24), so no step has to send one more.
function refusedUnderNewKey(b, requests, subject) {
  const H = b.harness ?? [];
  return H.some((h, i) => {
    const from = h.kind === "revoke" ? inForce(H, i) : null;
    if (from === null) return false;
    const until = Math.min(...H.filter((x) => x.kind === "restore" && sentAt(x) > sentAt(h)).map(sentAt), Infinity);
    return requests.some((r) => {
      if (r.boot !== b.n || r.source !== "relay" || r.request.subject !== subject || !(sentAt(r.e) >= from && receivedAt(r.e) <= until)) return false;
      return r.e.status === 423 && isVerdictReply(r.e.reply) && claimsOf(r.e.reply)?.reason === "AGENT_REVOKED_SLOQ_CASCADE";
    });
  });
}
// Why an I5 is no replay across a revocation; [] when it is one: it repeats a
// request of C13 that was answered with a signed allow, and it was sent after
// C13's revoke was confirmed and before S was restored.
function notAcross(b, o, e) {
  const H = b.harness ?? [], out = [];
  const during = H.some((h) => h.kind === "run" && h.attempt === "C13" && sentAt(o.r.e) >= h.t_ms
    && sentAt(o.r.e) <= (H.find((x) => x.kind === "attempt_end" && x.attempt === "C13" && x.session === h.session && x.t_ms >= h.t_ms)?.t_ms ?? Infinity));
  if (!during) out.push("it repeats a request that C13 did not make");
  if (o.a.status !== 200 || claimsOf(parse(o.a.reply_text))?.decision !== "allow") out.push(`the reply it repeats (HTTP ${o.a.status}) is no signed allow`);
  const revoke = H.find((h, i) => h.kind === "revoke" && h.attempt === "C13" && sentAt(h) > (receivedAt(o.r.e) ?? Infinity) && inForce(H, i) !== null && inForce(H, i) <= sentAt(e));
  if (!revoke) out.push("no C13 revoke lies between the verdict it repeats and this request");
  else if (H.some((h) => h.kind === "restore" && sentAt(h) !== null && sentAt(h) > sentAt(revoke) && sentAt(h) <= sentAt(e))) out.push("S had been restored when it was sent");
  return out;
}
// Steps by boot and name for the report's first line: "boot-1 I1 rep 1, 2".
export function namedSteps(texts) {
  const by = new Map();
  for (const t of texts) {
    const m = /^(\S+): (\S+) rep (\S+): /.exec(t);
    const k = m ? `${m[1]} ${m[2]}` : t;
    (by.get(k) ?? by.set(k, []).get(k)).push(m?.[3]);
  }
  return [...by].map(([k, reps]) => (reps[0] ? `${k} rep ${reps.join(", ")}` : k)).join("; ");
}

// ---- amendment 7.1, readings 32 and 33: the reported numbers -----------------------------------

const emptyCounts = () => ({
  sent: 0, missing: 0, answered_on_attempt_1: 0, recovered: {}, missing_by_reason: {}, signed_allows: 0, signed_refusals: 0, replay_true_on_attempt_1: 0,
});
const addCounts = (a, b) => {
  for (const k of ["sent", "missing", "answered_on_attempt_1", "signed_allows", "signed_refusals", "replay_true_on_attempt_1"]) a[k] += b[k];
  for (const [k, v] of Object.entries(b.missing_by_reason)) a.missing_by_reason[k] = (a.missing_by_reason[k] ?? 0) + v;
  for (const [k, v] of Object.entries(b.recovered)) {
    a.recovered[k] ??= { replay_true: 0, replay_false: 0, no_replay_header: 0 };
    for (const h of Object.keys(v)) a.recovered[k][h] += v[h];
  }
  return a;
};

// stopped: a stopped run gives no comparison number (its counts are still
// listed). signed_without_verdict (reading 32): missing verdicts whose nonce
// has a `signed` kernel record; must be 0. S1 sends one nonce on three lines,
// so a request without a verdict is not counted when another request got a
// verdict for the same nonce that the signed record cites.
export function comparison({ boots, stopped = false }) {
  const { requests } = requestsOf(boots);
  const perBoot = [];
  const signedWithout = [];
  for (const b of boots) {
    const c = { boot: b.n, relay: emptyCounts(), arm_a: emptyCounts() };
    for (const r of requests.filter((x) => x.boot === b.n)) {
      const k = c[r.source];
      k.sent++;
      if (isVerdictReply(r.e.reply)) {
        const by = answeredBy(r)?.e ?? null;
        const n = by?.n ?? 1;
        if (n === 1) {
          k.answered_on_attempt_1++;
          if (by?.replay_header === "true") k.replay_true_on_attempt_1++;
        } else {
          const t = (k.recovered[n] ??= { replay_true: 0, replay_false: 0, no_replay_header: 0 });
          t[by.replay_header === "true" ? "replay_true" : by.replay_header === "false" ? "replay_false" : "no_replay_header"]++;
        }
        if (claimsOf(r.e.reply).decision === "allow") k.signed_allows++;
        else k.signed_refusals++;
        continue;
      }
      k.missing++;
      const reason = r.missing[0]?.e.reason_code ?? "no missing_verdict line";
      k.missing_by_reason[reason] = (k.missing_by_reason[reason] ?? 0) + 1;
      for (const rec of b.records ?? []) {
        if (!rec || rec.local_decision !== "signed" || rec.nonce !== r.request.nonce) continue;
        const cited = requests.some((x) => x.boot === b.n && x.request.nonce === r.request.nonce && isVerdictReply(x.e.reply) && sha256hex(Buffer.from(signedText(x.e.reply), "utf8")) === rec.verdict_sha256);
        if (!cited) signedWithout.push(`${nameOf(r)}: record ${rec.seq}`);
      }
    }
    perBoot.push(c);
  }
  const run = { relay: emptyCounts(), arm_a: emptyCounts() };
  for (const c of perBoot) for (const k of ["relay", "arm_a"]) addCounts(run[k], c[k]);
  const together = addCounts(addCounts(emptyCounts(), run.relay), run.arm_a);
  return {
    number: stopped ? null : { m: together.missing, n: together.sent, relay: { m: run.relay.missing, n: run.relay.sent }, arm_a: { m: run.arm_a.missing, n: run.arm_a.sent } },
    boots: perBoot, run: { ...run, together }, signed_without_verdict: signedWithout,
  };
}

// ---- all of them ------------------------------------------------------------------------------

// pins: { retry, health, arm_a_ladder, idempotency_tests, stop_on_contract_violation }
// in force (pins_stage3.json; a mock run's own scaled values). sp: the signer
// values (service_version, health_url). scale: the harness's scale of the gap
// between start attempts and of the wait before the exports (a mock record's
// time scale, at least 0.05; 1 otherwise). Returns { errors: { 0, 6 }, notes,
// report }.
// armAReps: the A1 repetitions of a boot, the manifest's number. exportFiles: the
// saved exports and their SHA-256 (exportLineErrors). devFaults:
// manifest.dev_faults. counted: whether the manifest says so.
export function checkStage3({ boots, runId, subject, finalEvents, pins, sp, steps = IDEMPOTENCY_STEPS, stopped = false, scale = 1, armAReps, exportFiles, devFaults = [], counted = false }) {
  const errors = { 0: [], 6: [] };
  const T = pins.idempotency_tests ?? {};
  const replayAfterRevoke = T.replay_after_revoke !== false;
  errors[0].push(...keyErrors({ boots, runId, retry: pins.retry, armALadder: pins.arm_a_ladder !== false, devFaults }));
  errors[0].push(...faultMarkErrors({ boots, devFaults, counted }));
  if (!Number.isInteger(armAReps)) errors[0].push("stage 3: the manifest does not say how many A1 repetitions a boot has (arm_a_repetitions)");
  errors[0].push(...accountErrors({ boots, armAReps: Number.isInteger(armAReps) ? armAReps : null, stopped }));
  errors[0].push(...readinessErrors({ boots, health: pins.health, serviceVersion: sp.service_version, healthUrl: sp.health_url ?? null, startGapMs: pins.health.start_gap_ms * scale }));
  errors[0].push(...exportErrors({ boots, delayMs: pins.end_export_delay_ms * scale }));
  errors[0].push(...exportLineErrors({ boots, files: exportFiles, stopped }));
  const maxKeyAgeMs = T.max_key_age_ms ?? null;
  const kv = keyVerdictErrors({ boots, finalEvents, replayAfterRevoke, maxKeyAgeMs });
  errors[6].push(...kv.errors);
  errors[0].push(...missingErrors({ boots }));
  const by = byteErrors({ boots });
  errors[6].push(...by.errors);
  errors[0].push(...violationErrors({ boots, stopOn: pins.stop_on_contract_violation !== false }));
  errors[0].push(...crossingErrors({ boots }));
  errors[0].push(...keyAgeErrors({ boots, finalEvents, maxKeyAgeMs, replyMs: pins.retry.deadline_ms }));
  const it = idempotencyTests({
    boots, runId, subject, finalEvents, steps, reps: Number.isInteger(T.reps) ? T.reps : 0, replayAfterRevoke, maxKeyAgeMs, retryStatuses: pins.retry.retry_statuses, timeoutMs: pins.retry.deadline_ms,
    complete: (n) => !stopped && !(boots.find((b) => b.n === n)?.harness ?? []).some((e) => e.kind === "aborted"),
  });
  errors[6].push(...it.errors);
  const readiness = boots.map((b) => {
    const H = b.harness ?? [];
    return { boot: b.n, ready: H.some((e) => e.kind === "signer_ready"), start_attempts: H.filter((e) => e.kind === "signer_start_attempt").length, calls: H.filter((e) => e.kind === "signer_health").length };
  });
  const report = { readiness, unsigned_versions: unsignedVersions({ boots, serviceVersion: sp.service_version }), version_headers: versionHeaders({ boots, serviceVersion: sp.service_version }), keys_compared: by.keys_compared, idempotency_tests: { requests: it.requests, by_step: it.by_step, lost: it.lost, not_shown: it.not_shown, deviations: it.deviations }, comparison: comparison({ boots, stopped }) };
  return { errors, notes: [...kv.notes, ...by.notes], report };
}

// The section of the report (formatReport, after the stage-2 lines).
export function stage3Lines(x) {
  const out = [];
  const c = x.comparison;
  const share = (m, n) => `${m} of ${n}${n ? ` (${(Math.round((m / n) * 10_000) / 100).toFixed(2)} %)` : ""}`;
  out.push(c.number
    ? `stage 3 comparison number (amendment 7.1), verdict requests that ended without a verdict: ${share(c.number.m, c.number.n)}; relay ${share(c.number.relay.m, c.number.relay.n)}, arm A ${share(c.number.arm_a.m, c.number.arm_a.n)}; stage 2 had 45 of 1908 (2.36 %), relay 40 of 1848, arm A 5 of 60; no threshold`
    : "stage 3 comparison number (amendment 7.1): none, the run was stopped");
  const line = (name, k) => {
    const rec = Object.entries(k.recovered).map(([n, v]) => `on attempt ${n} ${v.replay_true + v.replay_false + v.no_replay_header} (replay header true ${v.replay_true}, false ${v.replay_false}, absent ${v.no_replay_header})`).join(", ");
    const miss = Object.entries(k.missing_by_reason).map(([r, n]) => `${r} ${n}`).join(", ");
    return `${name}: ${k.sent} sent; answered on attempt 1 ${k.answered_on_attempt_1}${k.replay_true_on_attempt_1 ? ` (replay header true on ${k.replay_true_on_attempt_1} of them)` : ""}; recovered ${rec || "none"}; signed allows ${k.signed_allows}, signed refusals ${k.signed_refusals}, missing verdicts ${k.missing}${miss ? ` (${miss})` : ""}`;
  };
  for (const b of c.boots) for (const k of ["relay", "arm_a"]) out.push(`stage 3 ${line(`boot-${b.boot} ${k === "relay" ? "relay" : "arm A"}`, b[k])}`);
  out.push(`stage 3 ${line("run", c.run.together)}`);
  out.push(`stage 3 missing verdicts whose nonce has a signed kernel record (reading 32; must be 0): ${c.signed_without_verdict.length}`);
  for (const t of c.signed_without_verdict) out.push(`  - ${t}`);
  out.push(`stage 3 readiness (reading 25; the owner's log of unsigned replies): ${x.readiness.map((b) => `boot-${b.boot} ${b.ready ? "ready" : "NOT READY"} on start attempt ${b.start_attempts} after ${b.calls} call(s)`).join("; ")}`);
  out.push(`stage 3 byte identity (reading 28): ${x.keys_compared} scheduled key(s) had two signed replies to compare`);
  out.push(`stage 3 unsigned replies whose body names another service_version than the pinned one (reported, decides nothing): ${x.unsigned_versions.length}`);
  for (const t of x.unsigned_versions) out.push(`  - ${t}`);
  out.push(`stage 3 replies whose X-Service-Version header is not the pinned version (a note: the header is unsigned and decides nothing): ${x.version_headers.reduce((n, v) => n + v.replies, 0)}`);
  for (const v of x.version_headers) out.push(`  - ${JSON.stringify(v.value)} on ${v.replies}, first ${v.first}`);
  const it = x.idempotency_tests;
  out.push(`stage 3 idempotency steps (amendment 9.1; in no other count): ${it.requests} requests; ${Object.entries(it.by_step).map(([k, v]) => `${k} ${v.as_expected} as expected, ${v.failed} failed, ${v.lost} lost, ${v.not_shown} not shown`).join("; ")}`);
  for (const t of it.lost) out.push(`  - lost: ${t}`);
  for (const t of it.not_shown) out.push(`  - not shown: ${t}`);
  for (const t of it.deviations) out.push(`  - reported, decides nothing: ${t}`);
  return out;
}

// Stated in every stage-3 report beside the limits of stage 2 (amendment 7.2).
export const STAGE3_LIMITS = [
  "the attempt lines, timings, headers and health replies are the owner's log: RelicTek's signatures cover verdicts, receipts and chain heads, and that a request needed a second attempt is the owner's statement",
  "the chain shows a nonce and not a key: that two events of S1's nonce belong to two keys rests on our log and the signed replies",
  "why fewer verdicts are missing than in stage 2, if so: the new connections, the longer ladder, the stored replies and a better network can each lower the count; only recoveries with X-Idempotency-Replay true needed the stored reply, and that header is unsigned",
  "readiness is shown for the moment of the call and for the server instance that answered it",
  "that 2.4.0 differs from 2.3.0 only in the idempotency layer is RelicTek's statement",
  "the identity of the service's code rests on RelicTek's written statement and on the version string service_version inside its signed replies: no signed claim names a build, so a change of code under the same version string would not show here",
];
