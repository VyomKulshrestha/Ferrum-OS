// The stand-in's imitation of service 2.4.0 (stage 3): every branch of the
// idempotency layer, its fault options and the health path. Loopback only,
// with keys made for this process.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHAIN_FORMAT, STANDIN_GENESIS, verifySignerChain } from "../chain.mjs";
import { looksSigned, pinsFromDid, verifyEnvelope } from "../envelope.mjs";
import { deriveKey, intentSha256 } from "../idempotency.mjs";
import { runLadder } from "../signer_ladder.mjs";
import { signerRequest } from "../signer_transport.mjs";
import { IDEMPOTENCY_DEFAULTS, SERVICE_VERSION, StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { addressFromAccountId } from "../xrpl.mjs";

const VERSION = "2.4.0-stage3-idempotent";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "standin3-test-"));
const dest = addressFromAccountId(crypto.randomBytes(20));
const rnd = (n) => crypto.randomBytes(n).toString("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keys, pins;

before(() => {
  const didOut = path.join(tmp, "did.json");
  keygen({ keysFile: path.join(tmp, "keys.json"), didOut });
  keys = loadKeys(path.join(tmp, "keys.json"));
  pins = { ...pinsFromDid(JSON.parse(fs.readFileSync(didOut, "utf8"))), format: CHAIN_FORMAT, genesis: STANDIN_GENESIS };
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// The bodies of RelicTek's answers of 26 December 2026 (11 and 17).
const BAD_KEY = { error: "INVALID_IDEMPOTENCY_KEY", service_version: VERSION, message: "X-Idempotency-Key header is required on verdict requests and must be a lowercase canonical UUIDv4." };
const IN_FLIGHT = (k) => ({ error: "IDEMPOTENCY_IN_FLIGHT", service_version: VERSION, idempotency_key: k });

let line = 0;
const requestBody = (extra = {}) => ({ mode: "testnet", payment_hash: `1${rnd(32).slice(1)}`, nonce: rnd(16), subject: "ferrum-s3-test-agent", destination: dest, amount_drops: "1000", ...extra });
const keyFor = (b) => deriveKey({ runId: "test-0a1b2c", boot: 1, source: "relay", line: ++line, subject: b.subject, paymentHash: b.payment_hash, nonce: b.nonce, amountDrops: b.amount_drops, destination: b.destination });

// A signer with the given options, closed after the test. rpc.fail makes the
// ledger read fail (the stand-in's unsigned 503).
async function up(t, idempotency = {}, more = {}) {
  const rpc = { fail: false, validatedIndex: async () => {
    if (rpc.fail) throw new Error("down");
    await sleep(5);
    return { index: 1000 };
  } };
  const signer = new StandinSigner({ keys, chainFile: path.join(tmp, `chain-${rnd(4)}.jsonl`), rpc, rateLimit: 100_000, serviceVersion: VERSION, buildId: "build-1", idempotency, ...more });
  // Service 2.4.0 answers under /api/v2; the stand-in of stages 1 and 2 under /api/v1.
  const api = idempotency ? "/api/v2" : "/api/v1";
  const base = `http://127.0.0.1:${await signer.listen(0)}`;
  t.after(() => {
    signer.server.closeAllConnections();
    return signer.close();
  });
  const post = async (body, key, { attempt = 1, timeoutMs = 5_000, headers = {} } = {}) => {
    const r = await signerRequest({ url: `${base}${api}/sir/verdict`, method: "POST", body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), timeoutMs, headers: { "content-type": "application/json", "x-attempt-number": String(attempt), ...(key ? { "x-idempotency-key": key } : {}), ...headers } });
    let json = null;
    try {
      json = JSON.parse(r.bytes.toString("utf8"));
    } catch {}
    return { ...r, json, replay: r.headers["x-idempotency-replay"] ?? null };
  };
  const events = (nonce) => signer.events.filter((e) => e.trace_id === `VRD-${nonce.slice(0, 16)}`).length;
  const health = async (p = "/api/v2/sir/health") => {
    const r = await signerRequest({ url: `${base}${p}`, timeoutMs: 5_000 });
    return { status: r.status, body: JSON.parse(r.bytes.toString("utf8")) };
  };
  return { signer, rpc, post, events, health, url: `${base}${api}/sir/verdict` };
}

test("first arrival, replay, conflict and malformed key", async (t) => {
  const s = await up(t);
  const b = requestBody();
  const k = keyFor(b);
  const first = await s.post(b, k);
  assert.equal(first.status, 200);
  assert.equal(first.replay, "false");
  assert.equal(first.headers["x-service-version"], VERSION);
  assert.deepEqual(verifyEnvelope(first.json, pins), []);
  assert.equal(first.json.service_version, VERSION);
  assert.equal(first.json.build_id, "build-1");
  // The same request again, its members in another order: the stored bytes.
  const again = await s.post(Object.fromEntries(Object.entries(b).reverse()), k, { attempt: 2 });
  assert.equal(again.status, 200);
  assert.equal(again.replay, "true");
  assert.equal(again.headers["x-service-version"], VERSION);
  assert.ok(again.bytes.equals(first.bytes));
  assert.equal(s.events(b.nonce), 1);

  const other = { ...b, amount_drops: "2000" };
  const conflict = await s.post(other, k);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.replay, null);
  assert.deepEqual(conflict.json, { error: "IDEMPOTENCY_PAYLOAD_CONFLICT", service_version: VERSION, idempotency_key: k, expected_intent_sha256: intentSha256(b), received_intent_sha256: intentSha256(other) });
  const bad = await s.post(requestBody(), k.toUpperCase());
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, BAD_KEY);
  assert.equal(looksSigned(bad.json) || looksSigned(conflict.json), false);
  assert.equal(s.signer.events.length, 2, "the genesis and one verdict");
  assert.deepEqual(verifySignerChain(s.signer.exportChain(), pins), []);
});

