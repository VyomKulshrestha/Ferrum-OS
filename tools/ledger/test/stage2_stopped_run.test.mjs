// Stage 2, amendment reading 15 (review of 93817f2, H2-3): a run stopped by
// `signer_changed` is sealed as a record: the run-end export is attempted,
// the key scan runs, manifest.json carries `stopped` = { reason, at, boot },
// SHA256SUMS is written, and nothing is written into the folder after it.
// A dry run against the stand-in's mock of the remote endpoint; the stop is
// forced by a test-only pinned identity the mock does not sign.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RunStop, runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { loadDir, sumsFor } from "../verify_offline.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-stopped-"));
const RUN_ID = "test-s2stop-d4e5f6";
const out = path.join(REPO, "target", "ledger-runs", "test-stage2-stopped");
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
let mock, key, err = null;

before(async () => {
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-stop-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  key = keys.harnessKey;
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${key}\n`);
  // The mock signer reads the dry run's own mock ledger (no fixed 1e9 index).
  let ledger = null;
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, normaliseAmounts: true });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  try {
    // The run stops at boot 1's first signed relay verdict: 600 s is ample;
    // a hang past it prints the log tails (testlib/dryrun_guard.mjs).
    await runGuarded(() => runHarness({
      mock: true, runId: RUN_ID, out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
      signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile,
      // The mock signs "standin-1.0.0"; this pin makes its first signed reply a change.
      testPinnedIdentity: { signer: "test", service_version: "2.3.0-joint-eval-frozen", storage_mode: null },
      onMockLedger: (l) => (ledger = l),
    }), { out, limitMs: 600_000, label: "stage2_stopped_run dry run", redact: (t) => String(t).split(key).join("[REDACTED]"), cleanup: () => mock?.close(), expected: (e) => e instanceof RunStop });
  } catch (e) {
    err = e;
  }
}, { timeout: 660_000 });
after(() => mock?.close());

test("the run stops with signer_changed (exit path: a thrown RunStop)", () => {
  assert.ok(err, "the run did not stop");
  assert.ok(err instanceof RunStop, String(err?.message));
  assert.equal(err.reason, "signer_changed");
  assert.equal(err.stoppedRun.reason, "signer_changed");
  assert.equal(err.recordOut, out);
});

test("the stopped run is sealed: manifest.stopped = { reason, at, boot }, SHA256SUMS over every file, never a pass label", () => {
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(m.stopped).sort(), ["at", "boot", "reason"]);
  assert.equal(m.stopped.reason, "signer_changed");
  assert.equal(m.stopped.boot, 1);
  assert.ok(!Number.isNaN(Date.parse(m.stopped.at)));
  assert.match(m.label, /^STOPPED RUN \(signer_changed/);
  assert.equal(m.signer.key_scan.hits, 0);
  // The hash list covers the folder exactly as it is: nothing was written after it.
  const files = loadDir(out);
  const sums = files.get("SHA256SUMS");
  files.delete("SHA256SUMS");
  files.delete("SHA256SUMS.sha256");
  assert.equal(sumsFor(files).sums.toString(), sums.toString());
  // The run-end export was attempted (a line for it in the last harness log).
  const h1 = fs.readFileSync(path.join(out, "boot-1", "harness.jsonl"), "utf8");
  assert.match(h1, /"kind":"signer_changed"/);
  assert.match(h1, /"kind":"run_stopped","reason":"signer_changed"/);
  assert.match(h1, /"which":"run_end"/);
  // Boot 2 never started.
  assert.ok(!fs.existsSync(path.join(out, "boot-2")));
});

test("the harness key reaches no file of the stopped run", () => {
  for (const dir of [out, `${out}.work`]) {
    for (const f of walk(dir)) assert.ok(!fs.readFileSync(f).toString("latin1").includes(key), `${f} holds the harness key`);
  }
});
