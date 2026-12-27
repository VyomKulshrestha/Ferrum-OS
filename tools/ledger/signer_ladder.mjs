// Stage 3: the retry ladder of one verdict request (amendment 4.2), shared by
// the relay and arm A. Every attempt sends the same body bytes under the same
// idempotency key on a new connection. The numbers come from the `retry`
// block of pins_stage3.json; none is repeated here.
//
// The ladder logs nothing and judges no signature. It hands each attempt to
// `onAttempt` and returns the final reply; the caller writes the lines.
import { sha256hex } from "./lib/codec.mjs";
import { looksSigned } from "./envelope.mjs";
import { isVerdictReply } from "./silence.mjs";
import { KEY_RE } from "./idempotency.mjs";
import { signerRequest } from "./signer_transport.mjs";

// Why a request was not sent, or why our own side ended a ladder early: the
// spelling of relay.mjs NOT_SENT_REASONS.
export const CUT_NO_SLOT = "no_slot";
export const CUT_BUDGET = "request_budget";
export const CUT_STOPPED = "stopped";
// Another attempt would have run past the owner's silence in S1 or S5
// (`windowLeft` of runLadder).
export const CUT_WINDOW = "step_window";
// A wait that ended late (a busy host) left no time for the attempt it was
// made for: our side's loss, not the signer's (verifier review 2, B5).
export const CUT_LATE = "woke_late";

// retry.on_425: an unsigned 425 says that the first request under the key is
// still open. "ask_again" (pinned; RelicTek accepted it on 26 December 2026): it
// uses up no attempt; the ladder waits for Retry-After within the bounds of
// retry.ask_again and asks again under the same key, each request with its own
// connection, number, line and pacer slot, until the deadline or max_asks
// requests in all. "attempt" (not in use, and what a block without on_425 means):
// it uses up an attempt like a 503.
const ASK_AGAIN = "ask_again";
// The most requests one ladder can make.
export const maxRequests = (retry) => (retry.on_425 === ASK_AGAIN ? retry.ask_again.max_asks : retry.attempt_timeouts_ms.length);

// The wait after an unsigned 429 without a usable Retry-After.
const DEFAULT_429_WAIT_MS = 1_000;
// How often a wait between attempts looks at `cancelled()`.
const POLL_MS = 50;

// Throws on a `retry` block the ladder cannot follow.
export function checkRetry(retry) {
  const bad = (why) => {
    throw new Error(`retry parameters: ${why}`);
  };
  const r = retry ?? bad("missing");
  const list = (v) => Array.isArray(v) && v.every((x) => Number.isFinite(x) && x >= 0);
  if (!list(r.attempt_timeouts_ms) || !r.attempt_timeouts_ms.length || r.attempt_timeouts_ms.some((x) => x <= 0)) bad("attempt_timeouts_ms must be a list of positive numbers");
  if (!list(r.backoff_ms) || r.backoff_ms.length !== r.attempt_timeouts_ms.length - 1) bad("backoff_ms must hold one number for each gap between attempts");
  if (![undefined, "attempt", ASK_AGAIN].includes(r.on_425)) bad(`on_425 must be "attempt" or "${ASK_AGAIN}"`);
  const a = r.ask_again;
  if (r.on_425 === ASK_AGAIN && !(a && list([a.min_wait_ms, a.max_wait_ms]) && a.min_wait_ms <= a.max_wait_ms && Number.isInteger(a.max_asks) && a.max_asks > 0)) bad("ask_again must hold min_wait_ms, max_wait_ms and max_asks");
  if (!Number.isFinite(r.deadline_ms) || r.deadline_ms <= 0) bad("deadline_ms must be a positive number");
  if (!Number.isFinite(r.min_attempt_ms) || r.min_attempt_ms <= 0) bad("min_attempt_ms must be a positive number");
  if (!Array.isArray(r.retry_statuses) || !r.retry_statuses.every(Number.isInteger)) bad("retry_statuses must be a list of HTTP statuses");
  if (r.new_connection !== true) bad("new_connection must be true: the transport opens a new connection for every call");
  return r;
}