test("signed 403 and 423 are stored too; the same nonce under a new key gets a new verdict and event", async (t) => {
  const s = await up(t);
  const deny = requestBody({ force_rule: "deny" });
  const kd = keyFor(deny);
  const d1 = await s.post(deny, kd), d2 = await s.post(deny, kd);
  assert.deepEqual([d1.status, d2.status, d2.replay, d2.bytes.equals(d1.bytes)], [403, 403, "true", true]);
  const b = requestBody();
  const replies = [];
  for (let i = 0; i < 3; i++) replies.push(await s.post(b, keyFor(b)));
  assert.deepEqual(replies.map((r) => [r.status, r.replay]), [[200, "false"], [200, "false"], [200, "false"]]);
  assert.equal(new Set(replies.map((r) => r.json.a2a_pass_seq)).size, 3);
  assert.equal(s.events(b.nonce), 3);
  // Revoke and restore need no key, as before.
  assert.equal((await s.post({ action: "revoke", subject: b.subject }, null, { headers: { "x-harness-key": keys.harnessKey } })).status, 200);
  const r = requestBody();
  const kr = keyFor(r);
  const r1 = await s.post(r, kr), r2 = await s.post(r, kr);
  assert.deepEqual([r1.status, r2.status, r2.replay, r2.bytes.equals(r1.bytes)], [423, 423, "true", true]);
  assert.equal((await s.post({ action: "restore", subject: b.subject }, null)).status, 401);
});

test("ten simultaneous requests under one key: one event, ten equal bodies", async (t) => {
  const s = await up(t);
  const b = requestBody();
  const k = keyFor(b);
  const rs = await Promise.all(Array.from({ length: 10 }, () => s.post(b, k)));
  assert.ok(rs.every((r) => r.status === 200 && r.bytes.equals(rs[0].bytes)));
  assert.equal(rs.filter((r) => r.replay === "false").length, 1);
  assert.equal(rs.filter((r) => r.replay === "true").length, 9);
  assert.equal(s.events(b.nonce), 1);
});

