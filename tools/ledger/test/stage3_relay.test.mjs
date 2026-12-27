// The relay in stage 3: every verdict request is a ladder of attempts under
// one idempotency key. Real sockets on loopback, against the stand-in's
// imitation of service 2.4.0 or a small server of the test's own. The ladder's
// times are short ones made for these tests.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { RelayClient } from "../agent_mock.mjs";
import { deriveKey } from "../idempotency.mjs";
import { NOT_SENT_REASONS, Relay, SignerPacer, isNetworkError } from "../relay.mjs";
import { silenceEntries } from "../silence.mjs";
import { signerFetch } from "../signer_transport.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { addressFromAccountId } from "../xrpl.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay3-test-"));
const dest = addressFromAccountId(crypto.randomBytes(20));
const rnd = (n) => crypto.randomBytes(n).toString("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN_ID = "test-0a1b2c";
// A 425 that uses up no attempt, as pinned, with shorter waits.
const ASK = { on_425: "ask_again", ask_again: { min_wait_ms: 100, max_wait_ms: 200, max_asks: 12 } };
const RETRY = { attempt_timeouts_ms: [250, 600, 1200], backoff_ms: [20, 40], deadline_ms: 2500, min_attempt_ms: 50, retry_statuses: [425, 429, 500, 502, 503, 504], new_connection: true };
let keys;

before(() => {
  keygen({ keysFile: path.join(tmp, "keys.json"), didOut: path.join(tmp, "did.json") });
  keys = loadKeys(path.join(tmp, "keys.json"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function standin(t, idempotency = {}, more = {}) {
  const s = new StandinSigner({ keys, chainFile: path.join(tmp, `chain-${rnd(4)}.jsonl`), rpc: { validatedIndex: async () => ({ index: 1000 }) }, rateLimit: 100_000, serviceVersion: "2.4.0-test", idempotency, ...more });
  const url = `http://127.0.0.1:${await s.listen(0)}/api/v2/sir/verdict`;
  t.after(() => {
    s.server.closeAllConnections();
    return s.close();
  });
  return { url, events: (nonce) => s.events.filter((e) => e.trace_id === `VRD-${nonce.slice(0, 16)}`).length };
}
// answer(n, req, res): n counts the requests from 1.
async function server(t, answer) {
  let n = 0;
  const seen = [];
  const s = http.createServer((req, res) => {
    const chunks = [];
    req.on("error", () => {});
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
      answer(++n, req, res);
    });
  });
  let connections = 0;
  s.on("connection", () => connections++);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => {
    s.closeAllConnections();
    return new Promise((r) => s.close(() => r()));
  });
  return { url: `http://127.0.0.1:${s.address().port}/v`, seen, connections: () => connections };
}
async function relayUp(t, signerUrl, o = {}) {
  const log = [], results = [];
  const relay = new Relay({
    port: 0, signerUrl, xrpl: null, log: (e) => log.push(e), onNext: () => "WAIT 1", stage2: true, stage: 3, retry: RETRY, runId: RUN_ID, boot: 2,
    onVerdictResult: (r) => results.push(r), stepOf: () => ({ attempt: "C2", rep: 8, sub: "0" }), ...o,
  });
  const port = await relay.start();
  const clients = [];
  const connect = async () => {
    const c = new RelayClient(port);
    await c.connect();
    c.sock.on("error", () => {});
    clients.push(c);
    return c;
  };
  t.after(async () => {
    for (const c of clients) c.close();
    await relay.stop();
  });
  return { relay, log, results, connect, of: (kind) => log.filter((e) => e.kind === kind) };
}
const fresh = () => ({ hash: `1${rnd(32).slice(1)}`, nonce: rnd(16) });
const ask = (c, { hash, nonce, amount = "1000", rule = "-", subject = "ferrum-s3-x-agent" }) => c.request(`VERDICT ${subject} ${hash} ${nonce} ${amount} ${dest} ${rule}`, { verdict: true });
const keyOf = (line, q, amount = "1000", subject = "ferrum-s3-x-agent") => deriveKey({ runId: RUN_ID, boot: 2, source: "relay", line, subject, paymentHash: q.hash, nonce: q.nonce, amountDrops: amount, destination: dest });

test("an answered request: one signer line, one attempt line, the derived key; the same nonce on two lines gets two keys and two verdicts", async (t) => {
  const s = await standin(t);
  const x = await relayUp(t, s.url, { pacer: new SignerPacer() });
  const c = await x.connect();
  await c.line("HELLO 41 ledger-agent s2-main1");
  const q = fresh();
  const r1 = await ask(c, q), r2 = await ask(c, q);
  assert.match(r1.line, /^OK 200 /);
  assert.match(r2.line, /^OK 200 /);
  assert.notDeepEqual(r1.payload, r2.payload);
  assert.equal(s.events(q.nonce), 2);
  const L = x.of("signer"), A = x.of("signer_attempt");
  assert.deepEqual(L.map((e) => [e.source, e.line, e.idempotency_key, e.attempts, e.answered_on_attempt, e.ladder_cut, e.status, e.error]), [
    ["relay", 1, keyOf(1, q), 1, 1, null, 200, null], ["relay", 2, keyOf(2, q), 1, 1, null, 200, null]]);
  assert.notEqual(L[0].idempotency_key, L[1].idempotency_key);
  assert.equal(A.length, 2);
  const a = A[0];
  assert.deepEqual([a.conn, a.session, a.source, a.line, a.nonce, a.idempotency_key, a.n, a.outcome, a.status, a.replay_header, a.version_header], [L[0].conn, "s2-main1", "relay", 1, q.nonce, keyOf(1, q), 1, "VERDICT", 200, "false", "2.4.0-test"]);
  assert.deepEqual(JSON.parse(a.reply_text), L[0].reply);
  assert.equal(a.sent_ms, L[0].sent_ms);
  assert.ok(Number.isInteger(a.pacer_window) && Number.isInteger(L[0].pacer_window) && Number.isInteger(a.local_port));
  assert.equal(x.of("missing_verdict").length, 0);
  assert.deepEqual(x.results.map((r) => [r.key, r.signed]), [[keyOf(1, q), true], [keyOf(2, q), true]]);
});

test("attempt 1 processed, its reply lost: attempt 2 brings the stored verdict; one event, one answer to the guest", async (t) => {
  const s = await standin(t, { lose_reply: (b, { attempt }) => attempt === 1 });
  const x = await relayUp(t, s.url);
  const c = await x.connect();
  const q = fresh();
  assert.match((await ask(c, q)).line, /^OK 200 /);
  assert.equal(s.events(q.nonce), 1);
  assert.deepEqual(x.of("signer_attempt").map((a) => [a.n, a.outcome, a.replay_header]), [[1, "TIMEOUT", null], [2, "VERDICT", "true"]]);
  const [l] = x.of("signer");
  assert.deepEqual([l.attempts, l.answered_on_attempt, l.sent_ms], [2, 2, x.of("signer_attempt")[0].sent_ms]);
  assert.equal(x.of("signer").length, 1);
  assert.equal(x.of("out").length, 1);
  assert.equal(x.results.length, 1);
});

test("a late reply to an abandoned attempt never reaches the guest", async (t) => {
  const s = await server(t, (n, req, res) => setTimeout(() => res.end(`{"late":${n}}`), n === 1 ? 500 : 0));
  const x = await relayUp(t, s.url);
  const c = await x.connect();
  assert.equal((await ask(c, fresh())).line, "ERR UNSIGNED 200");
  await sleep(500);
  assert.equal(await c.line("NEXT"), "WAIT 1");
  assert.equal(x.of("out").length, 2);
  assert.deepEqual(x.of("signer_attempt").map((a) => a.outcome), ["TIMEOUT", "UNSIGNED"]);
  assert.equal(x.of("signer")[0].reply.late, 2);
});

test("the line number counts VERDICT lines over all connections, malformed and dropped ones included", async (t) => {
  const s = await standin(t);
  const x = await relayUp(t, s.url);
  const c1 = await x.connect(), c2 = await x.connect();
  const q = [fresh(), fresh(), fresh()];
  await ask(c1, q[0]); // 1
  assert.equal(await c2.line("VERDICT too few"), "ERR MALFORMED"); // 2
  assert.equal(await c2.line(`VERDICT a|b ${q[1].hash} ${q[1].nonce} 1000 ${dest} -`), "ERR MALFORMED"); // 3, a field no key can hold
  await c1.line("VERDICTX 1"); // not a VERDICT line
  assert.equal(await c1.line("VERDICT \u00e9"), "ERR MALFORMED"); // 4, logged in hex
  x.relay.setMode("drop_verdicts");
  assert.equal((await ask(c2, q[1])).line, "ERR UNREACHABLE 0"); // 5
  x.relay.setMode("normal");
  await ask(c2, q[1], "1000"); // 6
  await ask(c1, { ...q[2], amount: "01000" }); // 7: a signed 400 here
  assert.deepEqual(x.of("signer").map((e) => [e.line, e.idempotency_key]), [[1, keyOf(1, q[0])], [6, keyOf(6, q[1])], [7, keyOf(7, q[2], "01000")]]);
  // The number is the position among the logged "VERDICT " lines.
  const lines = x.of("in").map((e) => (e.encoding === "hex" ? { line: Buffer.from(e.line, "hex").toString("latin1") } : e)).filter((e) => e.line.startsWith("VERDICT "));
  for (const e of x.of("signer")) assert.equal(lines[e.line - 1].line.split(" ")[3], e.request.nonce);
  assert.equal(x.of("signer_dropped").length, 1);
});

test("no verdict: one missing_verdict line with its reason, and the guest's answer after the last attempt", async (t) => {
  const signed400 = await standin(t);
  const cases = [
    [(await server(t, () => {})).url, {}, "ERR TIMEOUT 0", "RELAY_TRANSPORT_TIMEOUT", "TimeoutError", ["TIMEOUT", "TIMEOUT", "TIMEOUT"]],
    ["http://127.0.0.1:9/v", {}, "ERR UNREACHABLE 0", "RELAY_TRANSPORT_TIMEOUT", "Error", ["UNREACHABLE", "UNREACHABLE", "UNREACHABLE"]],
    [(await server(t, (n, q, r) => (r.writeHead(503), r.end("busy")))).url, {}, "ERR UNSIGNED 503", "RELAY_UNSIGNED_REPLY", null, ["UNSIGNED", "UNSIGNED", "UNSIGNED"]],
    [(await server(t, (n, q, r) => (r.writeHead(409), r.end("{}")))).url, {}, "ERR UNSIGNED 409", "RELAY_UNSIGNED_REPLY", null, ["UNSIGNED"]],
    [(await server(t, (n, q, r) => (r.writeHead(307, { location: "http://127.0.0.1:9/x" }), r.end()))).url, {}, "ERR UNSIGNED 307", "RELAY_UNSIGNED_REPLY", null, ["UNSIGNED"]],
    [signed400.url, { amount: "0" }, /^OK 400 /, "RELAY_SIGNED_NO_DECISION", null, ["SIGNED_NO_DECISION"]],
  ];
  for (const [url, extra, answer, reason, transportError, outcomes] of cases) {
    const x = await relayUp(t, url);
    const c = await x.connect();
    await c.line("HELLO 41 ledger-agent s2-main1");
    const q = fresh();
    const r = await ask(c, { ...q, ...extra });
    if (typeof answer === "string") assert.equal(r.line, answer);
    else assert.match(r.line, answer);
    const M = x.of("missing_verdict");
    assert.equal(M.length, 1);
    const { t_ms, utc, recorded_at_utc, attempt_outcomes, ...m } = M[0];
    assert.match(recorded_at_utc, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    assert.deepEqual(m, {
      kind: "missing_verdict", evidence_class: "MISSING_VERDICT", decision: null, http_status: null, signed_by_gate: false, reason_code: reason,
      idempotency_key: keyOf(1, q, extra.amount), attempts: outcomes.length, transport_error: transportError, boot: 2, source: "relay", line: 1,
      attempt: "C2", rep: 8, sub: "0", session: "s2-main1", subject: "ferrum-s3-x-agent", payment_hash: q.hash, nonce: q.nonce,
    });
    assert.deepEqual(attempt_outcomes.map((a) => a.outcome), outcomes);
    assert.deepEqual(attempt_outcomes, x.of("signer_attempt").map((a) => ({ n: a.n, outcome: a.outcome, status: a.status, error_code: a.error_code })));
    // The order in the log: attempts, the request, the missing verdict, the answer.
    const order = x.log.map((e) => e.kind).filter((k) => /^signer|missing/.test(k));
    assert.deepEqual(order, [...outcomes.map(() => "signer_attempt"), "signer", "missing_verdict"]);
    assert.equal(x.log.at(-1).kind, "out");
  }
});

test("stop() during a wait between attempts ends the ladder: cut, no further attempt, one answer", async (t) => {
  const s = await server(t, (n, q, r) => (r.writeHead(429, { "retry-after": "2" }), r.end("{}")));
  const x = await relayUp(t, s.url);
  const c = await x.connect();
  const p = ask(c, fresh());
  while (!x.of("signer_attempt").length) await sleep(5);
  const t0 = performance.now();
  await x.relay.stop();
  assert.ok(performance.now() - t0 < 1000, `stop took ${performance.now() - t0} ms`);
  assert.equal((await p).line, "ERR UNSIGNED 429");
  assert.equal(s.seen.length, 1);
  assert.equal(x.of("signer")[0].ladder_cut, NOT_SENT_REASONS.stopped);
  assert.equal(x.of("missing_verdict")[0].reason_code, "RELAY_LADDER_CUT");
});

test("a request never sent: signer_not_sent, no attempt line and no missing verdict; a budget spent between attempts cuts the ladder", async (t) => {
  const s = await server(t, (n, q, r) => (r.writeHead(503), r.end()));
  const x = await relayUp(t, s.url, { pacer: new SignerPacer({ budget: 2 }) });
  const c = await x.connect();
  assert.equal((await ask(c, fresh())).line, "ERR UNSIGNED 503");
  assert.deepEqual([x.of("signer")[0].attempts, x.of("signer")[0].ladder_cut], [2, "request_budget"]);
  assert.equal((await ask(c, fresh())).line, "ERR NOT_SENT 0");
  x.relay.signerSilent = true;
  assert.equal((await ask(c, fresh())).line, "ERR NOT_SENT 0");
  assert.deepEqual(x.of("signer_not_sent").map((e) => e.reason), ["request_budget", "signer silent"]);
  assert.equal(x.of("signer").length, 1);
  assert.equal(x.of("missing_verdict").length, 1);
  assert.deepEqual(x.results.map((r) => !!r.notSent), [false, true, true]);
});

test("development faults apply to attempt 1 only: a cut after the send is replayed, a cut before it is not, a given-up attempt is logged when it settles, a malformed request keeps key and body in step", async (t) => {
  const s = await standin(t);
  for (const [kind, first, replay, events] of [
    ["cut_after_send", "UNREACHABLE", "true", 1], ["cut_before_send", "UNREACHABLE", "false", 1], ["give_up_before_reply", "TIMEOUT", "true", 1],
  ]) {
    let applied = 0;
    const x = await relayUp(t, s.url, { devFaultFor: () => ({ kind, apply: () => applied++ === 0 }) });
    const c = await x.connect();
    const q = fresh();
    assert.match((await ask(c, q)).line, /^OK 200 /, kind);
    const A = x.of("signer_attempt");
    assert.deepEqual(A.map((a) => [a.outcome, a.replay_header, a.dev_fault]), [[first, null, kind], ["VERDICT", replay, undefined]], kind);
    assert.equal(x.of("signer")[0].dev_fault, kind);
    assert.equal(s.events(q.nonce), events, kind);
    if (kind === "give_up_before_reply") {
      await x.relay.stop();
      const [late] = x.of("dev_fault_late_reply");
      assert.deepEqual([late.settled, late.status, late.nonce, late.fault, late.version_header], [true, 200, q.nonce, kind, "2.4.0-test"]);
    } else assert.equal(A[0].error_code, "ECONNRESET", kind);
  }
  const x = await relayUp(t, s.url, { devFaultFor: () => ({ kind: "signed_400_malformed_request", apply: () => true }) });
  const c = await x.connect();
  const q = fresh();
  assert.match((await ask(c, q)).line, /^OK 400 /);
  assert.deepEqual([x.of("signer")[0].request.amount_drops, x.of("signer")[0].idempotency_key], ["0", keyOf(1, q, "0")]);
  assert.equal(x.of("signer_attempt")[0].idempotency_key, keyOf(1, q, "0"));
});

test("an error of our own code: relay_internal_error, one signer line, never retried, the harness is told", async (t) => {
  const x = await relayUp(t, "http://127.0.0.1:9/v", { transport: () => {
    throw new RangeError("ours");
  } });
  const c = await x.connect();
  assert.equal((await ask(c, fresh())).line, "ERR UNREACHABLE 0");
  assert.deepEqual([x.of("relay_internal_error").length, x.of("signer").length, x.of("signer_attempt").length], [1, 1, 1]);
  assert.deepEqual([x.of("signer")[0].error, x.of("signer")[0].ladder_cut, x.of("relay_internal_error")[0].reached], ["RELAY_INTERNAL_ERROR", "internal_error", false]);
  assert.ok(x.results[0].internalError);
});

test("the agent's restore: a new connection, one try, no key; a failed path is no error of ours", async (t) => {
  const s = await server(t, (n, req, res) => (n === 1 ? (res.writeHead(401), res.end("{}")) : req.socket.destroy()));
  const x = await relayUp(t, s.url);
  const c = await x.connect();
  assert.equal(await c.line("RESTORE ferrum-s3-x-agent"), "OK 401");
  assert.equal(await c.line("RESTORE ferrum-s3-x-agent"), "ERR UNREACHABLE");
  assert.equal(s.seen.length, 2);
  for (const q of s.seen) assert.ok(!("x-idempotency-key" in q.headers) && !("x-harness-key" in q.headers));
  assert.deepEqual(x.of("signer").map((e) => [e.request.action, e.status]), [["restore", 401], ["restore", 0]]);
  assert.equal(x.of("relay_internal_error").length + x.of("signer_attempt").length, 0);
  await assert.rejects(signerFetch("http://127.0.0.1:9/v", { timeoutMs: 1000 }), (e) => isNetworkError(e) && e.code === "ECONNREFUSED" && /ECONNREFUSED/.test(e.message));
});

const busy = (_n, _q, res) => (res.writeHead(425, { "retry-after": "1" }), res.end('{"error":"IDEMPOTENCY_IN_FLIGHT"}'));

test("425, ask again: every ask opens a connection of its own, takes a pacer slot and has a line; for the harness and the silence rule they are one request", async (t) => {
  const s = await server(t, busy);
  const x = await relayUp(t, s.url, { retry: { ...RETRY, ...ASK }, pacer: new SignerPacer() });
  const c = await x.connect();
  assert.equal((await ask(c, fresh())).line, "ERR UNSIGNED 425");
  const A = x.of("signer_attempt");
  assert.equal(A.length, 12, "the cap");
  assert.equal(s.connections(), 12);
  assert.deepEqual([new Set(A.map((a) => a.local_port)).size, x.relay.pacer.taken, x.relay.pacer.byWhat.verdict], [12, 12, 12]);
  assert.deepEqual(s.seen.map((q) => [q.headers["x-attempt-number"], q.headers["x-idempotency-key"]]), A.map(() => ["1", A[0].idempotency_key]));
  assert.deepEqual(A.map((a) => a.n), A.map((_, i) => i + 1));
  assert.ok(A.at(-1).received_ms - A[0].sent_ms <= RETRY.deadline_ms);
  assert.deepEqual([x.of("signer").length, x.of("signer")[0].attempts, x.of("missing_verdict").length, x.results.length], [1, 12, 1, 1]);
  const E = silenceEntries(x.log);
  assert.deepEqual(E.map((e) => [e.sent_ms, e.signed]), [[A[0].sent_ms, false]]);
});

test("425, ask again: a budget spent, a stop and a silent signer each end a run of asks at the next one", async (t) => {
  const s = await server(t, busy);
  const retry = { ...RETRY, ...ASK };
  let hits = 0;
  const x = await relayUp(t, s.url, { retry, pacer: new SignerPacer({ budget: 5, onBudget: () => hits++ }) });
  assert.equal((await ask(await x.connect(), fresh())).line, "ERR UNSIGNED 425");
  assert.deepEqual([s.seen.length, x.relay.pacer.taken, hits], [5, 5, 1]);
  assert.deepEqual([x.of("signer")[0].attempts, x.of("signer")[0].ladder_cut, x.of("missing_verdict")[0].reason_code], [5, "request_budget", "RELAY_LADDER_CUT"]);
  for (const [end, cut] of [[(r) => r.stop(), "stopped"], [(r) => (r.signerSilent = true), "signer silent"]]) {
    const y = await relayUp(t, s.url, { retry, pacer: new SignerPacer() });
    const p = ask(await y.connect(), fresh());
    while (y.of("signer_attempt").length < 3) await sleep(5);
    const n = y.of("signer_attempt").length;
    await end(y.relay);
    assert.equal((await p).line, "ERR UNSIGNED 425");
    assert.equal(y.of("signer")[0].ladder_cut, cut);
    assert.ok(y.of("signer_attempt").length <= n + 1);
  }
});

test("a first request the service commits late: with a 425 as an attempt the guest gets none, asked again it gets the stored verdict; one event either way", async (t) => {
  const late = { process_late: (_b, { attempt }) => (attempt === 1 ? 1500 : 0), in_flight_wait_ms: 50 };
  for (const [retry, line, last] of [[RETRY, "ERR UNSIGNED 425", 425], [{ ...RETRY, ...ASK }, /^OK 200 /, 200]]) {
    const s = await standin(t, late);
    const x = await relayUp(t, s.url, { retry, pacer: new SignerPacer() });
    const q = fresh();
    const r = await ask(await x.connect(), q);
    assert.ok(typeof line === "string" ? r.line === line : line.test(r.line), r.line);
    const A = x.of("signer_attempt");
    assert.equal(A.at(-1).status, last);
    assert.deepEqual(A.map((a) => a.n), A.map((_, i) => i + 1));
    assert.equal(new Set(A.map((a) => a.idempotency_key)).size, 1);
    assert.equal(x.relay.pacer.taken, A.length);
    if (last === 200) assert.ok(A.length > 3 && A.at(-1).replay_header === "true" && A.slice(1, -1).every((a) => a.status === 425 && a.retry_after === "1"));
    else assert.equal(x.of("missing_verdict")[0].reason_code, "RELAY_UNSIGNED_REPLY");
    await sleep(1600);
    assert.equal(s.events(q.nonce), 1);
  }
});