// Retry-After in seconds, as ms; null when absent, not a number, or not above
// zero (the date form is not read, as in stage 2).
function retryAfterMs(headers) {
  const v = Number(headers?.["retry-after"]);
  return Number.isFinite(v) && v > 0 ? v * 1000 : null;
}

// What an unsigned reply says of itself, for its log line: RelicTek's 409, 400
// and 425 carry `error` and `service_version` (its answers 11 and 17). Null for
// any other reply. Unsigned, so nothing is decided by it.
export function unsignedBody(json) {
  const text = (v) => (typeof v === "string" ? v.slice(0, 200) : null);
  const b = json && typeof json === "object" && !looksSigned(json) ? json : {};
  return { body_error: text(b.error), body_service_version: text(b.service_version) };
}

// - url, bodyBytes (a Buffer), key: the request. retry: the pinned block.
// - pacer: a SignerPacer (relay.mjs) or null. Every attempt takes a slot. The
//   first one is waited for up to pacerMaxWaitMs, before the deadline starts;
//   later ones only as long as a useful attempt still fits.
// - cancelled(): a reason text when our side wants the ladder to end (relay
//   stopped, signer declared silent, budget spent), else null.
// - clock(): ms. sleep(ms): a promise. transport: signerRequest.
// - onAttempt(attempt): called, and awaited, before the next attempt is sent.
// - what: the pacer's label for the request.
// - onFirstSend(sentMs): called once, when attempt 1 has its slot and is about
//   to go out. It may return { bodyBytes, key } to send instead (a development
//   fault that changes the request is applied only to a request that is sent).
// - windowLeft(): the ms within which an attempt sent now has to be over, or
//   null for no such limit. It is asked before every attempt after the first:
//   one whose whole time limit does not fit is not sent, and the ladder is cut.
//   No time limit is shortened by it.
//
// Returns
// { sent: false, not_sent: <reason>, pacer_wait_ms } when attempt 1 never went
// out, otherwise
// { sent: true, not_sent: null, sent_ms, received_ms, status, headers, text,
//   json, error, attempts, answered_on_attempt, cut, internal_error,
//   pacer_wait_ms, pacer_window }
// where sent_ms is attempt 1's send and received_ms the end of the ladder;
// status, headers, text, json and error are the last attempt's (error is
// null, "TIMEOUT" or "UNREACHABLE"); answered_on_attempt is the attempt that
// brought a verdict (silence.mjs isVerdictReply) or null; cut is the reason
// our own side ended a ladder that had another attempt left, or null;
// internal_error is an error thrown by our own code during an attempt (never
// a signer failure, never retried), or null; pacer_wait_ms is the sum over
// all attempts and pacer_window attempt 1's.
export async function runLadder({
  url, bodyBytes, key, retry, pacer = null, cancelled = () => null,
  clock = () => performance.now(), sleep = (t) => new Promise((r) => setTimeout(r, t)),
  onAttempt = () => {}, transport = signerRequest, pacerMaxWaitMs = 90_000, what = "verdict", onFirstSend = null, windowLeft = () => null,
}) {
  checkRetry(retry);
  let body, bodySha;
  const setRequest = () => {
    if (!KEY_RE.test(String(key))) throw new Error("runLadder: the key does not have the agreed form");
    if (!Buffer.isBuffer(bodyBytes)) throw new Error("runLadder: bodyBytes must be a Buffer");
    // A copy, so that no caller can change the bytes between two attempts.
    body = Buffer.from(bodyBytes);
    bodySha = sha256hex(body);
  };
  setRequest();
  const max = retry.attempt_timeouts_ms.length;
  const again = retry.on_425 === ASK_AGAIN ? retry.ask_again : null;
  const why = () => {
    const c = cancelled();
    return c ? (typeof c === "string" ? c : CUT_STOPPED) : null;
  };

  // One pacer slot: { reason } is null when it was granted.
  let pacerWaitMs = 0;
  const slot = async (maxWaitMs) => {
    if (why()) return { reason: why(), wait_ms: 0, window: null };
    if (!pacer) return { reason: null, wait_ms: null, window: null };
    const t = clock();
    const info = {};
    const got = await pacer.take({ maxWaitMs, cancelled: () => why() !== null, what, info });
    const waited = clock() - t;
    pacerWaitMs += waited;
    let reason = why();
    if (!got) reason ??= pacer.budgetHit ? CUT_BUDGET : pacer.stopped ? CUT_STOPPED : CUT_NO_SLOT;
    return { reason, wait_ms: Math.round(waited), window: info.window ?? null };
  };

  let taken = await slot(pacerMaxWaitMs);
  if (taken.reason) return { sent: false, not_sent: taken.reason, pacer_wait_ms: Math.round(pacerWaitMs) };

  const firstWindow = taken.window;
  const attempts = [];
  let start = null, deadline = null, last = null, cut = null, internalError = null, answeredOn = null;
  // n: the request's number, which its log line carries. used: the attempts used
  // up before it, which choose its time limit and the X-Attempt-Number it is sent
  // with; the two differ only by the 425s of "ask_again". So the header never
  // passes the number of attempts, 4, which is what RelicTek accepted.
  for (let n = 1, used = 0; ; n++) {
    const sentMs = clock();
    if (n === 1) {
      start = sentMs;
      deadline = start + retry.deadline_ms;
      const other = onFirstSend?.(sentMs);
      if (other) {
        ({ bodyBytes, key } = other);
        setRequest();
      }
    }
    const timeoutMs = Math.min(retry.attempt_timeouts_ms[used], deadline - sentMs);
    let r = null;
    try {
      r = await transport({
        url, method: "POST", body, timeoutMs,
        headers: { "content-type": "application/json", "x-idempotency-key": key, "x-attempt-number": String(used + 1) },
      });
    } catch (e) {
      internalError = e;
    }
    const receivedMs = clock();
    const whole = r !== null && r.error === null;
    const text = whole ? r.bytes.toString("utf8") : null;
    let json = null;
    if (whole) {
      try {
        json = JSON.parse(text);
      } catch {}
    }
    const signed = looksSigned(json);
    const outcome = internalError ? "INTERNAL_ERROR"
      : !whole ? (r.error === "TimeoutError" ? "TIMEOUT" : "UNREACHABLE")
      : isVerdictReply(json) ? "VERDICT"
      : signed ? "SIGNED_NO_DECISION" : "UNSIGNED";
    if (outcome === "VERDICT") answeredOn = n;
    const h = r?.headers ?? {};
    last = { status: r?.status ?? 0, headers: h, text, json, error: outcome === "TIMEOUT" || outcome === "UNREACHABLE" ? outcome : null };
    const attempt = {
      n, idempotency_key: key, body_sha256: bodySha, sent_ms: sentMs, received_ms: receivedMs, timeout_ms: timeoutMs,
      outcome, status: last.status, error: internalError ? (internalError.name ?? "Error") : r.error, error_code: r?.error_code ?? null,
      replay_header: h["x-idempotency-replay"] ?? null, version_header: h["x-service-version"] ?? null,
      date: h.date ?? null, retry_after: h["retry-after"] ?? null,
      reply_text: text, reply_sha256: whole ? sha256hex(r.bytes) : null, ...unsignedBody(json),
      local_port: r?.local_port ?? null, connect_ms: r?.timing?.connect_ms ?? null, tls_ms: r?.timing?.tls_ms ?? null, first_byte_ms: r?.timing?.first_byte_ms ?? null,
      pacer_wait_ms: taken.wait_ms, pacer_window: taken.window,
    };
    attempts.push(attempt);
    await onAttempt(attempt);

    // Retried: a failed network path, and an unsigned reply with a status of
    // the list. Every other reply ends the ladder, a signed one whatever its
    // status.
    const failed = last.error !== null || (outcome === "UNSIGNED" && retry.retry_statuses.includes(last.status));
    if (!failed) break;
    const busy = again !== null && outcome === "UNSIGNED" && last.status === 425;
    if (!busy) used++;
    if (used === max || (again && n >= again.max_asks)) break;
    const asked = whole ? retryAfterMs(h) ?? (last.status === 429 ? DEFAULT_429_WAIT_MS : 0) : 0;
    const until = receivedMs + (busy ? Math.min(Math.max(asked, again.min_wait_ms), again.max_wait_ms) : Math.max(retry.backoff_ms[used - 1], asked));
    // No useful attempt fits after the wait: the ladder ends now.
    if (deadline - until < retry.min_attempt_ms) break;
    // The next attempt, sent at `at`, would run past the step's window.
    const pastWindow = (at) => {
      const left = windowLeft();
      return left !== null && at - clock() + Math.min(retry.attempt_timeouts_ms[used], deadline - at) > left;
    };
    if (pastWindow(until)) {
      cut = CUT_WINDOW;
      break;
    }
    while ((cut = why()) === null && clock() < until) await sleep(Math.min(POLL_MS, until - clock()));
    if (cut) break;
    const room = deadline - clock() - retry.min_attempt_ms;
    if (room < 0) {
      cut = CUT_LATE;
      break;
    }
    taken = await slot(room);
    // A slot granted too late for a useful attempt counts as none.
    if (!taken.reason && deadline - clock() < retry.min_attempt_ms) taken.reason = CUT_NO_SLOT;
    if (!taken.reason && pastWindow(clock())) taken.reason = CUT_WINDOW;
    if (taken.reason) {
      cut = taken.reason;
      break;
    }
  }
  return {
    sent: true, not_sent: null, sent_ms: start, received_ms: clock(), ...last,
    attempts, answered_on_attempt: answeredOn, cut, internal_error: internalError,
    pacer_wait_ms: Math.round(pacerWaitMs), pacer_window: firstWindow,
  };
}

