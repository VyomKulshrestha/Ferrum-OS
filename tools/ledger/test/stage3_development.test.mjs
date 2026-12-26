// What a development record of stage 3 is held to while the genesis of the new
// chain is not pinned. The run is a dry run whose pins name the loopback
// stand-in as RelicTek's service: its addresses, keys and storage mode, with
// genesis_sha256 null. The sealed record is then written as a development
// record (no sign of a mock left) and judged by the same pins. Loopback only.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness, signerAddresses, stage3Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { STANDIN_GENESIS } from "../chain.mjs";
import { pinsFromDid } from "../envelope.mjs";
import { sha256hex } from "../lib/codec.mjs";
import { ATTEMPTS } from "../schedule.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { stage3Mock } from "../testlib/stage3_mock.mjs";
import { formatReport, loadDir, loadPins, loadPinsStage3, sumsFor, verifyRecord } from "../verify_offline.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const out = path.join(REPO, "target", "ledger-runs", "test-stage3-development");
let files = null, given = null, h = null, m = null;

before(async () => {
  m = await stage3Mock();
  const didBytes = fs.readFileSync(m.options.signerDid), did = pinsFromDid(JSON.parse(didBytes));
  const at = signerAddresses(m.url, stage3Pins(), true);
  // The pins file with the stand-in in RelicTek's place. The wait before the
  // exports is 1 ms, because the record is judged at time scale 1.
  given = {
    ...loadPinsStage3().pins, genesis_sha256: null, verdict_url: m.url, chain_url: at.chainUrl, health_url: at.healthUrl, did_sha256: sha256hex(didBytes), ed25519_hex: did.ed25519.toString("hex"),
    kid: did.kid, pqc_kid: did.pqcKid, storage_mode: "FILE_APPEND_SERIALIZED", end_export_delay_ms: 1,
  };
  const { readings: _r, ...pins } = given;
  try {
    await runGuarded(() => runHarness({
      mock: true, stage: 3, runId: "test-s3dev-a1b2c3", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, quiet: true, supplementary: false,
      skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => !["C1", "C13", "C14"].includes(id)), testStage3Pins: { ...stage3Pins(), ...pins }, onHarness: (x) => (h = x), ...m.options,
    }), { out, limitMs: 600_000, label: "stage3_development", redact: m.redact });
  } finally {
    await m.close();
  }
  files = loadDir(out);
}, { timeout: 660_000 });

// The record without what shows a mock run. Its ledger views stay the mock
// ledger's, which is not what is judged here.
function asDevelopment(edit = () => {}, kind = "development") {
  const f = new Map(files);
  const text = (n, fn) => f.set(n, Buffer.from(fn(f.get(n).toString("latin1")), "latin1"));
  const mf = JSON.parse(f.get("manifest.json").toString("utf8"));
  Object.assign(mf, { kind, time_scale: 1, testnet_servers: loadPins().pins.testnet_servers.map((s) => ({ label: s.label, url: s.url })) });
  for (const n of ["boot-1/relay.jsonl", "boot-1/harness.jsonl"]) text(n, (t) => t.replaceAll('"mock":true', '"mock":false').replaceAll('"url":"http://127.0.0.1', '"url":"https://127.0.0.1'));
  text("boot-1/serial.log", (t) => t.replace("FerrumOS mock line source (not the kernel)", "x"));
  text("boot-1/harness.jsonl", (t) => `${t}{"kind":"qemu"}\n`);
  mf.pins_stage3_sha256 = "(a pins object given by a test)";
  edit(mf, f);
  f.set("manifest.json", Buffer.from(JSON.stringify(mf, null, 2)));
  const { sums, sumsSha } = sumsFor(f);
  return f.set("SHA256SUMS", sums).set("SHA256SUMS.sha256", sumsSha);
}
const judge = (f, pins = given) => verifyRecord(f, { stage3Pins: pins });
const genesisErrors = (R) => Object.values(R.checks).flatMap((c) => c.errors).filter((e) => /genesis/i.test(e));

test("the run went to the pinned addresses, and recorded the genesis it saw", () => {
  assert.equal(h.hisSigner, true);
  const mf = JSON.parse(files.get("manifest.json").toString("utf8"));
  assert.deepEqual([mf.signer.url, mf.signer.chain_url, mf.signer.health_url], [given.verdict_url, given.chain_url, given.health_url]);
  assert.deepEqual([mf.signer.genesis_sha256, mf.signer.genesis_pin], [STANDIN_GENESIS, null]);
});

test("a development record without the genesis pin: judged by the genesis it recorded, which the report calls not pinned", () => {
  const R = judge(asDevelopment());
  assert.equal(R.kind, "development", R.kind_evidence.join("; "));
  assert.deepEqual(R.cannot_run.filter((t) => /genesis|pin/.test(t)), []);
  assert.deepEqual(genesisErrors(R), []);
  assert.deepEqual([R.checks[2].errors, R.checks[7].errors], [[], []]);
  assert.match(formatReport(R), new RegExp(`stage 3 genesis: NOT PINNED .*${STANDIN_GENESIS}`));
  // The exports are still held to one genesis: another one in the manifest fails.
  const other = judge(asDevelopment((mf) => (mf.signer.genesis_sha256 = "ab".repeat(32))));
  assert.ok(other.checks[7].errors.some((e) => /GENESIS_PIN/.test(e)));
  const none = judge(asDevelopment((mf) => delete mf.signer.genesis_sha256));
  assert.ok(none.checks[7].errors.some((e) => /GENESIS_PIN/.test(e)));
});

test("with the genesis pinned, a development record is held to the pin and the report says nothing of an open one", () => {
  const R = judge(asDevelopment(), { ...given, genesis_sha256: STANDIN_GENESIS });
  assert.deepEqual(genesisErrors(R), []);
  assert.doesNotMatch(formatReport(R), /genesis: NOT PINNED/);
  const wrong = judge(asDevelopment(), { ...given, genesis_sha256: "cd".repeat(32) });
  assert.ok(wrong.checks[0].errors.some((e) => /manifest signer\.genesis_sha256 .* differs from the pin/.test(e)));
  assert.ok(wrong.checks[7].errors.some((e) => /GENESIS_PIN/.test(e)));
});

test("a counted record without the genesis pin cannot be verified", () => {
  const R = judge(asDevelopment(() => {}, "counted"));
  assert.ok(R.cannot_run.includes("stage 3: pins_stage3.json does not pin genesis_sha256 yet"), R.cannot_run.join("\n"));
});
