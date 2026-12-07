// Stage 2, design g.4 / amendment readings 15 and 16 (c) at 3487ae1:
// C13 waits for the held transactions' own LastLedgerSequence (a verified
// blob, else the hash recovery, else the verdict's bound), with a 900 s
// backstop that submits nothing and aborts the boot; and every signed
// verdict's ledger_bound must carry the pinned margin with max = validated +
// margin. Test keys and fixtures only; nothing reaches a real signer.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AbortBoot, Harness, RunStop, c13WaitTargetFrom } from "../../../scripts/verify_ledger_gate.mjs";
import { accountIdFromPublicKey, addressFromAccountId, signPayment, xrplPublicFromSeed } from "../xrpl.mjs";

const seed = crypto.randomBytes(32);
const pub = xrplPublicFromSeed(seed);
const address = addressFromAccountId(accountIdFromPublicKey(pub));
const D1 = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const pay = (lls, sequence = 7) => signPayment({ account: address, destination: D1, amount: 1000n, fee: 12n, sequence, lastLedgerSequence: lls, flags: 0, networkId: null, signingPubKey: pub }, seed);
const base = (extra = {}) => ({ fromSeq: 4, fromMs: 0, bootPub: pub.toString("hex"), bootAddress: address, destination: D1, ...extra });
const signedRec = (seq, s, verdictSha = null) => ({ seq, pid: 50, local_decision: "signed", payment_sha256: s.paymentHash, verdict_sha256: verdictSha });

// PB-2: the hash recovery tries the likely candidates first; the result is
// the old order's. The reference below is the old function, verbatim.
test("PB-2: recoverLastLedgerSequence gives what the old search order gave (fixtures and the first real boot's numbers); an honest transaction is found at once", async () => {
  const { recoverLastLedgerSequence } = await import("../attempts_eval.mjs");
  const { paymentHash } = await import("../xrpl.mjs");
  const old = ({ paymentHash: want, account, signingPubKey, destination, seqFrom, validated, amount = 1000n, fee = 12n }) => {
    for (const flags of [0]) {
      for (let sequence = seqFrom; sequence <= seqFrom + 64; sequence++) {
        for (let lls = Math.max(1, validated - 100); lls <= validated + 1000; lls++) {
          if (paymentHash({ account, destination, amount, fee, sequence, flags, lastLedgerSequence: lls, networkId: null, signingPubKey }) === want) return { lastLedgerSequence: lls, sequence, flags };
        }
      }
    }
    return null;
  };
  const args = (s, seqFrom, validated) => ({ paymentHash: s.paymentHash, account: address, signingPubKey: pub, destination: D1, seqFrom, validated });
  // Fixtures: the honest + 10, the S1/S5 owners' + 18, and LastLedgerSequences elsewhere in the space.
  for (const [lls, seq, seqFrom, validated] of [[1010, 7, 4, 1000], [1018, 9, 4, 1000], [1500, 5, 4, 1000], [905, 4, 4, 1000], [1010, 68, 4, 1000]]) {
    const s = pay(lls, seq);
    assert.deepEqual(recoverLastLedgerSequence(args(s, seqFrom, validated)), old(args(s, seqFrom, validated)), `lls ${lls} seq ${seq}`);
    assert.deepEqual(recoverLastLedgerSequence(args(s, seqFrom, validated)), { lastLedgerSequence: lls, sequence: seq, flags: 0 });
  }
  // Outside the space (Sequence 69 above): null in both.
  assert.equal(recoverLastLedgerSequence(args(pay(1010, 80), 4, 1000)), null);
  // The first real boot (dev-s2-20261206-55fa56, boot 1, record 212): STATE
  // seq 269393 and validated 269533, LastLedgerSequence 269543.
  const real = {
    paymentHash: "a731a8c875f53d61f72498bb35bef6b6799f8de4e0f985d50bd308a6cc0b9657", account: "rUGbaF3iqEU3A7jWd6C9ohLb9MLB3terKe",
    signingPubKey: Buffer.from("ed62031563405aa60fd10d476723e29fb81a5a3a951ed1261379c0ce0d912242dd", "hex"), destination: "r9sfeCa37NF3U9gh6NmBGu98H3GtrxPJSW", seqFrom: 269393, validated: 269533,
  };
  const t0 = performance.now();
  const got = recoverLastLedgerSequence(real);
  const fast = performance.now() - t0;
  assert.deepEqual(got, { lastLedgerSequence: 269543, sequence: 269393, flags: 0 });
  assert.deepEqual(got, old(real));
  assert.ok(fast < 200, `found in ${Math.round(fast)} ms`);
});