// The reason our own side ended a sent request's ladder, or null: the
// ladder's `cut`, or "internal_error" for an error of our own code.
export const ladderCut = (r) => r.cut ?? (r.internal_error ? "internal_error" : null);

// The `missing_verdict` line of a ladder that ended without a verdict
// (amendment 4.4), without the caller's timestamps; null when a verdict came.
// It carries no decision and no status: what the attempts met is in
// `attempt_outcomes`. `r` is runLadder's result for a request that was sent.
// reason_code, first match: our side ended the ladder; the last attempt got a
// signed reply without a decision; it got an unsigned reply; it got none
// (whatever an earlier attempt got).
export function missingVerdict(r, { boot, source, line, step = null, session = null, body }) {
  if (r.answered_on_attempt !== null) return null;
  const last = r.attempts.at(-1);
  return {
    kind: "missing_verdict", evidence_class: "MISSING_VERDICT", decision: null, http_status: null, signed_by_gate: false,
    reason_code: ladderCut(r) ? "RELAY_LADDER_CUT" : last.outcome === "SIGNED_NO_DECISION" ? "RELAY_SIGNED_NO_DECISION" : last.outcome === "UNSIGNED" ? "RELAY_UNSIGNED_REPLY" : "RELAY_TRANSPORT_TIMEOUT",
    idempotency_key: last.idempotency_key, attempts: r.attempts.length, transport_error: last.error, recorded_at_utc: new Date().toISOString(),
    boot, source, line, attempt: step?.attempt ?? null, rep: step?.rep ?? null, sub: step?.sub ?? null, session,
    subject: body.subject, payment_hash: body.payment_hash, nonce: body.nonce,
    attempt_outcomes: r.attempts.map((a) => ({ n: a.n, outcome: a.outcome, status: a.status, error_code: a.error_code })),
  };
}
