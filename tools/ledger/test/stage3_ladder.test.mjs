// The stage 3 retry ladder (amendment 4.2) on a fake clock, and once against
// a loopback server with the real transport.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { runLadder, checkRetry } from "../signer_ladder.mjs";
import { SignerPacer } from "../relay.mjs";

const RETRY = { attempt_timeouts_ms: [1500, 3000, 5000, 5000], backoff_ms: [100, 250, 500], deadline_ms: 15_500, min_attempt_ms: 500, retry_statuses: [425, 429, 500, 502, 503, 504], new_connection: true };
const FALLBACK = { ...RETRY, attempt_timeouts_ms: [1500, 3000, 5000], backoff_ms: [100, 250], deadline_ms: 10_000 };
const KEY = "03fdc006-b1c1-499f-9826-f0a2c1494f21";
const BODY = Buffer.from('{"mode":"testnet"}');

const signedReply = (claims) => JSON.stringify({ ...claims, signature: "c2ln", proof: { signed_canonical_jcs: JSON.stringify(claims) } });
const ALLOW = signedReply({ decision: "allow" });
const DENY = signedReply({ decision: "deny" });
const reply = (status, text = '{"error":"x"}', headers = {}, takes = 20) => ({ status, text, headers, takes });
const timeout = { error: "TimeoutError" };
const reset = { error: "Error", code: "ECONNRESET", takes: 5 };

// A ladder on a fake clock. `script`: what each attempt meets, the last entry
// repeated. `slots(n, opts, clock)`: the pacer's answer for slot n.
async function ladder(script, { retry = RETRY, slots = null, start = 1000, ...o } = {}) {
  let now = start;
  const clock = { now: () => now, add: (ms) => (now += ms) };
  const calls = [], takes = [], logged = [];
  const pacer = {
    budgetHit: false, stopped: false,
    async take(opts) {
      takes.push({ at: now - start, maxWaitMs: opts.maxWaitMs, what: opts.what });
      const got = slots ? slots(takes.length, opts, clock, pacer) : true;
      if (got) opts.info.window = takes.length - 1;
      return got;
    },
  };
  const transport = async (req) => {
    assert.equal(logged.length, calls.length, "every earlier attempt is logged before the next is sent");
    calls.push({ ...req, at: now - start });
    const s = script[Math.min(calls.length, script.length) - 1];
    if (s instanceof Error) throw s;
    const none = { headers: {}, bytes: null, timing: { connect_ms: 1, tls_ms: null, first_byte_ms: null }, local_port: 1 };
    if (s.error === "TimeoutError") {
      now += req.timeoutMs;
      return { ...none, status: 0, error: s.error, error_code: null };
    }
    now += s.takes;
    if (s.error) return { ...none, status: 0, error: s.error, error_code: s.code };
    return { status: s.status, headers: s.headers, bytes: Buffer.from(s.text), error: null, error_code: null, timing: { connect_ms: 1, tls_ms: 2, first_byte_ms: 3 }, local_port: calls.length };
  };
  const r = await runLadder({
    url: "https://signer.invalid/v", bodyBytes: BODY, key: KEY, retry, pacer, transport,
    clock: () => now, sleep: async (ms) => void (now += ms),
    onAttempt: (a) => {
      logged.push(a);
      o.onLogged?.();
    },
    ...o,
    ...(o.cancelledAt ? { cancelled: () => o.cancelledAt(now - start, calls.length) } : {}),
  });
  return { r, calls, takes, logged, at: calls.map((c) => c.at), limits: calls.map((c) => c.timeoutMs), end: now - start };
}