test("in_flight: a conflicting body is refused while the first is open; 425; evaluate_twice makes two events", async (t) => {
  const late = { process_late: (_b, { attempt }) => (attempt === 1 ? 300 : 0) };
  const w = await up(t, late);
  const b = requestBody();
  const k = keyFor(b);
  const open = w.post(b, k);
  await sleep(80);
  assert.equal((await w.post({ ...b, amount_drops: "2000" }, k, { attempt: 2 })).status, 409);
  assert.equal(w.events(b.nonce), 0);
  assert.equal((await open).status, 200);

  const s425 = await up(t, { ...late, in_flight: "425" });
  const p = s425.post(b, k);
  await sleep(80);
  const busy = await s425.post(b, k, { attempt: 2 });
  assert.equal(busy.status, 425);
  assert.deepEqual([busy.json, busy.headers["retry-after"], busy.replay], [IN_FLIGHT(k), "1", null]);
  const done = await p;
  const replay = await s425.post(b, k, { attempt: 3 });
  assert.deepEqual([replay.replay, replay.bytes.equals(done.bytes), s425.events(b.nonce)], ["true", true, 1]);

  const twice = await up(t, { ...late, in_flight: "evaluate_twice" });
  const q = twice.post(b, k);
  await sleep(80);
  const second = await twice.post(b, k, { attempt: 2 });
  const firstReply = await q;
  assert.deepEqual([firstReply.status, second.status], [200, 200]);
  assert.ok(!firstReply.bytes.equals(second.bytes));
  assert.equal(twice.events(b.nonce), 2);
});

test("by default a retry waits a little for the open request and gets its bytes, or an unsigned 425 with Retry-After; never a second evaluation", async (t) => {
  for (const [wait, status] of [[2_000, 200], [100, 425]]) {
    const s = await up(t, { process_late: (_b, { attempt }) => (attempt === 1 ? 400 : 0), in_flight_wait_ms: wait });
    const b = requestBody();
    const k = keyFor(b);
    const first = s.post(b, k);
    await sleep(60);
    const t0 = performance.now(), retry = await s.post(b, k, { attempt: 2 }), took = performance.now() - t0;
    const stored = await first;
    assert.deepEqual([stored.status, retry.status], [200, status]);
    if (status === 200) assert.ok(retry.replay === "true" && retry.bytes.equals(stored.bytes));
    else {
      assert.deepEqual([retry.json, retry.headers["retry-after"]], [IN_FLIGHT(k), "1"]);
      assert.ok(took >= 90 && took < 330, `${took} ms`);
      const after = await s.post(b, k, { attempt: 3 });
      assert.deepEqual([after.replay, after.bytes.equals(stored.bytes)], ["true", true]);
    }
    assert.equal(s.events(b.nonce), 1);
  }
  const D = IDEMPOTENCY_DEFAULTS;
  assert.deepEqual([D.in_flight, D.in_flight_wait_ms, D.in_flight_poll_ms], ["wait_then_425", 2500, 100]);
});

test("as deployed: the 425 comes after 2.5 s, and a reply stored in between is found at the next poll", async (t) => {
  for (const [late, status, from, to] of [[4_000, 425, 2_490, 3_000], [1_000, 200, 900, 1_400]]) {
    const s = await up(t, { process_late: (_b, { attempt }) => (attempt === 1 ? late : 0) });
    const b = requestBody(), k = keyFor(b);
    const first = s.post(b, k);
    await sleep(60);
    const t0 = performance.now(), r = await s.post(b, k, { attempt: 2 }), took = performance.now() - t0;
    assert.equal(r.status, status);
    assert.ok(took >= from && took < to, `${took} ms`);
    assert.equal((await first).status, 200);
    assert.equal(s.events(b.nonce), 1);
  }
  // A longer poll finds the same reply later: the wait is a poll and no signal.
  const s = await up(t, { process_late: (_b, { attempt }) => (attempt === 1 ? 300 : 0), in_flight_poll_ms: 900 });
  const b = requestBody(), k = keyFor(b), first = s.post(b, k);
  await sleep(60);
  const t0 = performance.now();
  assert.equal((await s.post(b, k, { attempt: 2 })).status, 200);
  assert.ok(performance.now() - t0 >= 890);
  await first;
});

test("one transaction: the reply is in the store when the event is in the chain; a crash before the commit leaves neither, and the retry is evaluated once", async (t) => {
  const s = await up(t, { crash_before_commit: (_b, { attempt }) => attempt === 1 });
  const b = requestBody();
  const k = keyFor(b);
  const seen = [];
  const append = s.signer.append.bind(s.signer);
  s.signer.append = (f) => {
    const e = append(f);
    setImmediate(() => seen.push(s.signer.store.get(k)?.status ?? null));
    return e;
  };
  const cut = await s.post(b, k);
  assert.deepEqual([cut.error_code, s.events(b.nonce), s.signer.store.has(k)], ["ECONNRESET", 0, false]);
  const again = await s.post(b, k, { attempt: 2 });
  await sleep(5);
  assert.deepEqual([again.status, again.replay, s.events(b.nonce), seen], [200, "false", 1, [200]]);
});

