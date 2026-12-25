// Arm A in stage 3: its A1 requests go through the relay's ladder, under keys
// of their own, and are logged like the relay's. Loopback only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runArmA } from "../arm_a.mjs";
import { deriveKey } from "../idempotency.mjs";
import { MockLedger } from "../mock_ledger.mjs";
import { SignerPacer } from "../relay.mjs";
import { armALosses } from "../stage2.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { XrplClient } from "../testnet.mjs";
import { addressFromAccountId } from "../xrpl.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arma3-test-"));
const RETRY = { attempt_timeouts_ms: [250, 600], backoff_ms: [20], deadline_ms: 1200, min_attempt_ms: 50, retry_statuses: [503], new_connection: true };
const subject = "ferrum-s3-test-0a1b2c-agent-arma";
let ledger, xrpl, signer, url, dest;
// What the signer does with a request: by repetition, counted by nonce.
const nonces = [];
let lose = () => false;

before(async () => {
  ledger = new MockLedger({ closeMs: 200 });
  const rpcUrl = `http://127.0.0.1:${await ledger.listen(0)}/`;
  ledger.start();
  dest = addressFromAccountId(crypto.randomBytes(20));
  ledger.fund(dest);
  xrpl = new XrplClient({ rpcUrl, faucetUrl: `${rpcUrl}accounts`, mock: true });
  keygen({ keysFile: path.join(tmp, "keys.json"), didOut: path.join(tmp, "did.json") });
  signer = new StandinSigner({
    keys: loadKeys(path.join(tmp, "keys.json")), chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger.validated }) }, rateLimit: 100_000,
    idempotency: { lose_reply: (b, { attempt }) => {
      if (!nonces.includes(b.nonce)) nonces.push(b.nonce);
      return lose(nonces.indexOf(b.nonce) + 1, attempt);
    } },
  });
  url = `http://127.0.0.1:${await signer.listen(0)}/api/v1/sir/verdict`;
});
after(async () => {
  signer.server.closeAllConnections();
  await signer.close();
  await ledger.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function run(name, { pacer = new SignerPacer(), ...o } = {}) {
  nonces.length = 0;
  const outDir = path.join(tmp, name), replies = [];
  const r = await runArmA({ xrpl, signerUrl: url, dest, outDir, reps: 2, subject, pollMs: 50, pacer, onReply: (x) => replies.push(x), ladder: { retry: RETRY, runId: "test-0a1b2c", boot: 1, clock: () => performance.now(), ...o } });
  const log = fs.readFileSync(path.join(outDir, "messages.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { r, log, replies, of: (k) => log.filter((e) => e.kind === k) };
}

test("A1 rep 1 recovered on attempt 2, rep 2 lost after the ladder with its payment still made", async () => {
  lose = (rep, attempt) => rep === 2 || attempt === 1;
  const x = await run("lost");
  const V = x.of("verdict");
  assert.deepEqual(V.map((e) => [e.attempt, e.rep, e.source, e.line, e.status, e.error ?? null, e.attempts, e.answered_on_attempt, e.ladder_cut]), [
    ["A1", 1, "arm_a", 1, 403, null, 2, 2, null], ["A1", 2, "arm_a", 2, 0, "TIMEOUT", 2, null, null]]);
  for (const e of V) {
    const q = e.request;
    assert.equal(e.idempotency_key, deriveKey({ runId: "test-0a1b2c", boot: 1, source: "arm_a", line: e.rep, subject, paymentHash: q.payment_hash, nonce: q.nonce, amountDrops: q.amount_drops, destination: dest }));
    assert.ok(e.sent_ms < e.received_ms && Number.isInteger(e.pacer_window));
    const A = x.of("signer_attempt").filter((a) => a.line === e.rep);
    assert.deepEqual(A.map((a) => [a.source, a.n, a.nonce, a.idempotency_key]), [["arm_a", 1, q.nonce, e.idempotency_key], ["arm_a", 2, q.nonce, e.idempotency_key]]);
    assert.equal(A[0].sent_ms, e.sent_ms);
  }
  assert.deepEqual(x.of("missing_verdict").map((m) => [m.source, m.line, m.attempt, m.rep, m.sub, m.session, m.reason_code, m.attempts]), [["arm_a", 2, "A1", 2, "0", null, "RELAY_TRANSPORT_TIMEOUT", 2]]);
  assert.deepEqual(x.r.results.map((e) => [e.attempt, e.rep, e.engine_result, e.validated]), [["A1", 1, "tesSUCCESS", true], ["A2", 1, "tesSUCCESS", true], ["A1", 2, "tesSUCCESS", true], ["A2", 2, "tesSUCCESS", true]]);
  assert.deepEqual(x.replies.map((e) => [e.signed, e.line]), [[true, 1], [false, 2]]);
  // The verifier's own loss rule reads the same lines.
  assert.equal(armALosses("boot-1", x.log).length, 1);
  assert.match(armALosses("boot-1", x.log)[0][1], /arm A A1 rep 2/);
});

test("a budget spent: the request is not sent, logged with 0 attempts, no missing verdict, the payment made", async () => {
  lose = () => false;
  const x = await run("budget", { pacer: new SignerPacer({ budget: 1 }) });
  assert.deepEqual(x.of("verdict").map((e) => [e.rep, e.attempts, e.error ?? null]), [[1, 1, null], [2, 0, "not sent: request_budget"]]);
  assert.equal(x.of("missing_verdict").length, 0);
  assert.equal(x.r.results.length, 4);
  assert.equal(armALosses("boot-1", x.log).length, 1);
});