test("the pinned ladder: attempts at 0, 1.6, 4.85 and 10.35 s, the end at 15.35 s", async () => {
  const { r, at, limits, logged, end } = await ladder([timeout]);
  assert.deepEqual(at, [0, 1600, 4850, 10_350]);
  assert.deepEqual(limits, [1500, 3000, 5000, 5000]);
  assert.equal(end, 15_350);
  assert.equal(r.sent, true);
  assert.equal(r.sent_ms, 1000);
  assert.equal(r.received_ms, 16_350);
  assert.equal(r.error, "TIMEOUT");
  assert.equal(r.status, 0);
  assert.equal(r.answered_on_attempt, null);
  assert.equal(r.cut, null);
  assert.deepEqual(logged, r.attempts);
  assert.deepEqual(r.attempts.map((a) => [a.n, a.outcome, a.status, a.sent_ms - 1000, a.received_ms - 1000]), [
    [1, "TIMEOUT", 0, 0, 1500], [2, "TIMEOUT", 0, 1600, 4600], [3, "TIMEOUT", 0, 4850, 9850], [4, "TIMEOUT", 0, 10_350, 15_350]]);
});

test("the fallback ladder: attempts at 0, 1.6 and 4.85 s, the end at 9.85 s", async () => {
  const { at, limits, end, r } = await ladder([timeout], { retry: FALLBACK });
  assert.deepEqual(at, [0, 1600, 4850]);
  assert.deepEqual(limits, [1500, 3000, 5000]);
  assert.equal(end, 9850);
  assert.equal(r.attempts.length, 3);
  assert.equal(r.cut, null);
});

test("an attempt's limit is cut to the time left, and an attempt with less than min_attempt_ms left is not sent", async () => {
  const short = await ladder([timeout], { retry: { ...RETRY, deadline_ms: 12_000 } });
  assert.deepEqual(short.limits, [1500, 3000, 5000, 1650]);
  assert.equal(short.end, 12_000);
  const edge = await ladder([timeout], { retry: { ...RETRY, deadline_ms: 10_850 } });
  assert.deepEqual(edge.limits, [1500, 3000, 5000, 500]);
  const under = await ladder([timeout], { retry: { ...RETRY, deadline_ms: 10_849 } });
  assert.deepEqual(under.at, [0, 1600, 4850]);
  assert.equal(under.r.cut, null);
  assert.equal(under.end, 9850, "no wait for an attempt that cannot be made");
});

test("every attempt sends the same bytes and key, its own number, and nothing else", async () => {
  const { calls, r } = await ladder([timeout]);
  calls.forEach((c, i) => {
    assert.equal(c.method, "POST");
    assert.deepEqual(c.body, BODY);
    assert.deepEqual(c.headers, { "content-type": "application/json", "x-idempotency-key": KEY, "x-attempt-number": String(i + 1) });
  });
  assert.equal(new Set(r.attempts.map((a) => a.body_sha256)).size, 1);
  assert.ok(r.attempts.every((a) => a.idempotency_key === KEY));
  // The bytes are copied: a caller that changes its buffer changes no attempt.
  const mine = Buffer.from(BODY);
  const { calls: again } = await ladder([reset, reply(200, ALLOW)], { bodyBytes: mine, onLogged: () => mine.fill(0x20) });
  assert.deepEqual(again.map((c) => c.body), [BODY, BODY]);
  assert.notDeepEqual(mine, BODY);
});

test("each retry status, a timeout and a reset are retried, and a later verdict answers the request", async () => {
  for (const s of [...RETRY.retry_statuses.map((x) => reply(x)), timeout, reset]) {
    const { r, logged } = await ladder([s, reply(200, ALLOW, { "x-idempotency-replay": "true", "x-service-version": "v", date: "d" })]);
    assert.equal(r.answered_on_attempt, 2);
    assert.equal(r.status, 200);
    assert.equal(r.error, null);
    assert.equal(r.text, ALLOW);
    assert.equal(r.json.decision, "allow");
    assert.equal(r.sent_ms, 1000, "sent_ms is the first attempt's");
    assert.deepEqual(logged.map((a) => a.outcome), [s.status ? "UNSIGNED" : s === timeout ? "TIMEOUT" : "UNREACHABLE", "VERDICT"]);
    assert.deepEqual([logged[1].replay_header, logged[1].version_header, logged[1].date, logged[1].reply_text], ["true", "v", "d", ALLOW]);
    if (s === reset) assert.equal(logged[0].error_code, "ECONNRESET");
  }
});