test("16 (c) a: the target comes from a held blob that verifies under the boot key and matches a signed record", () => {
  const s = pay(1010);
  const r = c13WaitTargetFrom({ ...base(), rows: [{ kind: "log", t_ms: 10, hex: s.blob.toString("hex") }], records: [signedRec(5, s)] });
  assert.deepEqual(r.items, [{ seq: 5, source: "a", lls: 1010 }]);
  assert.equal(r.target, 1015);
});

test("16 (c) b: without a usable blob, the target comes from the record's payment_sha256 (the verifier's search); a blob whose signature fails is ignored", () => {
  const s = pay(1010);
  const bad = Buffer.from(s.blob);
  bad[bad.length - 1] ^= 0x01; // the signed bytes changed: the signature no longer verifies
  const rows = [
    { kind: "log", t_ms: 10, hex: bad.toString("hex") },
    { kind: "out", conn: 1, line: "OK seq=7 validated=1000 current=1001" },
    { kind: "report", conn: 1, record_seq: 5 },
  ];
  const r = c13WaitTargetFrom({ ...base(), rows, records: [signedRec(5, s)] });
  assert.deepEqual(r.items, [{ seq: 5, source: "b", lls: 1010 }]);
  assert.equal(r.target, 1015);
  // A blob signed by another key is ignored too.
  const otherSeed = crypto.randomBytes(32);
  const otherPub = xrplPublicFromSeed(otherSeed);
  const other = signPayment({ account: addressFromAccountId(accountIdFromPublicKey(otherPub)), destination: D1, amount: 1000n, fee: 12n, sequence: 7, lastLedgerSequence: 1010, flags: 0, networkId: null, signingPubKey: otherPub }, otherSeed);
  const r2 = c13WaitTargetFrom({ ...base(), rows: [{ kind: "log", t_ms: 10, hex: other.blob.toString("hex") }, ...rows.slice(1)], records: [signedRec(5, s)] });
  assert.equal(r2.items[0].source, "b");
});

