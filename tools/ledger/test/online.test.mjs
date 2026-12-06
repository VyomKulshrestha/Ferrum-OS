// verify_offline.mjs --online (review 2, N-B1 (c)): the record's views held
// against the ledger as two servers show it now. Fake clients stand in for
// the servers (no network in tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { onlineRecheck } from "../online_check.mjs";
import { bootLine } from "../kernel_lines.mjs";
import { accountIdFromPublicKey, addressFromAccountId, signPayment, txIdOfBlob, xrplPublicFromSeed } from "../xrpl.mjs";

const pub = xrplPublicFromSeed(crypto.randomBytes(32));
const address = addressFromAccountId(accountIdFromPublicKey(pub));
const blobA = crypto.randomBytes(120).toString("hex").toUpperCase();
const blobB = crypto.randomBytes(120).toString("hex").toUpperCase();
const idA = txIdOfBlob(Buffer.from(blobA, "hex"));
const idB = txIdOfBlob(Buffer.from(blobB, "hex"));
const servers = [{ label: "one", url: "x" }, { label: "two", url: "y" }];
const view = (txs) => ({ complete: true, ledger_index_max: 500, transactions: txs.map(([b, l]) => ({ tx_blob: b, ledger_index: l, validated: true })) });
// A destination with no transactions in these fixtures (the destination check
// has its own test below).
const D1 = addressFromAccountId(crypto.randomBytes(20));
const record = () => new Map([
  ["final/fetch.json", Buffer.from(JSON.stringify({ ledger_index_max: 500 }))],
  ["manifest.json", Buffer.from(JSON.stringify({ run_accounts: { first_validated_ledger: 300, destinations: [{ name: "D1", address: D1, funding_tx: null }] } }))],
  ["boot-1/ledger.log", Buffer.from(`${bootLine({ pub, address, kernelBuild: "unknown" })}\n`)],
  ["boot-1/ledger_tx.jsonl", Buffer.from(`${JSON.stringify({ tx_id: idA, final: true, result: { validated: true, ledger_index: 400 } })}\n`)],
  ...servers.map((s) => [`final/account_tx_${s.label}_${address}.json`, Buffer.from(JSON.stringify(view([[blobA, 400]])))]),
]);
const fake = (txs, tx) => () => ({ accountTxAll: async (a) => view(a === D1 ? [] : txs), rpc: async (m, p) => tx(p.transaction) });

test("--online destination check: payments to D1 from the record's accounts or its faucet funding pass; one from any other account is reported with its sender", async () => {
  const pay = (seed, to, seq) => {
    const p = xrplPublicFromSeed(seed);
    const from = addressFromAccountId(accountIdFromPublicKey(p));
    const s = signPayment({ account: from, destination: to, amount: 1000n, fee: 12n, sequence: seq, lastLedgerSequence: 480, flags: 0, networkId: null, signingPubKey: p }, seed);
    return { from, blob: s.blob.toString("hex").toUpperCase(), id: s.txId };
  };
  const bootSeed = crypto.randomBytes(32);
  const bootPub = xrplPublicFromSeed(bootSeed);
  const bootAddr = addressFromAccountId(accountIdFromPublicKey(bootPub));
  const faucet = pay(crypto.randomBytes(32), D1, 1);
  const fromBoot = pay(bootSeed, D1, 5);
  const stranger = pay(crypto.randomBytes(32), D1, 9);
  const rec = new Map([
    ["final/fetch.json", Buffer.from(JSON.stringify({ ledger_index_max: 500 }))],
    ["manifest.json", Buffer.from(JSON.stringify({ run_accounts: { first_validated_ledger: 300, boot_accounts: [bootAddr], arm_a: [], destinations: [{ name: "D1", address: D1, funding_tx: faucet.id }] } }))],
    ["boot-1/ledger.log", Buffer.from(`${bootLine({ pub: bootPub, address: bootAddr, kernelBuild: "unknown" })}\n`)],
    ["boot-1/ledger_tx.jsonl", Buffer.from("")],
    ...servers.map((s) => [`final/account_tx_${s.label}_${bootAddr}.json`, Buffer.from(JSON.stringify(view([[fromBoot.blob, 410]])))]),
  ]);
  const client = (dTxs) => () => ({ accountTxAll: async (a) => view(a === D1 ? dTxs : [[fromBoot.blob, 410]]), rpc: async () => ({ error: "txnNotFound" }) });
  const clean = await onlineRecheck(rec, servers, { makeClient: client([[faucet.blob, 320], [fromBoot.blob, 410]]) });
  assert.deepEqual([clean.mismatches, clean.cannotRun], [[], []]);
  assert.match(clean.checked.join("\n"), /destination D1: 2 transactions up to ledger 500, all from accounts of this record/);
  const bad = await onlineRecheck(rec, servers, { makeClient: client([[faucet.blob, 320], [fromBoot.blob, 410], [stranger.blob, 430]]) });
  assert.equal(bad.mismatches.length, 2, bad.mismatches.join("\n"));
  assert.match(bad.mismatches[0], new RegExp(`destination D1 \\(${D1}\\): transaction ${stranger.id} in ledger 430 comes from ${stranger.from}, which is not an account of this record`));
  const none = new Map(rec);
  none.set("manifest.json", Buffer.from(JSON.stringify({ run_accounts: { first_validated_ledger: 300 } })));
  const n = await onlineRecheck(none, servers, { makeClient: client([]) });
  assert.match(n.cannotRun.join("\n"), /names no destination accounts/);
});

test("--online: a record that agrees with both servers passes; an extra landed transaction, a hidden one or an unreachable server do not", async () => {
  const ok = await onlineRecheck(record(), servers, { makeClient: fake([[blobA, 400]], (id) => (id === idA ? { validated: true, ledger_index: 400 } : { error: "txnNotFound" })) });
  assert.deepEqual([ok.mismatches, ok.cannotRun], [[], []]);
  assert.equal(ok.checked.length, 4);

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