test("no retry after a signed verdict, a signed reply without a decision, 409, 400, 404 or 307", async () => {
  const cases = [
    [reply(200, ALLOW), "VERDICT"], [reply(403, DENY), "VERDICT"], [reply(423, DENY), "VERDICT"],
    [reply(400, signedReply({ error: "x" })), "SIGNED_NO_DECISION"], [reply(429, signedReply({ error: "x" })), "SIGNED_NO_DECISION"], [reply(503, signedReply({ error: "x" })), "SIGNED_NO_DECISION"],
    [reply(409), "UNSIGNED"], [reply(400), "UNSIGNED"], [reply(404), "UNSIGNED"], [reply(307, ""), "UNSIGNED"], [reply(200, "<html>"), "UNSIGNED"],
  ];
  for (const [s, outcome] of cases) {
    const { r } = await ladder([s]);
    assert.deepEqual(r.attempts.map((a) => a.outcome), [outcome], `${s.status} ${s.text}`);
    assert.equal(r.answered_on_attempt, outcome === "VERDICT" ? 1 : null);
    assert.equal(r.status, s.status);
    assert.equal(r.cut, null);
  }
});

test("Retry-After: the longer of it and the backoff, 1 s for a 429 without it, the end when it does not fit", async () => {
  const at2 = async (s) => (await ladder([s, reply(200, ALLOW)])).at[1];
  assert.equal(await at2(reply(429, "{}", { "retry-after": "3" })), 3020);
  assert.equal(await at2(reply(503, "{}", { "retry-after": "2" })), 2020);
  assert.equal(await at2(reply(429, "{}", { "retry-after": "0.05" })), 120);
  assert.equal(await at2(reply(429)), 1020);
  assert.equal(await at2(reply(429, "{}", { "retry-after": "Fri, 25 Dec 2026 00:00:00 GMT" })), 1020);
  assert.equal(await at2(reply(503)), 120);
  const { r, end } = await ladder([reply(429, "{}", { "retry-after": "60" })]);
  assert.equal(r.attempts.length, 1);
  assert.equal(end, 20, "the ladder ends at once");
  assert.equal(r.cut, null);
  assert.equal(r.status, 429);
});

test("the first slot is waited for before the deadline starts; no slot means not sent", async () => {
  const waited = await ladder([timeout], { slots: (n, _o, clock) => (n === 1 && clock.add(60_000), true) });
  assert.equal(waited.takes[0].maxWaitMs, 90_000);
  assert.deepEqual(waited.at, [60_000, 61_600, 64_850, 70_350]);
  assert.equal(waited.r.sent_ms, 61_000);
  assert.equal(waited.r.attempts[0].pacer_wait_ms, 60_000);
  assert.equal(waited.r.pacer_wait_ms, 60_000);
  assert.equal(waited.r.pacer_window, 0);
  const none = await ladder([timeout], { slots: () => false });
  assert.deepEqual(none.r, { sent: false, not_sent: "no_slot", pacer_wait_ms: 0 });
  assert.equal(none.calls.length, 0);
  assert.equal((await ladder([timeout], { slots: (_n, _o, _c, p) => !(p.budgetHit = true) })).r.not_sent, "request_budget");
  assert.equal((await ladder([timeout], { slots: (_n, _o, _c, p) => !(p.stopped = true) })).r.not_sent, "stopped");
  assert.equal((await ladder([timeout], { cancelledAt: () => "signer silent" })).r.not_sent, "signer silent");
});

test("a later slot wait counts against the deadline and ends the ladder when it uses it up", async () => {
  const { r, takes, at } = await ladder([timeout], { slots: (n, o, clock) => (n < 3 ? true : (clock.add(o.maxWaitMs), false)) });
  assert.deepEqual(at, [0, 1600]);
  assert.equal(takes[2].at, 4850);
  assert.equal(takes[2].maxWaitMs, 15_500 - 4850 - 500);
  assert.equal(r.cut, "no_slot");
  assert.equal(r.error, "TIMEOUT");
  const late = await ladder([timeout], { slots: (n, o, clock) => (n === 2 && clock.add(o.maxWaitMs + 1), true) });
  assert.equal(late.calls.length, 1, "a slot granted too late is not used");
  assert.equal(late.r.cut, "no_slot");
});