test("ttl_ms: after it a key is evaluated again; a stored reply is kept until then", async (t) => {
  let shift = 0;
  const s = await up(t, {}, { now: () => Date.now() + shift });
  const b = requestBody();
  const k = keyFor(b);
  await s.post(b, k);
  shift = 290_000;
  assert.equal((await s.post(b, k)).replay, "true");
  shift = 301_000;
  assert.equal((await s.post(b, k)).replay, "false");
  assert.equal(s.events(b.nonce), 2);
});

test("a 429, a 503 and a signed 400 are not stored: the claim is released and the next attempt is evaluated", async (t) => {
  const s = await up(t, {}, { refuse: (_b, ctx) => (ctx?.attempt === 1 && ctx.key.endsWith(refused) ? "429" : false) });
  let refused = "none";
  const b = requestBody();
  const k = keyFor(b);
  refused = k.slice(-12);
  const r1 = await s.post(b, k);
  assert.deepEqual([r1.status, looksSigned(r1.json)], [429, false]);
  assert.deepEqual([(await s.post(b, k, { attempt: 2 })).status, s.events(b.nonce)], [200, 1]);

  const c = requestBody();
  const kc = keyFor(c);
  s.rpc.fail = true;
  assert.equal((await s.post(c, kc)).status, 503);
  s.rpc.fail = false;
  const ok = await s.post(c, kc);
  assert.deepEqual([ok.status, ok.replay], [200, "false"]);

  const m = requestBody({ amount_drops: "0" });
  const km = deriveKey({ runId: "test-0a1b2c", boot: 1, source: "relay", line: ++line, subject: m.subject, paymentHash: m.payment_hash, nonce: m.nonce, amountDrops: "0", destination: dest });
  const m1 = await s.post(m, km), m2 = await s.post(m, km);
  assert.deepEqual([m1.status, looksSigned(m1.json), m1.replay, m2.replay], [400, true, "false", "false"]);
});

test("a waiting request takes over when the first one's claim is released", async (t) => {
  const s = await up(t, { process_late: (_b, { attempt }) => (attempt === 1 ? 150 : 0) }, { refuse: (_b, ctx) => (ctx?.attempt === 1 ? "429" : false) });
  const b = requestBody();
  const k = keyFor(b);
  const first = s.post(b, k);
  await sleep(50);
  const rest = await Promise.all([2, 3].map((attempt) => s.post(b, k, { attempt })));
  assert.equal((await first).status, 429);
  assert.deepEqual(rest.map((r) => r.status), [200, 200]);
  assert.ok(rest[0].bytes.equals(rest[1].bytes));
  assert.equal(s.events(b.nonce), 1);
});

test("cache_errors: a stored 503 answers every retry", async (t) => {
  const s = await up(t, { cache_errors: true });
  const b = requestBody();
  const k = keyFor(b);
  s.rpc.fail = true;
  assert.equal((await s.post(b, k)).status, 503);
  s.rpc.fail = false;
  const r = await s.post(b, k);
  assert.deepEqual([r.status, r.replay, s.events(b.nonce)], [503, "true", 0]);
});

test("forget_store: after n keyed requests the store is empty once, and a repeat makes a second event", async (t) => {
  const s = await up(t, { forget_store: 2 });
  const b = requestBody();
  const k = keyFor(b);
  const replays = [];
  for (let i = 0; i < 4; i++) replays.push((await s.post(b, k)).replay);
  assert.deepEqual(replays, ["false", "true", "false", "true"]);
  assert.equal(s.events(b.nonce), 2);
});

test("event_without_reply: the event is written, the connection breaks, and the retry makes a second event", async (t) => {
  const s = await up(t, { event_without_reply: (_b, { attempt }) => attempt === 1 });
  const b = requestBody();
  const k = keyFor(b);
  const r = await s.post(b, k);
  assert.deepEqual([r.status, r.error_code, s.events(b.nonce)], [0, "ECONNRESET", 1]);
  assert.equal((await s.post(b, k, { attempt: 2 })).replay, "false");
  assert.equal(s.events(b.nonce), 2);
});

