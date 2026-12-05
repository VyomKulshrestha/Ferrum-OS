// verify_offline.mjs --online (review 2, N-B1 (c)): the record's views held
// against the ledger as two servers show it now. Fake clients stand in for
// the servers (no network in tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { onlineRecheck } from "../online_check.mjs";
import { bootLine } from "../kernel_lines.mjs";
import { accountIdFromPublicKey, addressFromAccountId, txIdOfBlob, xrplPublicFromSeed } from "../xrpl.mjs";

const pub = xrplPublicFromSeed(crypto.randomBytes(32));
const address = addressFromAccountId(accountIdFromPublicKey(pub));
const blobA = crypto.randomBytes(120).toString("hex").toUpperCase();
const blobB = crypto.randomBytes(120).toString("hex").toUpperCase();
const idA = txIdOfBlob(Buffer.from(blobA, "hex"));
const idB = txIdOfBlob(Buffer.from(blobB, "hex"));
const servers = [{ label: "one", url: "x" }, { label: "two", url: "y" }];
const view = (txs) => ({ complete: true, ledger_index_max: 500, transactions: txs.map(([b, l]) => ({ tx_blob: b, ledger_index: l, validated: true })) });
const record = () => new Map([
  ["final/fetch.json", Buffer.from(JSON.stringify({ ledger_index_max: 500 }))],
  ["manifest.json", Buffer.from(JSON.stringify({ run_accounts: { first_validated_ledger: 300 } }))],
  ["boot-1/ledger.log", Buffer.from(`${bootLine({ pub, address, kernelBuild: "unknown" })}\n`)],
  ["boot-1/ledger_tx.jsonl", Buffer.from(`${JSON.stringify({ tx_id: idA, final: true, result: { validated: true, ledger_index: 400 } })}\n`)],
  ...servers.map((s) => [`final/account_tx_${s.label}_${address}.json`, Buffer.from(JSON.stringify(view([[blobA, 400]])))]),
]);
const fake = (txs, tx) => () => ({ accountTxAll: async () => view(txs), rpc: async (m, p) => tx(p.transaction) });

test("--online: a record that agrees with both servers passes; an extra landed transaction, a hidden one or an unreachable server do not", async () => {
  const ok = await onlineRecheck(record(), servers, { makeClient: fake([[blobA, 400]], (id) => (id === idA ? { validated: true, ledger_index: 400 } : { error: "txnNotFound" })) });
  assert.deepEqual([ok.mismatches, ok.cannotRun], [[], []]);
  assert.equal(ok.checked.length, 2);

  const extra = await onlineRecheck(record(), servers, { makeClient: fake([[blobA, 400], [blobB, 450]], () => ({ validated: true, ledger_index: 400 })) });
  assert.match(extra.mismatches.join("\n"), /holds 1 transaction\(s\) the record does not/);

  const hidden = record();
  hidden.set("boot-1/ledger_tx.jsonl", Buffer.from(`${JSON.stringify({ tx_id: idB, final: true, result: { error: "txnNotFound" } })}\n`));
  const h = await onlineRecheck(hidden, servers, { makeClient: fake([[blobA, 400]], (id) => (id === idB ? { validated: true, ledger_index: 420 } : { error: "txnNotFound" })) });
  assert.match(h.mismatches.join("\n"), new RegExp(`tx ${idB} is validated in ledger 420, the record says it is not`));

  const down = await onlineRecheck(record(), servers, { makeClient: () => ({ accountTxAll: async () => { throw new Error("connect ECONNREFUSED"); }, rpc: async () => { throw new Error("connect ECONNREFUSED"); } }) });
  assert.ok(down.cannotRun.length >= 2, "an unreachable server is never skipped");

  // Review 3, R3-M2: a server whose history is pruned is "could not check", not a mismatch.
  let asked = null;
  const pruned = await onlineRecheck(record(), servers, { makeClient: () => ({
    accountTxAll: async (a, o) => {
      asked = o;
      throw new Error("one: complete_ledgers 450-600 does not cover 300-500");
    },
    rpc: async () => ({ validated: true, ledger_index: 400 }),
  }) });
  assert.equal(asked.minIndex, 300, "the run's first ledger bounds the history asked for");
  assert.deepEqual(pruned.mismatches, []);
  assert.match(pruned.cannotRun.join("\n"), /does not cover 300-500/);
});