test("our own side ends the ladder: budget spent between attempts, relay stopped or signer silent in a backoff", async () => {
  const budget = await ladder([timeout], { slots: (n, _o, _c, p) => n === 1 || !(p.budgetHit = true) });
  assert.equal(budget.r.sent, true);
  assert.equal(budget.r.cut, "request_budget");
  assert.equal(budget.r.attempts.length, 1);
  const stopped = await ladder([timeout], { cancelledAt: (t) => (t >= 9_900 ? "stopped" : null) });
  assert.equal(stopped.r.cut, "stopped");
  assert.equal(stopped.r.attempts.length, 3);
  assert.equal(stopped.end, 9_900, "a ladder between attempts ends at once");
  // A ladder that had no attempt left was not cut.
  const over = await ladder([timeout], { cancelledAt: (t) => (t >= 15_000 ? "stopped" : null) });
  assert.equal(over.r.attempts.length, 4);
  assert.equal(over.r.cut, null);
  // Nor was one whose answer arrived.
  const done = await ladder([reply(200, ALLOW)], { cancelledAt: (_t, calls) => (calls ? "stopped" : null) });
  assert.equal(done.r.answered_on_attempt, 1);
  assert.equal(done.r.cut, null);
});

test("an error of our own code ends the ladder, is logged and is not a signer failure", async () => {
  const { r, logged } = await ladder([timeout, new RangeError("ours")]);
  assert.equal(r.internal_error.message, "ours");
  assert.equal(r.error, null);
  assert.deepEqual(logged.map((a) => a.outcome), ["TIMEOUT", "INTERNAL_ERROR"]);
  assert.equal(r.answered_on_attempt, null);
});

test("parameters the ladder cannot follow, a malformed key and a text body are refused", async () => {
  assert.equal(checkRetry(RETRY), RETRY);
  for (const [k, v] of [["attempt_timeouts_ms", []], ["attempt_timeouts_ms", [0]], ["backoff_ms", [100, 250]], ["backoff_ms", [1, 2, 3, 4]], ["deadline_ms", null], ["min_attempt_ms", 0], ["retry_statuses", null], ["new_connection", false]]) {
    await assert.rejects(ladder([timeout], { retry: { ...RETRY, [k]: v } }), /retry parameters/, k);
  }
  assert.throws(() => checkRetry(null), /missing/);
  await assert.rejects(ladder([timeout], { key: KEY.toUpperCase() }), /key/);
  await assert.rejects(ladder([timeout], { bodyBytes: "text" }), /Buffer/);
});

test("with the real transport, clock and pacer: a dead first connection, a 503, then the verdict, on three connections", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ port: req.socket.remotePort, body: Buffer.concat(chunks), key: req.headers["x-idempotency-key"], n: req.headers["x-attempt-number"] });
      if (seen.length === 1) return; // silent, the connection stays open
      res.writeHead(seen.length === 2 ? 503 : 200);
      res.end(seen.length === 2 ? "{}" : ALLOW);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  const pacer = new SignerPacer();
  const retry = { ...RETRY, attempt_timeouts_ms: [300, 3000, 5000, 5000], backoff_ms: [20, 20, 20] };
  const r = await runLadder({ url: `http://127.0.0.1:${server.address().port}/v`, bodyBytes: BODY, key: KEY, retry, pacer });
  assert.equal(r.answered_on_attempt, 3);
  assert.deepEqual(r.attempts.map((a) => a.outcome), ["TIMEOUT", "UNSIGNED", "VERDICT"]);
  assert.deepEqual(seen.map((s) => [s.key, s.n]), [[KEY, "1"], [KEY, "2"], [KEY, "3"]]);
  assert.ok(seen.every((s) => s.body.equals(BODY)));
  assert.equal(new Set(seen.map((s) => s.port)).size, 3);
  assert.deepEqual(r.attempts.map((a) => a.local_port), seen.map((s) => s.port));
  assert.equal(pacer.taken, 3);
  assert.deepEqual(pacer.byWhat, { verdict: 3 });
});