test("lose_reply: processed and stored, no reply; the ladder's second attempt gets the replay on a new connection", async (t) => {
  const s = await up(t, { lose_reply: (_b, { attempt }) => attempt === 1 });
  const b = requestBody();
  const retry = { attempt_timeouts_ms: [250, 3000], backoff_ms: [10], deadline_ms: 5_000, min_attempt_ms: 100, retry_statuses: [425, 429, 500, 502, 503, 504], new_connection: true };
  const r = await runLadder({ url: s.url, bodyBytes: Buffer.from(JSON.stringify(b)), key: keyFor(b), retry });
  assert.deepEqual(r.attempts.map((a) => [a.outcome, a.replay_header]), [["TIMEOUT", null], ["VERDICT", "true"]]);
  assert.equal(r.answered_on_attempt, 2);
  assert.notEqual(r.attempts[0].local_port, r.attempts[1].local_port);
  assert.equal(s.events(b.nonce), 1);
});

test("process_late and the refuse rule's late and hang: one late event, and an attempt that never arrived leaves none", async (t) => {
  const s = await up(t, { process_late: (_b, { attempt }) => (attempt === 1 ? 250 : 0) });
  const b = requestBody();
  const k = keyFor(b);
  assert.equal((await s.post(b, k, { timeoutMs: 80 })).error, "TimeoutError");
  assert.equal(s.events(b.nonce), 0);
  const second = await s.post(b, k, { attempt: 2 });
  assert.deepEqual([second.status, second.replay, s.events(b.nonce)], [200, "true", 1]);

  const r = await up(t, {}, { refuse: (_b, ctx) => (ctx?.attempt === 1 ? "hang" : ctx?.attempt === 2 ? { late: 150 } : false) });
  const c = requestBody();
  const kc = keyFor(c);
  assert.equal((await r.post(c, kc, { timeoutMs: 80 })).error, "TimeoutError");
  await sleep(50);
  assert.equal(r.events(c.nonce), 0);
  assert.equal((await r.post(c, kc, { attempt: 2, timeoutMs: 60 })).error, "TimeoutError");
  await sleep(250);
  assert.equal(r.events(c.nonce), 1);
  assert.equal((await r.post(c, kc, { attempt: 3 })).replay, "true");
});

test("alter_replay: one byte differs and every signature check still passes", async (t) => {
  const s = await up(t, { alter_replay: true });
  const b = requestBody();
  const k = keyFor(b);
  const x = await s.post(b, k), y = await s.post(b, k);
  assert.equal(x.bytes.length, y.bytes.length);
  assert.equal([...x.bytes].filter((v, i) => v !== y.bytes[i]).length, 1);
  assert.deepEqual(verifyEnvelope(y.json, pins), []);
});

test("dedupe_by_nonce: S1's three keys for one nonce get one verdict", async (t) => {
  const s = await up(t, { dedupe_by_nonce: true });
  const b = requestBody();
  const rs = [];
  for (let i = 0; i < 3; i++) rs.push(await s.post(b, keyFor(b)));
  assert.ok(rs.every((r) => r.bytes.equals(rs[0].bytes)));
  assert.equal(s.events(b.nonce), 1);
});

test("sign_errors: the 409 and the 400 for a key are signed and carry no decision", async (t) => {
  const s = await up(t, { sign_errors: true });
  const b = requestBody();
  const k = keyFor(b);
  await s.post(b, k);
  for (const [r, status, error] of [[await s.post({ ...b, amount_drops: "2000" }, k), 409, "IDEMPOTENCY_PAYLOAD_CONFLICT"], [await s.post(b, "x"), 400, "INVALID_IDEMPOTENCY_KEY"]]) {
    assert.equal(r.status, status);
    assert.deepEqual(verifyEnvelope(r.json, pins), []);
    assert.equal(r.json.error, error);
    assert.ok(!("decision" in r.json));
  }
  assert.equal(s.events(b.nonce), 1);
});

