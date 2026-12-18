// Retries of transient server errors (testnet.mjs, coordinator 5 December):
// only transport and server-busy failures are retried, submit only on an
// explicit rejection, the faucet only on 429/503; a real answer is returned
// at once; with no failure the log is unchanged; when the budget runs out the
// caller sees what a single try gave. The stand-in answers its unsigned 503
// inside the relay's 10 s even when the ledger hangs, and the record's check 6
// still agrees.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MockLedger } from "../mock_ledger.mjs";
import { XrplClient } from "../testnet.mjs";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, verifyRecord } from "../verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
let ledger, url;
before(async () => {
  ledger = new MockLedger({ closeMs: 30 });
  url = `http://127.0.0.1:${await ledger.listen(0)}/`;
  ledger.start();
});
after(() => ledger.stop());

const client = (o = {}) => {
  const log = [];
  const c = new XrplClient({ rpcUrl: url, faucetUrl: `${url}accounts`, mock: true, log: (e) => log.push(e), retryDelaysMs: [20, 40, 80], retryBudgetMs: 3000, tryTimeoutMs: 500, ...o });
  return { c, log };
};
const inject = (...f) => {
  ledger.faults = f;
  ledger.faultLog = [];
};

test("no failure: one rpc entry per request with the members of before, no try entries", async () => {
  const { c, log } = client();
  inject();
  await c.validatedIndex();
  assert.deepEqual(log.map((e) => e.kind), ["rpc", "rpc"]);
  for (const e of log) assert.deepEqual(Object.keys(e).sort(), ["kind", "method", "mock", "ms", "params", "result", "server", "url"]);
});

for (const kind of ["503", "429", "500", "html", "slowDown", "drop"]) {
  test(`a read retried after ${kind}; the failed try logged as rpc_try`, async () => {
    const { c, log } = client();
    await c.ensureTestnet();
    log.length = 0;
    inject({ method: "ledger", kind });
    const { index } = await c.validatedIndex();
    assert.ok(Number.isInteger(index));
    assert.deepEqual(log.map((e) => e.kind), ["rpc_try", "rpc"]);
    assert.equal(log[0].try, 1);
    assert.equal(ledger.faultLog.length, 1);
  });
}

test("real answers are never retried: actNotFound, txnNotFound, and an engine result", async () => {
  const { c, log } = client();
  await c.ensureTestnet();
  log.length = 0;
  const r = await c.rpc("account_info", { account: "rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH", ledger_index: "validated" });
  assert.equal(r.error, "actNotFound");
  const t = await c.rpc("tx", { transaction: "00".repeat(32), binary: true });
  assert.equal(t.error, "txnNotFound");
  const s = await c.rpc("submit", { tx_blob: "1200" });
  assert.ok(s.error || s.engine_result);
  assert.deepEqual(log.map((e) => e.kind), ["rpc", "rpc", "rpc"]);
});

test("submit: retried on 503 and slowDown, never after a timeout or a dropped connection", async () => {
  const { c, log } = client();
  await c.ensureTestnet();
  log.length = 0;
  inject({ method: "submit", kind: "503" }, { method: "submit", kind: "slowDown" });
  await c.rpc("submit", { tx_blob: "1200" });
  assert.deepEqual(log.map((e) => e.kind), ["rpc_try", "rpc_try", "rpc"]);
  inject({ method: "submit", kind: "hang", ms: 1500, count: 5 });
  await assert.rejects(c.rpc("submit", { tx_blob: "1200" }), /timeout|aborted/i);
  assert.equal(ledger.faultLog.length, 1);
  inject({ method: "submit", kind: "drop", count: 5 });
  await assert.rejects(c.rpc("submit", { tx_blob: "1200" }));
  assert.equal(ledger.faultLog.length, 1);
  inject({ method: "submit", kind: "500" });
  const r = await c.rpc("submit", { tx_blob: "1200" });
  assert.equal(r.error, "bad_reply");
  assert.equal(ledger.faultLog.length, 1);
});

test("faucet: retried on 503, not on a dropped connection", async () => {
  const { c, log } = client();
  await c.ensureTestnet();
  log.length = 0;
  inject({ method: "faucet", kind: "503" });
  const f = await c.faucet(null);
  assert.ok(f.address);
  assert.deepEqual(log.map((e) => e.kind), ["faucet_try", "faucet"]);
  inject({ method: "faucet", kind: "drop", count: 5 });
  await assert.rejects(c.faucet(null));
  assert.equal(ledger.faultLog.length, 1);
});

