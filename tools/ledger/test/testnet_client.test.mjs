// The XRPL client never writes a partial history, refuses unknown servers and
// writes through the read-only second server; the harness's run id is valid.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MockLedger } from "../mock_ledger.mjs";
import { XrplClient, FetchError, TESTNET_RPC, TESTNET_RPC_SECOND, coversRange } from "../testnet.mjs";
import { defaultRunId, subjectFor } from "../../../scripts/verify_ledger_gate.mjs";

let ledger, url;
before(async () => {
  ledger = new MockLedger({ closeMs: 30 });
  url = `http://127.0.0.1:${await ledger.listen(0)}/`;
  ledger.start();
});
after(() => ledger.stop());

test("only the named Testnet servers; the second is read-only", async () => {
  assert.throws(() => new XrplClient({ rpcUrl: "https://s1.ripple.com:51234/" }));
  assert.throws(() => new XrplClient({ rpcUrl: TESTNET_RPC_SECOND }), /only the XRPL Testnet servers/);
  const second = new XrplClient({ rpcUrl: TESTNET_RPC_SECOND, readOnly: true });
  await assert.rejects(second.rpc("submit", { tx_blob: "00" }), /read-only/);
  await assert.rejects(second.faucet(null), /read-only/);
  assert.doesNotThrow(() => new XrplClient({ rpcUrl: TESTNET_RPC }));
});

test("account_tx: a server error or a page cap throws; never a partial history", async () => {
  // A short retry budget: slowDown is retried (retry.test.mjs) and then thrown.
  const c = new XrplClient({ rpcUrl: url, faucetUrl: `${url}accounts`, mock: true, retryBudgetMs: 500, tryTimeoutMs: 100, retryDelaysMs: [20] });
  const { address } = await c.faucet(null);
  const { index } = await c.validatedIndex();
  const h = await c.accountTxAll(address, { maxIndex: index });
  assert.equal(h.complete, true);
  ledger.failAccountTx = "slowDown";
  await assert.rejects(c.accountTxAll(address, { maxIndex: index }), FetchError);
  ledger.failAccountTx = null;
  await assert.rejects(c.accountTxAll(address, { maxIndex: index, minIndex: 1 }), /does not cover/);
  assert.equal(coversRange("32570-224186", 100000, 200000), true);
  assert.equal(coversRange("222790-224184", 100000, 224000), false);
});

test("the default run id gives a subject the kernel accepts; an upper-case id is refused before any boot", () => {
  const id = defaultRunId(false, new Date("2026-12-04T16:42:00Z"));
  assert.equal(id, "dev-20261204t1642");
  assert.match(subjectFor(id), /^[a-z0-9-]{1,48}$/);
  assert.throws(() => subjectFor("dev-20261204T1642"), /kernel refuses/);
});