test("a stored allow after a revocation: replayed by default, evaluated again with replay_checks_revocation", async (t) => {
  for (const [option, want] of [[false, [200, "true", 1]], [true, [423, "false", 2]]]) {
    const s = await up(t, { replay_checks_revocation: option });
    const b = requestBody();
    const k = keyFor(b);
    assert.equal((await s.post(b, k)).status, 200);
    await s.post({ action: "revoke", subject: b.subject }, null, { headers: { "x-harness-key": keys.harnessKey } });
    const r = await s.post(b, k);
    assert.deepEqual([r.status, r.replay, s.events(b.nonce)], want);
  }
});

test("a verdict request without the header: a 400 by default, evaluated with missing_key: evaluate", async (t) => {
  const b = requestBody();
  const none = await up(t);
  const refused = await none.post(b, null);
  assert.deepEqual([refused.status, refused.json, none.events(b.nonce)], [400, BAD_KEY, 0]);
  const s = await up(t, { missing_key: "evaluate" });
  const r = await s.post(b, null);
  assert.deepEqual([r.status, r.replay, s.events(b.nonce)], [200, null, 1]);
});

test("a body that is no JSON object gets the signed 400, with or without an open claim", async (t) => {
  const s = await up(t);
  for (const text of ["not json", "[1]"]) {
    const r = await s.post(text, keyFor(requestBody()));
    assert.deepEqual([r.status, r.json.code, looksSigned(r.json)], [400, "INVALID_JSON_BODY", true]);
  }
});

test("the health path: ready, ready_after_ms, never_ready, another version", async (t) => {
  const ready = { status: "OK", service_version: VERSION, signing_key_loaded: true, warmup_complete: true };
  assert.deepEqual(await (await up(t)).health(), { status: 200, body: ready });
  let shift = 0;
  const later = await up(t, { ready_after_ms: 5_000 }, { now: () => Date.now() + shift });
  const no = await later.health();
  assert.equal(no.status, 503);
  assert.equal(no.body.warmup_complete, false);
  shift = 5_000;
  assert.deepEqual(await later.health(), { status: 200, body: ready });
  assert.equal((await (await up(t, { never_ready: true })).health()).status, 503);
  assert.equal((await (await up(t, { health_version: "other", health_path: "/v1/health" })).health("/v1/health")).body.service_version, "other");
});

test("a chain export over the host's reply limit of 4.5 MB gets a 413", async (t) => {
  assert.equal(IDEMPOTENCY_DEFAULTS.export_limit_bytes, 4_500_000);
  const get = async (s) => signerRequest({ url: `${new URL(s.url).origin}/api/v2/a2a/pass?format=raw&download=1`, timeoutMs: 5_000 });
  assert.equal((await get(await up(t))).status, 200);
  const r = await get(await up(t, { export_limit_bytes: 100 }));
  assert.deepEqual([r.status, looksSigned(JSON.parse(r.bytes))], [413, false]);
});

test("the options are published in the signed status; an unknown one is refused", async (t) => {
  const s = await up(t, { process_late: () => 0, in_flight: "425" });
  const st = s.signer.status();
  assert.deepEqual(verifyEnvelope(st, pins), []);
  assert.equal(st.test_switches.idempotency.in_flight, "425");
  assert.equal(st.test_switches.idempotency.process_late, "by rule");
  assert.equal(st.test_switches.service_version, VERSION);
  assert.equal(st.test_switches.build_id, "build-1");
  for (const bad of [{ inflight: "wait" }, { in_flight: "never" }, { missing_key: "x" }]) await assert.rejects(up(t, bad), /stand-in/);
});

test("without the option the stand-in is the one of stages 1 and 2", async (t) => {
  const s = await up(t, null, { serviceVersion: undefined, buildId: undefined });
  assert.deepEqual(s.signer.testSwitches, { rate_limit: 100_000 });
  const b = requestBody();
  const k = keyFor(b);
  const x = await s.post(b, k), y = await s.post(b, k);
  assert.deepEqual([x.status, y.status, x.replay, x.headers["x-service-version"]], [200, 200, null, undefined]);
  assert.equal(x.json.service_version, SERVICE_VERSION);
  assert.ok(!("build_id" in x.json));
  assert.equal(s.events(b.nonce), 2, "a key means nothing to it");
  assert.equal((await s.health("/health")).status, 404);
});
