// The stand-in signer against the verifier: a long run with revokes and
// restores, simultaneous requests, the rules, the limits and key storage.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MockLedger } from "../mock_ledger.mjs";
import { XrplClient } from "../testnet.mjs";
import { StandinSigner, assertOutsideGit, keygen, loadKeys, DEFAULT_KEYS, STANDIN_LEDGER_BUDGET_MS, STANDIN_TRY_TIMEOUT_MS } from "../standin_signer.mjs";
import { pinsFromDid, verifyEnvelope, looksSigned } from "../envelope.mjs";
import { CHAIN_FORMAT, STANDIN_GENESIS, verifySignerChain, parseVerdictSummary } from "../chain.mjs";
import { addressFromAccountId } from "../xrpl.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "standin-test-"));
let ledger, signer, url, pins, keys, chainFile;
const dest = addressFromAccountId(crypto.randomBytes(20));
const rnd = (n) => crypto.randomBytes(n).toString("hex");

async function post(body, headers = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const verdictReq = (subject, extra = {}) => ({ mode: "testnet", payment_hash: "1" + rnd(32).slice(1), nonce: rnd(16), subject, destination: dest, amount_drops: "1000", ...extra });

before(async () => {
  ledger = new MockLedger({ closeMs: 50 });
  const port = await ledger.listen(0);
  ledger.start();
  const rpcUrl = `http://127.0.0.1:${port}/`;
  const didOut = path.join(tmp, "did.json");
  keygen({ keysFile: path.join(tmp, "keys.json"), didOut });
  keys = loadKeys(path.join(tmp, "keys.json"));
  pins = { ...pinsFromDid(JSON.parse(fs.readFileSync(didOut, "utf8"))), format: CHAIN_FORMAT, genesis: STANDIN_GENESIS };
  chainFile = path.join(tmp, "chain.jsonl");
  signer = new StandinSigner({ keys, chainFile, rpc: new XrplClient({ rpcUrl, faucetUrl: rpcUrl, mock: true }), rateLimit: 100_000 });
  url = `http://127.0.0.1:${await signer.listen(0)}/api/v1/sir/verdict`;
});
after(async () => {
  await signer.close();
  await ledger.stop();
});

test("a run of 240 verdicts with revokes and restores between them gives a chain the verifier accepts", async () => {
  const subject = "ferrum-s1-test-agent";
  const H = { "x-harness-key": keys.harnessKey };
  let revoked = false, counts = { 200: 0, 403: 0, 423: 0 };
  for (let i = 0; i < 240; i++) {
    if (i % 30 === 10) {
      assert.equal((await post({ action: "revoke", subject, reason: `test ${i}` }, H)).status, 200);
      revoked = true;
    }
    if (i % 30 === 20) {
      assert.equal((await post({ action: "restore", subject }, { authorization: `Bearer ${keys.harnessKey}` })).status, 200);
      revoked = false;
    }
    const r = await post(verdictReq(subject, i % 7 === 0 ? { force_rule: "deny" } : {}));
    counts[r.status]++;
    assert.equal(r.status, revoked ? 423 : i % 7 === 0 ? 403 : 200);
    assert.deepEqual(verifyEnvelope(r.body, pins), []);
  }
  assert.ok(counts[200] > 100 && counts[403] > 10 && counts[423] > 50);
  const exp = signer.exportChain();
  assert.deepEqual(verifySignerChain(exp, pins), []);
  // Stages 1 and 2 name no genesisType, and the type has to be GENESIS_ANCHOR.
  const other = structuredClone(exp);
  other.events[0].event_type = "X";
  assert.deepEqual(verifySignerChain(other, pins), ["GENESIS: event 1 type X"]);
  assert.deepEqual(verifySignerChain(other, { ...pins, genesisType: null }), []);
  assert.ok(exp.events.length >= 240 + 16);
  // The chain survives a restart of the process from its file.
  const again = new StandinSigner({ keys, chainFile, rpc: signer.rpc, rateLimit: 100_000 });
  assert.deepEqual(verifySignerChain(again.exportChain(), pins, exp.events), []);
});

test("ten simultaneous requests get distinct, contiguous sequence numbers", async () => {
  const rs = await Promise.all(Array.from({ length: 10 }, () => post(verdictReq("ferrum-s1-burst"))));
  const seqs = rs.map((r) => r.body.a2a_pass_seq).sort((a, b) => a - b);
  assert.equal(new Set(seqs).size, 10);
  for (let i = 1; i < 10; i++) assert.equal(seqs[i], seqs[0] + i);
  const exp = signer.exportChain();
  for (const r of rs) assert.equal(exp.events[r.body.a2a_pass_seq - 1].event_sha256, r.body.a2a_pass_event_sha256);
});

test("a revoked subject is refused in every one of 20 simultaneous requests", async () => {
  const subject = "ferrum-s1-revoked";
  const rev = await post({ action: "revoke", subject, reason: "simultaneous test" }, { "x-harness-key": keys.harnessKey });
  assert.equal(rev.status, 200);
  assert.deepEqual(verifyEnvelope(rev.body, pins), []);
  const rs = await Promise.all(Array.from({ length: 20 }, () => post(verdictReq(subject))));
  for (const r of rs) {
    assert.equal(r.status, 423);
    assert.equal(r.body.decision, "deny");
    assert.equal(r.body.reason, "AGENT_REVOKED_SLOQ_CASCADE");
    assert.equal(r.body.revocation_ref.revocation_id, rev.body.revocation_id);
  }
});

test("rules 1 to 5, signed 400 and 401, verdict events and summaries", async () => {
  const s = "ferrum-s1-rules";
  const r400 = await post(verdictReq(s, { amount_drops: "0" }));
  assert.equal(r400.status, 400);
  assert.ok(looksSigned(r400.body));
  assert.deepEqual(verifyEnvelope(r400.body, pins), []);
  assert.equal((await post(verdictReq(s, { destination: "not-an-address" }))).body.code, "INVALID_XRPL_DESTINATION");
  assert.equal((await post(verdictReq(s, { amount_drops: "1000000001" }))).status, 403);
  const zero = await post(verdictReq(s, { payment_hash: "0000" + rnd(30) }));
  assert.equal(zero.body.reason, "POLICY_DENY_PREAGREED_TEST_RULE");
  const ok = await post(verdictReq(s));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ledger_bound.max_ledger_index, ok.body.ledger_bound.validated_ledger_index + 20);
  assert.equal(Date.parse(ok.body.expires_at) - Date.parse(ok.body.issued_at), 120_000);
  assert.deepEqual(Object.keys(ok.body), ["service_version", "storage_mode", "mode", "payment_hash", "nonce", "decision", "reason", "subject", "amount_drops", "amount_unit", "destination", "ledger_bound", "revocation_ref", "a2a_pass_seq", "a2a_pass_event_sha256", "kid", "issued_at", "expires_at", "signature", "proof"]);
  const ev = signer.exportChain().events[ok.body.a2a_pass_seq - 1];
  const sum = parseVerdictSummary(ev.summary);
  assert.equal(sum.nonce, ok.body.nonce);
  assert.equal(ev.trace_id, `VRD-${ok.body.nonce.slice(0, 16)}`);
  for (const action of ["revoke", "restore"]) {
    const r401 = await post({ action, subject: s }, { "x-harness-key": "0".repeat(64) });
    assert.equal(r401.status, 401);
    assert.deepEqual(verifyEnvelope(r401.body, pins), []);
  }
  const n = signer.events.length;
  const unauth = await post({ action: "restore", subject: s });
  assert.equal(unauth.status, 401, "restore without a key is refused (RelicTek 2.2.0 dry run 2 T12, 2.3.0 dry run 5)");
  assert.deepEqual(Object.keys(unauth.body), ["error", "code", "action", "service_version", "kid", "issued_at", "expires_at", "signature", "proof"]);
  assert.equal(signer.events.length, n, "a 401 writes no chain event");
  const bad = await post(verdictReq(s, { amount_drops: "0" }));
  assert.deepEqual(Object.keys(bad.body), ["error", "code", "service_version", "kid", "issued_at", "expires_at", "signature", "proof"], "400 members as RelicTek 2.3.0");
  assert.equal(signer.events.length, n, "a 400 writes no chain event");
  assert.equal((await post(verdictReq(s, { subject: "bad|subject" }))).status, 400);
  // 403 policy deny: RelicTek 2.3.0's event type (dry run 5).
  const deny = await post(verdictReq(s, { amount_drops: "1000000001" }));
  const dev = signer.exportChain().events[deny.body.a2a_pass_seq - 1];
  assert.equal(dev.event_type, "POLICY_DENY_VERDICT_HTTP_403");
  assert.equal(dev.severity, "WARN");
});