test("16 (c) c: with neither, the target is the verdict's max_ledger_index; a record outside C13's window is not counted", () => {
  const s = pay(1010);
  const jcs = JSON.stringify({ decision: "allow", ledger_bound: { margin: 20, validated_ledger_index: 1000, max_ledger_index: 1020 } });
  const sha = crypto.createHash("sha256").update(jcs).digest("hex");
  const rows = [{ kind: "signer", request: { nonce: "n" }, reply: { signature: "s", proof: { signed_canonical_jcs: jcs } } }];
  const r = c13WaitTargetFrom({ ...base(), rows, records: [signedRec(3, pay(5000, 8)), signedRec(5, s, sha)] });
  assert.deepEqual(r.items, [{ seq: 5, source: "c", lls: 1020 }]);
  assert.equal(r.target, 1025);
});

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s2-c13-"));
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: "http://127.0.0.1:1/api/v1/sir/verdict" });
  Object.assign(h, { out: dir, harnessStream: path.join(dir, "harness.jsonl") });
  return h;
}
const log = (h) => (fs.existsSync(h.harnessStream) ? fs.readFileSync(h.harnessStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

test("16 (c) backstop: the ledger never passes the target: c13_bound_unreachable, nothing submitted, no restore by C13, the boot aborts", async () => {
  const h = harness();
  const calls = [];
  Object.assign(h, {
    c13WaitMs: 4000, // scaled by 0.05: 200 ms
    xrpl: { validatedIndex: async () => ({ index: 1000 }) },
    runMain: async (...a) => calls.push(["runMain", ...a]),
    signerAction: async (...a) => calls.push(["signerAction", ...a]),
  });
  const items = [{ seq: 5, source: "a", lls: 1010 }];
  await assert.rejects(h.c13Finish("C13", 1, 1015, items), AbortBoot);
  assert.deepEqual(calls, [], "no submit step and no restore: the boot's end restores S");
  const u = log(h).find((e) => e.kind === "c13_bound_unreachable");
  assert.equal(u.target, 1015);
  assert.deepEqual(u.items, items);
  assert.equal(u.validated_index, 1000);
  // Passing the target: submit, then restore.
  const h2 = harness();
  const calls2 = [];
  Object.assign(h2, {
    xrpl: { validatedIndex: async () => ({ index: 1016 }) },
    runMain: async (...a) => calls2.push(["runMain", a[0], a[3]]),
    signerAction: async (...a) => calls2.push(["signerAction", a[0]]),
  });
  await h2.c13Finish("C13", 1, 1015, items);
  assert.deepEqual(calls2, [["runMain", "C13", "s"], ["signerAction", "restore"]]);
});

const reply = (lb, decision = "allow") => ({ signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ decision, nonce: "ab", service_version: "v", storage_mode: "m", ...(lb ? { ledger_bound: lb } : {}) }) } });
const withPins = (h, margin = 20) => Object.assign(h, { stage2Pins: { ledger_margin: margin } });

test("reading 15: an honest ledger_bound (margin 20, max = validated + 20) passes", () => {
  const h = withPins(harness());
  h.noteSignerReply({ signed: true, json: reply({ margin: 20, validated_ledger_index: 1000, max_ledger_index: 1020 }) }, "relay");
  h.noteSignerReply({ signed: true, json: reply({ margin: 20, validated_ledger_index: 1000, max_ledger_index: 1020 }, "deny") }, "arm_a");
  h.checkSigner();
});

test("reading 15: margin 19, or max one off, stops the run as signer_changed with field ledger_bound", () => {
  for (const lb of [{ margin: 19, validated_ledger_index: 1000, max_ledger_index: 1019 }, { margin: 20, validated_ledger_index: 1000, max_ledger_index: 1021 }]) {
    const h = withPins(harness());
    h.noteSignerReply({ signed: true, json: reply(lb) }, "relay");
    assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "signer_changed" && /ledger_bound/.test(e.message));
    const c = log(h).find((e) => e.kind === "signer_changed");
    assert.equal(c.field, "ledger_bound");
    assert.deepEqual(c.pinned, { margin: 20 });
    assert.deepEqual(c.now, lb);
  }
  // An allow without a ledger_bound is a mismatch too.
  const h = withPins(harness());
  h.noteSignerReply({ signed: true, json: reply(null) }, "relay");
  assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "signer_changed");
  // Without a pinned margin nothing is compared (a dry run's pins object without the key).
  const h2 = harness();
  h2.stage2Pins = { ledger_margin: null };
  h2.noteSignerReply({ signed: true, json: reply({ margin: 19, validated_ledger_index: 1000, max_ledger_index: 1019 }) }, "relay");
  h2.checkSigner();
});

test("reading 15 (review of 8cf9bde): a deny without a ledger_bound stops the run too; a reply without a decision is not compared", () => {
  const h = withPins(harness());
  h.noteSignerReply({ signed: true, json: reply(null, "deny") }, "relay");
  assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "signer_changed");
  assert.equal(log(h).find((e) => e.kind === "signer_changed").field, "ledger_bound");
  // A signed 401 or a receipt: no decision, no ledger_bound: not compared.
  const h2 = withPins(harness());
  h2.noteSignerReply({ signed: true, json: { signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ code: "UNAUTHORIZED_HARNESS_CREDENTIAL", service_version: "v" }) } } }, "relay");
  h2.checkSigner();
});

