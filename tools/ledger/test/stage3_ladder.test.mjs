// The stage 3 retry ladder (amendment 4.2) on a fake clock, and once against
// a loopback server with the real transport.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { runLadder, checkRetry, unsignedBody } from "../signer_ladder.mjs";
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
// `wrap(now, add)`: a transport of the test's own, on the same clock.
async function ladder(script, { retry = RETRY, slots = null, start = 1000, wrap = null, ...o } = {}) {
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
    if (s.error === "TimeoutError" || s.takes > req.timeoutMs) {
      now += req.timeoutMs;
      return { ...none, status: 0, error: "TimeoutError", error_code: null };
    }
    now += s.takes;
    if (s.error) return { ...none, status: 0, error: s.error, error_code: s.code };
    return { status: s.status, headers: s.headers, bytes: Buffer.from(s.text), error: null, error_code: null, timing: { connect_ms: 1, tls_ms: 2, first_byte_ms: 3 }, local_port: calls.length };
  };
  const r = await runLadder({
    url: "https://signer.invalid/v", bodyBytes: BODY, key: KEY, retry, pacer, transport: wrap ? wrap(() => now - start, (ms) => (now += ms)) : transport,
    clock: () => now, sleep: async (ms) => void (now += ms),
    onAttempt: (a) => {
      logged.push(a);
      o.onLogged?.();
    },
    ...o,
    ...(o.windowUntil ? { windowLeft: () => o.windowUntil - (now - start) } : {}),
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

// ---- an unsigned 425: the first request under the key is still open ---------------------------

const ASK = { ...RETRY, on_425: "ask_again", ask_again: { min_wait_ms: 500, max_wait_ms: 2000, max_asks: 12 } };
// RelicTek's service with a first request that never reaches its caller and is
// committed at `commit` ms: a later one waits up to 2.5 s for the stored reply (as
// deployed), then gets the 425 with Retry-After: 1. rtt: the network's share.
const slowFirst = (commit, { wait = 2500, after = "1", rtt = 0 } = {}) => async (o) => {
  let first = true;
  const calls = [];
  const x = await ladder([timeout], { ...o, wrap: (now, add) => async (req) => {
    calls.push({ at: now(), limit: req.timeoutMs, n: req.headers["x-attempt-number"], key: req.headers["x-idempotency-key"] });
    const none = { headers: {}, bytes: null, timing: {}, local_port: 1, error_code: null };
    const got = Math.max(now(), commit) - now(), takes = rtt + (got <= wait ? got + 20 : wait);
    if (first || takes > req.timeoutMs) {
      first = false;
      add(req.timeoutMs);
      return { ...none, status: 0, error: "TimeoutError" };
    }
    add(takes);
    if (got <= wait) return { ...none, status: 200, error: null, headers: { "x-idempotency-replay": "true" }, bytes: Buffer.from(ALLOW) };
    return { ...none, status: 425, error: null, headers: after === null ? {} : { "retry-after": after }, bytes: Buffer.from('{"error":"IDEMPOTENCY_IN_FLIGHT"}') };
  } });
  return { ...x, calls };
};

test("425 as an attempt (the mode not in use): a first request committed at 12 s is missing, its ladder over at 11.1 s after four requests", async () => {
  for (const retry of [RETRY, { ...RETRY, on_425: "attempt", ask_again: ASK.ask_again }]) {
    const { r, calls, end, takes } = await slowFirst(12_000)({ retry });
    assert.deepEqual(calls.map((c) => [c.at, c.limit, c.n]), [[0, 1500, "1"], [1600, 3000, "2"], [5100, 5000, "3"], [8600, 5000, "4"]]);
    assert.deepEqual([r.answered_on_attempt, r.cut, r.attempts.at(-1).status, end, takes.length], [null, null, 425, 11_100, 4]);
  }
});

test("425, ask again: it uses up no attempt, so the same request is answered at 12 s, each ask its own line, number and pacer slot, under one key", async () => {
  const { r, calls, end, takes, logged } = await slowFirst(12_000)({ retry: ASK });
  assert.deepEqual(calls.map((c) => c.at), [0, 1600, 5100, 8600, 12_100]);
  // The limit of attempt 2 stays in force: no attempt was used up since.
  assert.deepEqual(calls.map((c) => c.limit), [1500, 3000, 3000, 3000, 3000]);
  // A 425 uses up no attempt, so the number sent stays 2 (host review 2, B3).
  assert.deepEqual(calls.map((c) => c.n), ["1", "2", "2", "2", "2"]);
  assert.equal(new Set(calls.map((c) => c.key)).size, 1);
  assert.deepEqual([r.answered_on_attempt, r.cut, takes.length, logged.length, end], [5, null, 5, 5, 12_120]);
  assert.deepEqual(logged.map((a) => a.n), [1, 2, 3, 4, 5]);
});

test("425, ask again: a network that adds 600 ms makes attempt 2 time out before the 425 comes; attempt 3 has room for it, and the last ask gets what is left of the deadline", async () => {
  const lost = await slowFirst(1e9, { rtt: 600 })({ retry: ASK });
  assert.deepEqual(lost.calls.map((c) => [c.at, c.limit]), [[0, 1500], [1600, 3000], [4850, 5000], [8950, 5000], [13_050, 2450]]);
  assert.deepEqual([lost.r.attempts.map((a) => a.status), lost.end, lost.r.cut], [[0, 0, 425, 425, 0], 15_500, null]);
  assert.equal((await slowFirst(13_000, { rtt: 600 })({ retry: ASK })).r.answered_on_attempt, 5);
});

test("425, ask again: X-Attempt-Number is the attempt's number and stays within 1 to 4, whatever the replies; the log line counts the requests", async () => {
  for (let i = 0; i < 300; i++) {
    const pick = () => [timeout, reset, reply(503), ...Array(5).fill(reply(425, "{}", { "retry-after": "0.5" }))][Math.floor(Math.random() * 8)];
    const { calls, logged } = await ladder(Array.from({ length: 12 }, pick), { retry: ASK });
    const want = logged.map((_, k) => 1 + logged.slice(0, k).filter((a) => a.status !== 425).length);
    assert.deepEqual(calls.map((c) => Number(c.headers["x-attempt-number"])), want);
    assert.ok(want.every((n) => n >= 1 && n <= 4), String(want));
    assert.deepEqual(logged.map((a) => a.n), logged.map((_, k) => k + 1));
  }
});

test("425, ask again: the deadline, the cap on asks and the bounds of the wait", async () => {
  // Never committed: asks go on until less than min_attempt_ms would be left.
  const deployed = await slowFirst(1e9)({ retry: ASK });
  assert.deepEqual([deployed.calls.length, deployed.calls.at(-1).at, deployed.end], [5, 12_100, 14_600]);
  const all = await slowFirst(1e9, { wait: 750 })({ retry: ASK });
  assert.ok(all.end <= 15_500 && all.calls.at(-1).at <= 15_000 && all.r.answered_on_attempt === null, JSON.stringify(all.calls));
  assert.equal(all.calls.length, 9);
  // At most max_asks requests, however short the waits: Retry-After 0 or none is 500 ms, 60 is 2 s.
  const quick = await slowFirst(1e9, { wait: 10, after: null })({ retry: ASK });
  assert.equal(quick.calls.length, 12);
  assert.equal(quick.calls[3].at - quick.calls[2].at, 510);
  // A 425 at once with Retry-After: 1 from the first request on: twelve, over at 11.24 s.
  const atOnce = await ladder([reply(425, "{}", { "retry-after": "1" })], { retry: ASK });
  assert.deepEqual([atOnce.calls.length, atOnce.takes.length, atOnce.logged.length, atOnce.end, atOnce.r.cut], [12, 12, 12, 11_240, null]);
  const long = await slowFirst(1e9, { wait: 10, after: "60" })({ retry: ASK });
  assert.equal(long.calls[3].at - long.calls[2].at, 2010);
  // Other failures still use up attempts: four, with the asks between them.
  const mixed = await ladder([timeout, reply(425), reply(503), reply(425), reset, reply(503)], { retry: ASK });
  assert.deepEqual(mixed.logged.map((a) => a.status || a.outcome), ["TIMEOUT", 425, 503, 425, "UNREACHABLE", 503]);
  assert.deepEqual(mixed.limits.slice(0, 5), [1500, 3000, 3000, 5000, 5000]);
  // The pacer has a say in every ask.
  const none = await ladder([timeout, reply(425)], { retry: ASK, slots: (n) => n < 4 });
  assert.deepEqual([none.r.cut, none.logged.length], ["no_slot", 3]);
});

test("425, ask again, whatever the replies and the pacer do: no attempt can run past the one deadline, at most twelve requests, at most four that are no 425", async () => {
  for (let i = 0; i < 500; i++) {
    const pick = () => [timeout, reset, reply(503, "{}", {}, Math.random() * 1400), ...Array(5).fill(0).map(() => reply(425, "{}", { "retry-after": String(Math.random() * 3) }, Math.random() * 1400))][Math.floor(Math.random() * 8)];
    const x = await ladder(Array.from({ length: 12 }, pick), { retry: ASK, slots: (n, opts, clock) => {
      const w = n === 1 || Math.random() < 0.7 ? 0 : Math.random() * 3000;
      clock.add(Math.min(w, opts.maxWaitMs));
      return w <= opts.maxWaitMs;
    } });
    const why = JSON.stringify([x.at, x.limits, x.logged.map((a) => a.status)]);
    x.at.forEach((t, k) => assert.ok(t - x.at[0] + x.limits[k] <= 15_500 + 1e-6 && x.limits[k] >= 500 - 1e-6, why));
    assert.ok(x.end - x.at[0] <= 15_500 + 1e-6 && x.calls.length <= 12 && x.logged.filter((a) => a.status !== 425).length <= 4, why);
    x.at.slice(1).forEach((t, k) => x.logged[k].status === 425 && assert.ok(t - (x.logged[k].received_ms - 1000) >= 500 - 1e-6, why));
  }
});

test("425, ask again beside a silent owner (S1, S5): an ask whose whole limit would run past the window is not sent, the ladder is cut with step_window", async () => {
  for (const [windowUntil, sent] of [[8_099, [0, 1600]], [8_100, [0, 1600, 5100]], [12_000, [0, 1600, 5100, 8600]]]) {
    const { calls, r, takes, end } = await slowFirst(1e9)({ retry: ASK, windowUntil });
    assert.deepEqual(calls.map((c) => c.at), sent);
    // The refused ask takes no pacer slot, and nothing was still open at the window's end.
    assert.deepEqual([r.cut, takes.length, end <= windowUntil], ["step_window", sent.length, true]);
  }
  assert.equal((await slowFirst(1e9)({ retry: ASK, windowUntil: 15_100 })).r.cut, null);
});

test("a wait that ends too late for the attempt it was made for names a cut of ours; one that leaves no room from the start names none", async () => {
  // Attempt 4 would have had 500 ms; the host wakes 30 ms late.
  let now = 0;
  const run = (deadline_ms, late) => {
    now = 0;
    return runLadder({
      url: "x", bodyBytes: BODY, key: KEY, retry: { ...RETRY, deadline_ms }, clock: () => now, sleep: async (t) => (now += t + (now >= 10_300 ? late : 0)),
      transport: async (q) => ((now += q.timeoutMs), { status: 0, headers: {}, bytes: null, error: "TimeoutError" }),
    });
  };
  const x = await run(10_850, 0), y = await run(10_850, 30), z = await run(10_849, 0);
  assert.deepEqual([x, y, z].map((r) => [r.attempts.length, r.cut]), [[4, null], [3, "woke_late"], [3, null]]);
});

test("the pins: a 425 is asked again, and checkRetry refuses a mode or a block it does not know", () => {
  const P = JSON.parse(fs.readFileSync(new URL("../pins_stage3.json", import.meta.url), "utf8")).retry;
  assert.deepEqual([P.on_425, P.ask_again], ["ask_again", ASK.ask_again]);
  assert.equal(checkRetry(P), P);
  for (const [o, re] of [[{ on_425: "never" }, /on_425/], [{ on_425: "ask_again", ask_again: undefined }, /ask_again/], [{ on_425: "ask_again", ask_again: { min_wait_ms: 5, max_wait_ms: 1, max_asks: 12 } }, /ask_again/], [{ on_425: "ask_again", ask_again: { ...ASK.ask_again, max_asks: 0 } }, /ask_again/]]) assert.throws(() => checkRetry({ ...P, ...o }), re);
});

test("an unsigned reply's error and service_version are in its attempt line; a signed reply, no reply and a body without them give null", async () => {
  const body = { error: "IDEMPOTENCY_IN_FLIGHT", service_version: "2.4.0-x", idempotency_key: KEY };
  const { logged } = await ladder([timeout, reply(425, JSON.stringify(body)), reply(503, "<h1>x</h1>"), reply(200, ALLOW)]);
  assert.deepEqual(logged.map((a) => [a.body_error, a.body_service_version]), [[null, null], ["IDEMPOTENCY_IN_FLIGHT", "2.4.0-x"], [null, null], [null, null]]);
  assert.deepEqual(unsignedBody({ error: { code: 1 }, service_version: 2 }), { body_error: null, body_service_version: null });
});