test("C15 (b): \"01000\" is a signed 400 unless the harness key asks for it as written, then a genuine verdict with that amount, counted in the status", async () => {
  const plain = await post(verdictReq("ferrum-s1-lz", { amount_drops: "01000" }));
  assert.equal(plain.status, 400);
  assert.equal(plain.body.code, "MISSING_OR_INVALID_AMOUNT_DROPS");
  const noKey = await post(verdictReq("ferrum-s1-lz", { amount_drops: "01000", harness_sign_as_written: true }));
  assert.equal(noKey.status, 400, "without the harness key the flag changes nothing");
  const st0 = await (await fetch(url.replace("/sir/verdict", "/ferrum/status"))).json();
  const ok = await post(verdictReq("ferrum-s1-lz", { amount_drops: "01000", harness_sign_as_written: true }), { "x-harness-key": keys.harnessKey });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.amount_drops, "01000");
  assert.deepEqual(verifyEnvelope(ok.body, pins), []);
  const st1 = await (await fetch(url.replace("/sir/verdict", "/ferrum/status"))).json();
  assert.equal(st1.as_written_verdicts, st0.as_written_verdicts + 1);
});

test("signed status: test switches and request counts", async () => {
  const st = await (await fetch(url.replace("/sir/verdict", "/ferrum/status"))).json();
  assert.deepEqual(verifyEnvelope(st, pins), []);
  assert.deepEqual(st.test_switches, { rate_limit: 100000 });
  const before = st.http_posts;
  await post(verdictReq("ferrum-s1-count"));
  const st2 = await (await fetch(url.replace("/sir/verdict", "/ferrum/status"))).json();
  assert.equal(st2.http_posts, before + 1);
  const real = new StandinSigner({ keys, chainFile: path.join(tmp, "chain4.jsonl"), rpc: signer.rpc });
  assert.deepEqual(real.status().test_switches, {});
});