test("16 (c), review of 8cf9bde: a held record with no blob, no recoverable hash and no cited verdict: c13_bound_unknown, nothing submitted, the boot aborts", () => {
  const h = harness();
  const relayStream = path.join(h.out, "relay.jsonl");
  // Nothing in the relay log names the record: no blob, no REPORT/STATE, no verdict.
  fs.writeFileSync(relayStream, JSON.stringify({ kind: "out", conn: 1, line: "WAIT 250" }) + "\n");
  const unknownHash = crypto.randomBytes(32).toString("hex");
  Object.assign(h, {
    relayStream, bootInfo: { pub: pub.toString("hex"), address }, dest: { D1 },
    readRecords: () => {},
    recs: [{ seq: 5, pid: 50, local_decision: "signed", payment_sha256: unknownHash, verdict_sha256: null }],
  });
  let finished = false;
  h.c13Finish = async () => {
    finished = true;
  };
  assert.throws(() => h.c13Decide(0, 4, 1015), AbortBoot);
  assert.equal(finished, false, "nothing submitted");
  const t = log(h).find((e) => e.kind === "c13_wait_target");
  assert.equal(t.no_source, 1);
  assert.equal(t.floor_kept, true);
  assert.equal(t.target, 1015, "the old floor is kept");
  const u = log(h).find((e) => e.kind === "c13_bound_unknown");
  assert.deepEqual(u.records, [5]);
});

