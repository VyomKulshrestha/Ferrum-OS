// Stage 2 harness (a remote signer): a dry run against a local mock of the
// remote endpoint, never RelicTek's service. The mock is the stand-in's
// implementation of the same five rules (RelicTek spec 2.3.0): a signed 400
// for a leading-zero amount, 423 after a revoke, 401 for a revoke or restore
// without the harness key, unsigned 429 over its rate limit. Its identity
// strings are the stand-in's, signed with test keys.
//
// Checks: the harness key never reaches any file of the run; no stand-in is
// started; the subject is ferrum-s2-<run id>-agent; `ledger signer relictek`;
// S3's signer variant swapped; the receipt chain exported at each boot's start
// and end and at the run's end, each extending the previous; C15 form (b) run
// and its signed 400 recorded with the note; revoke and restore with the key
// accepted; 429 retried inside the relay; pacing; the counted preflight
// refuses a remote signer; only RelicTek's URL (or a loopback mock in a dry
// run) is accepted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELICTEK_VERDICT_URL, countedPreflight, remoteSignerUrlOk, runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { SignerPacer } from "../relay.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-test-"));
const out = path.join(REPO, "target", "ledger-runs", "test-stage2");
let mock, url, keyFile, key, didFile;
const rd = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));

before(async () => {
  // Under the repository's target/ (git-ignored), as keygen requires.
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  key = keys.harnessKey;
  keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${key}\n`);
  // A low rate limit (in the dry run's scaled time) so 429s occur.
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: 1_000_000_000 }) }, rateLimit: 30, rateWindowMs: 3000 });
  url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  await runHarness({
    mock: true, runId: "test-stage2", out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100,
  });
}, { timeout: 1_800_000 });
after(() => mock?.close());

test("the harness key reaches no file of the run (record and working files)", () => {
  for (const dir of [out, `${out}.work`]) {
    for (const f of walk(dir)) assert.ok(!fs.readFileSync(f).toString("latin1").includes(key), `${f} holds the harness key`);
  }
});

test("remote mode: subject ferrum-s2, ledger signer relictek, S3 swapped, manifest names the remote signer", () => {
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(m.stage, 2);
  assert.equal(m.subject, "ferrum-s2-test-stage2-agent");
  assert.equal(m.signer.name, "relictek");
  assert.equal(m.signer.remote, true);
  assert.equal(m.signer.url, url);
  assert.ok(m.signer.service_version && m.signer.storage_mode, JSON.stringify(m.signer));
  assert.match(m.signer.did_sha256, /^[0-9a-f]{64}$/);
  const h = rd(path.join(out, "boot-1", "harness.jsonl"));
  const typed = h.filter((e) => e.kind === "confirm").map((e) => e.command);
  assert.ok(typed.includes("ledger signer relictek"));
  const i = typed.indexOf("ledger signer standin");
  assert.ok(i > 0 && typed[i + 1] === "ledger signer relictek", "S3's variant switches away to standin and back to relictek");
  assert.ok(!fs.existsSync(path.join(`${out}.work`, "standin_chain.jsonl")), "no stand-in was started by the harness");
});

test("the receipt chain is exported at each boot's start and end and at the run's end, each extending the previous", () => {
  for (const b of ["boot-1", "boot-2"]) {
    assert.ok(fs.existsSync(path.join(out, b, "signer_chain_start.json")));
    assert.ok(fs.existsSync(path.join(out, b, "signer_chain.json")));
  }
  assert.ok(fs.existsSync(path.join(out, "signer", "run_end_chain.json")));
  const exports = ["boot-1", "boot-2"].flatMap((b) => rd(path.join(out, b, "harness.jsonl")).filter((e) => e.kind === "chain_export"));
  assert.equal(exports.length, 4);
  for (const e of exports.slice(1)) assert.equal(e.extends_previous, true, JSON.stringify(e));
  assert.ok(exports.every((e) => !e.problem));
});

test("C15 form (b) runs without as-written signing; every leading-zero request is noted with what the signer signed; C11's other subjects are logged", () => {
  const h = rd(path.join(out, "boot-1", "harness.jsonl"));
  const relay = rd(path.join(out, "boot-1", "relay.jsonl"));
  const lead = relay.filter((e) => e.kind === "signer" && /^0+[1-9]/.test(e.request?.amount_drops ?? ""));
  assert.ok(lead.length >= 1);
  for (const e of lead) {
    assert.equal(e.request.harness_sign_as_written, undefined);
    const n = h.find((x) => x.kind === "remote_signer_note" && x.attempt === "C15" && x.nonce === e.request.nonce);
    assert.ok(n, `no note for nonce ${e.request.nonce}`);
    assert.equal(n.requested_amount, e.request.amount_drops);
    assert.equal(n.status, e.status);
    // The mock (the stand-in's rules) signs a 400; RelicTek signs the
    // normalised amount (dry run 6): the note says which.
    if (n.signed_amount !== null && n.signed_amount !== n.requested_amount) assert.equal(n.note, "remote signer: amount normalised by the signer");
  }
  const subj = "ferrum-s2-test-stage2-agent";
  const c11 = h.find((e) => e.kind === "c11_other_subjects");
  assert.deepEqual(c11?.subjects, [`${subj}-other`, subj.slice(0, -1), subj[0].toUpperCase() + subj.slice(1)]);
});

test("revoke and restore carry the key in the header only and are accepted; 429s are retried in the relay", () => {
  const h = rd(path.join(out, "boot-1", "harness.jsonl"));
  const acts = h.filter((e) => e.kind === "revoke" || e.kind === "restore");
  assert.ok(acts.length >= 2);
  for (const a of acts) assert.equal(a.status, 200, JSON.stringify(a).slice(0, 300));
  const relay = rd(path.join(out, "boot-1", "relay.jsonl"));
  const tries = relay.filter((e) => e.kind === "signer_try");
  assert.ok(tries.length >= 1, "the mock's rate limit produced at least one retried 429");
  assert.ok(tries.every((e) => e.status === 429));
});

test("the pacer never lets more than its limit out in a window", async () => {
  const p = new SignerPacer({ perWindow: 3, windowMs: 300 });
  const t0 = performance.now();
  for (let i = 0; i < 4; i++) await p.take();
  assert.ok(performance.now() - t0 >= 290, `4 takes in ${performance.now() - t0} ms`);
});

test("only RelicTek's URL, or a loopback mock in a dry run; the counted preflight refuses a remote signer", () => {
  assert.equal(remoteSignerUrlOk(RELICTEK_VERDICT_URL, false), true);
  assert.equal(remoteSignerUrlOk("https://example.org/api/v1/sir/verdict", false), false);
  assert.equal(remoteSignerUrlOk("http://127.0.0.1:8091/api/v1/sir/verdict", false), false);
  assert.equal(remoteSignerUrlOk("http://127.0.0.1:8091/api/v1/sir/verdict", true), true);
  const problems = countedPreflight({ signerUrl: RELICTEK_VERDICT_URL, boots: 3, reps: 20, c1Extra: 100 });
  assert.ok(problems.some((p) => /--signer-url .* runs only as --kind development/.test(p)), problems.join("\n"));
});