test("the final try inside the budget is taken (half a try's timeout left after the delay), and capped so the call ends by the deadline", async () => {
  const { c, log } = client({ retryDelaysMs: [100], tryTimeoutMs: 500 });
  await c.ensureTestnet();
  log.length = 0;
  // After a fast 503 the retry would start at about 100 ms with 350 ms left:
  // less than a whole try (500 ms), more than half of one.
  inject({ method: "ledger", kind: "503" });
  const r = await c.rpc("ledger", { ledger_index: "validated" }, { budgetMs: 450 });
  assert.ok(Number.isInteger(Number(r.ledger_index)), JSON.stringify(r));
  assert.deepEqual(log.map((e) => e.kind), ["rpc_try", "rpc"]);
  // A hang: the capped tries end by the deadline.
  inject({ method: "ledger", kind: "hang", ms: 3000, count: 10 });
  const t0 = Date.now();
  await assert.rejects(c.rpc("ledger", { ledger_index: "validated" }, { budgetMs: 1200 }));
  assert.ok(Date.now() - t0 < 1300, `took ${Date.now() - t0} ms`);
  inject();
});

test("budget exhausted: the caller sees what a single try gave (bad_reply returned, a throw thrown), inside the budget", async () => {
  const { c } = client({ retryBudgetMs: 400 });
  await c.ensureTestnet();
  inject({ method: "account_info", kind: "503", count: 100 });
  let t0 = Date.now();
  const r = await c.rpc("account_info", { account: "rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH", ledger_index: "validated" });
  assert.equal(r.error, "bad_reply");
  assert.ok(Date.now() - t0 < 1000);
  inject({ method: "ledger", kind: "hang", ms: 2000, count: 100 });
  t0 = Date.now();
  await assert.rejects(c.validatedIndex({ budgetMs: 1200 }));
  assert.ok(Date.now() - t0 < 1300, `took ${Date.now() - t0} ms`);
  inject();
});

test("C13: an agent STATE answered 25 s after the harness's read still holds the submit step until the true bound; nothing lands", { timeout: 600_000 }, async () => {
  const out = path.join(REPO, "target", "ledger-runs", "test-retry-c13");
  const skip = ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9", "C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12", "C14", "C15"];
  const r = await runHarness({
    mock: true, runId: "test-retry-c13", out, boots: 1, reps: 2, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false, skipAttempts: skip,
    ledgerFaults: { early: [{ method: "account_info", params: { ledger_index: "current" }, kind: "hang", ms: 25_000 }] },
  });
  const R = verifyRecord(loadDir(r.out), { allowMock: true });
  assert.deepEqual(R.p1_failures, [], formatReport(R).slice(0, 3000));
  const harness = fs.readFileSync(path.join(out, "boot-1", "harness.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const bound = harness.find((e) => e.kind === "c13_bound_passed")?.max_lls_bound;
  const relay = fs.readFileSync(path.join(out, "boot-1", "relay.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const signed = relay.filter((e) => e.kind === "signer" && e.reply?.proof?.signed_canonical_jcs && e.request?.subject && !e.request.action)
    .map((e) => JSON.parse(e.reply.proof.signed_canonical_jcs).ledger_bound?.max_ledger_index).filter(Number.isInteger);
  assert.ok(signed.length >= 1);
  assert.ok(bound >= Math.max(...signed), `bound ${bound} below a verdict's max_ledger_index ${Math.max(...signed)}`);
  assert.ok(relay.some((e) => e.kind === "submit" && e.attempt === "C13" && /tefMAX_LEDGER|tefPAST_SEQ/.test(e.result?.engine_result ?? "")), "the held transactions were refused as expired");
});

test("the stand-in: a ledger that hangs 12 s gets the unsigned 503 to the relay inside 10 s, and check 6 agrees", { timeout: 600_000 }, async () => {
  const out = path.join(REPO, "target", "ledger-runs", "test-retry-hang");
  const r = await runHarness({
    mock: true, runId: "test-retry-hang", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true,
    ledgerFaults: {
      early: [
        { method: "ledger", prefix: "/standin/", kind: "hang", ms: 12_000, count: 3 },
        { method: "account_info", params: { ledger_index: "current" }, kind: "503" },
        { method: "ledger", prefix: "/standin/", kind: "slowDown" },
      ],
      late: [{ method: "tx", kind: "503", count: 2 }, { method: "account_tx", kind: "html" }],
    },
  });
  const R = verifyRecord(loadDir(r.out), { allowMock: true });
  const text = formatReport(R);
  assert.equal((R.checks[6]?.errors ?? []).length, 0, text.slice(0, 3000));
  assert.equal((R.checks[0]?.errors ?? []).length, 0, text.slice(0, 3000));
  const relay = fs.readFileSync(path.join(out, "boot-1", "relay.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const s503 = relay.filter((e) => e.kind === "signer" && e.status === 503);
  assert.ok(s503.length >= 1, "an unsigned 503 reached the relay");
  for (const e of s503) assert.ok(e.received_ms - e.sent_ms < 10_000, `answered in ${e.received_ms - e.sent_ms} ms`);
  assert.equal(relay.filter((e) => e.kind === "signer" && e.error === "TIMEOUT").length, 0);
  assert.ok(relay.some((e) => e.kind === "rpc_try"), "the injected STATE and late errors were retried");
});