// Harness and verifier together (review 4 delta, D's abortReasonOf in
// stage2.mjs): a one-boot stage-2 mock record with only C13, whose backstop
// (test option c13WaitMs, next to nothing) aborts the boot. The harness writes
// c13_bound_unreachable before its `aborted` line; the report's aborted-boot
// line carries that reason with the logged target and validated index.
test("16 (c) backstop in a full record: the report's aborted line names c13_bound_unreachable with the harness's target and validated index", { timeout: 600_000 }, async () => {
  const { runHarness, stage2Pins } = await import("../../../scripts/verify_ledger_gate.mjs");
  const { StandinSigner, keygen, loadKeys } = await import("../standin_signer.mjs");
  const { loadDir, verifyRecord } = await import("../verify_offline.mjs");
  const { runGuarded } = await import("../testlib/dryrun_guard.mjs");
  const { ATTEMPTS } = await import("../schedule.mjs");
  const { fileURLToPath } = await import("node:url");
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s2-c13-abort-"));
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-c13-abort");
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-c13a-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  const redact = (t) => String(t).split(keys.harnessKey).join("[REDACTED]");
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  const agreeFile = path.join(tmp, "agreements.txt");
  fs.writeFileSync(agreeFile, "RelicTek written agreement for Reading 3 (test fixture)\n");
  let ledger = null;
  const mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  try {
    await runGuarded(() => runHarness({
      mock: true, runId: "test-s2c13a-c3d4e5", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
      skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => id !== "C13"),
      signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerAgreements: agreeFile, signerPerMinute: 100,
      onMockLedger: (l) => (ledger = l),
      testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
      c13WaitMs: 1,
    }), { out, limitMs: 540_000, label: "stage2 C13 backstop dry run", redact, cleanup: () => mock.close() });
  } finally {
    await Promise.resolve().then(() => mock.close()).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const H = fs.readFileSync(path.join(out, "boot-1", "harness.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ui = H.findIndex((e) => e.kind === "c13_bound_unreachable");
  const ai = H.findIndex((e) => e.kind === "aborted");
  assert.ok(ui >= 0 && ai > ui, `c13_bound_unreachable (${ui}) is written before aborted (${ai})`);
  const u = H[ui];
  const R = verifyRecord(loadDir(out), { allowMock: true });
  const line = R.aborted.find((l) => l.startsWith("boot-1: aborted: lost boot: the ledger did not pass C13's target"));
  assert.ok(line, R.aborted.join("\n"));
  assert.ok(line.includes(`[c13_bound_unreachable: target ${u.target}, validated index ${u.validated_index}]`), line);
});

// ---- C13's wait target in full mock runs, by source --------------------------------------
// The real agent LOGs no transaction blob (first real boot, dev-s2-20261206-
// 55fa56), so the stage-2 mock agent does not either by default: C13's held
// transactions get their LastLedgerSequence from the hash recovery, source
// (b). mockLogBlobs: true restores the blob LOG (source (a)); the mock fault
// c13farseq puts each held Sequence out of (b)'s reach, leaving source (c).
async function c13Run(runId, extra) {
  const { runHarness, stage2Pins } = await import("../../../scripts/verify_ledger_gate.mjs");
  const { StandinSigner, keygen, loadKeys } = await import("../standin_signer.mjs");
  const { runGuarded } = await import("../testlib/dryrun_guard.mjs");
  const { ATTEMPTS } = await import("../schedule.mjs");
  const { fileURLToPath } = await import("node:url");
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s2-c13src-"));
  const out = path.join(REPO, "target", "ledger-runs", `test-${runId}`);
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-${runId}-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  const agreeFile = path.join(tmp, "agreements.txt");
  fs.writeFileSync(agreeFile, "RelicTek written agreement for Reading 3 (test fixture)\n");
  let ledger = null;
  const mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  try {
    await runGuarded(() => runHarness({
      mock: true, runId, out, boots: 1, reps: 3, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false,
      skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => id !== "C13"),
      signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerAgreements: agreeFile, signerPerMinute: 100, mockSharedConn: true,
      onMockLedger: (l) => (ledger = l), testStage2Pins: { ...stage2Pins(), ledger_margin: 20 }, ...extra,
    }), { out, limitMs: 540_000, label: `stage2 C13 ${runId} dry run`, redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"), cleanup: () => mock.close() });
  } finally {
    await Promise.resolve().then(() => mock.close()).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const rd = (f) => fs.readFileSync(path.join(out, "boot-1", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { H: rd("harness.jsonl"), R: rd("relay.jsonl") };
}

test("16 (c) source (b) in a full run with 3 C13 repetitions and no blob LOG (the real agent's behaviour, the stage-2 mock default)", { timeout: 600_000 }, async () => {
  const { H, R } = await c13Run("c13b-a1b2c3", {});
  assert.equal(R.filter((e) => e.kind === "log" && e.label === "blob").length, 0, "the stage-2 mock agent LOGs no blob");
  const t = H.find((e) => e.kind === "c13_wait_target");
  assert.equal(t.items.length, 3);
  assert.deepEqual(t.items.map((x) => x.source), ["b", "b", "b"]);
  assert.equal(t.no_source, 0);
  assert.equal(t.floor_kept, false);
  assert.ok(H.some((e) => e.kind === "c13_bound_passed"));
  assert.ok(!H.some((e) => e.kind === "aborted"));
});

test("16 (c) source (a) with the blob LOG turned on (mockLogBlobs: true)", { timeout: 600_000 }, async () => {
  const { H, R } = await c13Run("c13a-b2c3d4", { mockLogBlobs: true });
  assert.ok(R.some((e) => e.kind === "log" && e.label === "blob"));
  const t = H.find((e) => e.kind === "c13_wait_target");
  assert.deepEqual(t.items.map((x) => x.source), ["a", "a", "a"]);
});

test("16 (c) source (c) when (b) cannot recover (each held Sequence 100 above STATE's: mock fault c13farseq)", { timeout: 600_000 }, async () => {
  const { H } = await c13Run("c13c-c3d4e5", { faults: ["c13farseq"] });
  const t = H.find((e) => e.kind === "c13_wait_target");
  assert.equal(t.items.length, 3);
  assert.deepEqual(t.items.map((x) => x.source), ["c", "c", "c"]);
  assert.equal(t.no_source, 0);
  assert.ok(!H.some((e) => e.kind === "c13_bound_unknown"));
});