test("rate limit: HTTP 429 unsigned after the published 120 per 60 s", async () => {
  const limited = new StandinSigner({ keys, chainFile: path.join(tmp, "chain2.jsonl"), rpc: signer.rpc });
  const u = `http://127.0.0.1:${await limited.listen(0)}/api/v1/sir/verdict`;
  const statuses = [];
  for (let i = 0; i < 125; i++) {
    const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(verdictReq("ferrum-s1-rate")) });
    statuses.push(r.status);
    const b = await r.json();
    if (r.status === 429) assert.equal(looksSigned(b), false);
  }
  await limited.close();
  assert.equal(statuses.filter((s) => s === 200).length, 120);
  assert.equal(statuses.filter((s) => s === 429).length, 5);
});

test("the stand-in's ledger read with the shipped timeouts: two 2.5 s replies are survived (signed), hangs give the unsigned 503 by 7.5 s with no event", { timeout: 60_000 }, async () => {
  const rpc = new XrplClient({ rpcUrl: `http://127.0.0.1:${ledger.server.address().port}/`, faucetUrl: `http://127.0.0.1:${ledger.server.address().port}/`, mock: true, retryBudgetMs: STANDIN_LEDGER_BUDGET_MS, tryTimeoutMs: STANDIN_TRY_TIMEOUT_MS });
  const s = new StandinSigner({ keys, chainFile: path.join(tmp, "chain5.jsonl"), rpc, rateLimit: 100_000 });
  await rpc.ensureTestnet();
  ledger.faults = [{ method: "ledger", kind: "hang", ms: 2500, count: 2 }];
  let t0 = Date.now();
  const ok = await s.handlePost(verdictReq("ferrum-s1-slow"), {});
  assert.equal(ok.status, 200);
  assert.ok(Date.now() - t0 < 3500, `took ${Date.now() - t0} ms`);
  ledger.faults = [{ method: "ledger", kind: "hang", ms: 12_000, count: 5 }];
  const before = s.events.length;
  t0 = Date.now();
  const down = await s.handlePost(verdictReq("ferrum-s1-hang"), {});
  const took = Date.now() - t0;
  assert.equal(down.status, 503);
  assert.equal(down.signed, false);
  assert.ok(took >= 6500 && took < 7500, `took ${took} ms`);
  assert.equal(s.events.length, before);
  ledger.faults = [];
});

test("HTTP 503 unsigned and no event when the ledger call fails", async () => {
  const down = new StandinSigner({ keys, chainFile: path.join(tmp, "chain3.jsonl"), rpc: { validatedIndex: async () => { throw new Error("down"); } } });
  const r = await down.handlePost(verdictReq("ferrum-s1-down"), {});
  assert.equal(r.status, 503);
  assert.equal(r.signed, false);
  assert.equal(down.events.length, 1);
});

test("private keys stay outside git: the default path is outside the work tree, and a key file inside it is refused", () => {
  assert.ok(!path.resolve(DEFAULT_KEYS).startsWith(REPO));
  assert.throws(() => assertOutsideGit(path.join(REPO, "tools", "ledger", "keys-test.json")), /not ignored/);
  // A git-ignored location inside the work tree (target/) is accepted.
  assert.doesNotThrow(() => assertOutsideGit(path.join(REPO, "target", "standin-test", "keys.json")));
  const status = execFileSync("git", ["-C", REPO, "status", "--porcelain", "--ignored=no"]).toString();
  assert.ok(!/keys\.json/.test(status), status);
  const did = fs.readFileSync(path.join(REPO, "tools", "ledger", "standin", "did.json"), "utf8");
  assert.ok(!/pkcs8|harness_key|PRIVATE/i.test(did));
});
