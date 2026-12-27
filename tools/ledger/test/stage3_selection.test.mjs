// The stage selection in the verifier, and that it changes nothing for the
// records of stages 1 and 2.
//
// - One stage-1 and one stage-2 mock record, as made and with edits that take
//   the report's other branches, are verified by this verifier and by the one
//   at BASE (the commit that verified the published stage-2 record), taken from
//   git into a temporary folder. Report text, JSON and exit are identical.
//   LEDGER_RECORDS: folders of real records, separated like PATH, to compare
//   as well.
// - A record that says stage 3 is judged against pins_stage3.json laid over
//   signers.2 of pins.json, and gets every check stages 2 and 3 share and the
//   readings of stage 3 (stage3_checks.test.mjs tests those one by one).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { reading3Scope } from "../attempts_eval.mjs";
import { sha256hex } from "../lib/codec.mjs";
import { expectedJson } from "../schedule.mjs";
import { checkRetry } from "../signer_ladder.mjs";
import { isRemoteStage } from "../stage.mjs";
import { readingsErrors, stage2PinErrors, subjectErrors } from "../stage2.mjs";
import { unpinnedValues } from "../stage3.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { expectExit } from "../testlib/report_dump.mjs";
import { asStage3Record } from "../testlib/stage3_fixtures.mjs";
import {
  DEFAULT_PINS_STAGE2, DEFAULT_PINS_STAGE3, PINNED_PINS_SHA256, PINNED_PINS_STAGE2_SHA256, PINNED_PINS_STAGE3_SHA256,
  formatReport, loadDir, loadPinsStage2, loadPinsStage3, stage2OnlineSignerPins, sumsFor, verifyRecord,
} from "../verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const BASE = "c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b";
const pinsFile = path.join(REPO, "tools", "ledger", "pins.json");
const selftestData = path.join(REPO, "userland", "ledger-core", "vectors", "relictek");
const PINS = JSON.parse(fs.readFileSync(pinsFile, "utf8"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage3-selection-"));
const outOf = (n) => path.join(REPO, "target", "ledger-runs", `test-stage3-selection-${n}`);
let one = null, two = null, old = null;

before(async () => {
  // The verifier at BASE, with its own pins files.
  const list = execFileSync("git", ["-C", REPO, "ls-tree", "-r", "--name-only", BASE, "tools/ledger", "userland/ledger-core/vectors"], { encoding: "utf8" }).split("\n").filter((f) => f && !f.includes("/test/"));
  for (const f of list) {
    const to = path.join(tmp, "base", f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, execFileSync("git", ["-C", REPO, "show", `${BASE}:${f}`], { maxBuffer: 64 * 1024 * 1024 }));
  }
  old = await import(pathToFileURL(path.join(tmp, "base", "tools", "ledger", "verify_offline.mjs")).href);

  await runGuarded(() => runHarness({ mock: true, runId: "test-stage3-selection-1", out: outOf(1), boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1 }), { out: outOf(1), limitMs: 900_000, label: "stage3_selection, stage-1 dry run" });
  one = loadDir(outOf(1));

  // The stage-2 dry run of stage2_record.test.mjs with one boot.
  const keysFile = path.join(tmp, "keys.json"), didFile = path.join(tmp, "did.json"), keyFile = path.join(tmp, "harness_key.txt"), agreements = path.join(tmp, "agreements.txt");
  keygen({ keysFile, didOut: didFile });
  const keys = loadKeys(keysFile);
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  fs.writeFileSync(agreements, "RelicTek agrees in writing on 7 December 2026 to amendment reading 3 (n1_signer_trace: true).\n");
  let ledger = null;
  const mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  const signerUrl = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  try {
    await runGuarded(() => runHarness({
      mock: true, runId: "test-s3sel-a1b2c3", out: outOf(2), boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
      signerUrl, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100, signerAgreements: agreements, onMockLedger: (l) => (ledger = l),
    }), { out: outOf(2), limitMs: 900_000, label: "stage3_selection, stage-2 dry run", redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]") });
  } finally {
    await mock.close();
  }
  two = loadDir(outOf(2));
}, { timeout: 1_860_000 });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const regen = (files) => {
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return files;
};
// A copy of the record with one file changed and the hash list written again.
const edit = (base, name, fn) => {
  const files = new Map(base);
  files.set(name, Buffer.from(fn(files.get(name).toString("utf8"))));
  return regen(files);
};
const manifest = (base, fn) => edit(base, "manifest.json", (t) => {
  const m = JSON.parse(t);
  fn(m);
  return JSON.stringify(m, null, 2);
});
const without = (base, name) => {
  const files = new Map(base);
  assert.ok(files.delete(name), name);
  return regen(files);
};
const json = (R) => JSON.stringify(R, (k, v) => (typeof v === "bigint" ? v.toString() : Buffer.isBuffer(v) ? v.toString("hex") : v));
// The same record under both verifiers, reading the same pins files; without
// --allow-mock too for the record as made (it changes the exit only).
function same(files, label, opts = {}) {
  let last = null;
  for (const allowMock of label.endsWith(", as made") ? [false, true] : [true]) {
    const o = { pinsFile, selftestData, stage2PinsFile: DEFAULT_PINS_STAGE2, allowMock, ...opts };
    const a = old.verifyRecord(files, o);
    const b = verifyRecord(files, o);
    assert.equal(b.exit, a.exit, label);
    assert.equal(formatReport(b), old.formatReport(a), label);
    assert.equal(json(b), json(a), label);
    last = b;
  }
  return last;
}

// Edits that take other branches of the check-0 code and of the report.
const EDITS = [
  ["as made", (f) => f],
  ["a stopped run", (f) => manifest(f, (m) => (m.stopped = { reason: "signer_changed", at: "C1", boot: 1 }))],
  ["an aborted boot", (f) => edit(f, "boot-1/harness.jsonl", (t) => `${t}${JSON.stringify({ kind: "signer_silent", failures: 13 })}\n${JSON.stringify({ kind: "aborted", error: "test" })}\n`)],
  ["said to be counted", (f) => manifest(f, (m) => (m.kind = "counted"))],
  ["said to be a development run, with faults", (f) => manifest(f, (m) => Object.assign(m, { kind: "development", dev_faults: [{ fault: "give_up_before_reply", boot: 1, attempt: "C1", rep: 1, nonce: "0".repeat(32) }, { fault: "x" }] }))],
  ["another subject", (f) => manifest(f, (m) => (m.subject = "ferrum-s9-x-agent"))],
  ["another expected.json", (f) => edit(f, "expected.json", () => "{}")],
  ["a hash list that does not match", (f) => new Map(f).set("expected.json", Buffer.from("{}"))],
  ["a stand-in status file", (f) => regen(new Map(f).set("signer/run_end_status.json", Buffer.from("{}")))],
  ["relay lines without their replies", (f) => edit(f, "boot-1/relay.jsonl", (t) => t.split("\n").map((l) => (l.includes('"kind":"signer"') ? JSON.stringify({ ...JSON.parse(l), reply: null, status: 0, error: "TIMEOUT" }) : l)).join("\n"))],
  ["no end export", (f) => without(f, "boot-1/signer_chain.json")],
];

test("stage-1 records: the same text, JSON and exit as the verifier at BASE", () => {
  for (const [label, f] of EDITS) same(f(one), `stage 1, ${label}`);
  same(manifest(one, (m) => (m.stage = 2)), "a stage-1 record that says stage 2");
  expectExit(verifyRecord(one, { allowMock: true }), 0, "stage-1 mock record", one);
});

test("stage-2 records: the same text, JSON and exit as the verifier at BASE", () => {
  for (const [label, f] of EDITS) same(f(two), `stage 2, ${label}`);
  same(manifest(two, (m) => (m.stage = 1)), "a stage-2 record that says stage 1");
  same(without(two, "boot-1/signer_chain_start.json"), "no start export");
  same(without(two, "signer/agreements.txt"), "no agreement");
  const P2 = loadPinsStage2().pins;
  same(two, "N1 off", { stage2Pins: { ...P2, readings: { n1_signer_trace: false, n2_node_lag: true } } });
  same(two, "no readings", { stage2Pins: { ...P2, readings: {} } });
  const alt = path.join(tmp, "alt_pins_stage2.json");
  fs.writeFileSync(alt, JSON.stringify({ ...P2, ledger_margin: 21 }));
  assert.equal(same(two, "another pins file", { stage2PinsFile: alt }).exit, 2);
  same(two, "another pins file, --unpinned", { stage2PinsFile: alt, unpinned: true });
  expectExit(verifyRecord(two, { allowMock: true }), 0, "stage-2 mock record", two);
});

const REAL = (process.env.LEDGER_RECORDS ?? "").split(path.delimiter).filter(Boolean);
test("the records named in LEDGER_RECORDS: the same text, JSON and exit as the verifier at BASE", { skip: REAL.length ? false : "LEDGER_RECORDS names no record" }, () => {
  for (const dir of REAL) {
    const R = same(loadDir(dir), `${dir}, as made`);
    console.log(`${path.basename(dir)}: exit ${R.exit}, identical`);
  }
});

test("the online check reads the same stage-2 signer pins as before, and stage 3's from its own file", () => {
  const o = { kind: "development", manifest: {}, pins: PINS };
  assert.deepEqual(stage2OnlineSignerPins(o), old.stage2OnlineSignerPins(o));
  const s3 = stage2OnlineSignerPins({ ...o, stage: "3" });
  assert.equal(s3.service_version, "2.4.0-stage3-idempotent");
  assert.equal(s3.chain_url, loadPinsStage3().pins.chain_url);
  const pinned = loadPinsStage3().pins.genesis_sha256;
  const seen = { signer: { genesis_sha256: "ab".repeat(32) } };
  assert.equal(stage2OnlineSignerPins({ ...o, stage: "3", manifest: seen }).genesis_sha256, pinned ?? "ab".repeat(32));
  assert.equal(stage2OnlineSignerPins({ ...o, kind: "counted", stage: "3", manifest: seen }).genesis_sha256, pinned);
  assert.equal(stage2OnlineSignerPins({ ...o, manifest: seen }).genesis_sha256, loadPinsStage2().pins.genesis_sha256);
  const alt = path.join(tmp, "alt_pins_stage3.json");
  fs.writeFileSync(alt, "{}");
  assert.throws(() => stage2OnlineSignerPins({ ...o, stage: "3", stage3PinsFile: alt }), /the stage-3 pins file .* is not the pinned one/);
});

test("the predicate: stages 2 and 3 have a remote signer", () => {
  assert.deepEqual([1, 2, 3, 4, "2", "3", undefined, null, ""].map(isRemoteStage), [false, true, true, false, true, true, false, false, false]);
});

test("the pins files: the two published ones are unchanged, stage 3's is the pinned one with nulls where nothing is known", () => {
  assert.equal(PINNED_PINS_SHA256, old.PINNED_PINS_SHA256);
  assert.equal(PINNED_PINS_STAGE2_SHA256, old.PINNED_PINS_STAGE2_SHA256);
  assert.equal(sha256hex(fs.readFileSync(pinsFile)), PINNED_PINS_SHA256);
  assert.equal(loadPinsStage2().sha256, PINNED_PINS_STAGE2_SHA256);
  const { pins: P3, sha256 } = loadPinsStage3();
  assert.equal(sha256, PINNED_PINS_STAGE3_SHA256);
  assert.ok(!fs.readFileSync(DEFAULT_PINS_STAGE3).includes(0x0d), "LF line ends");
  // RelicTek's answers of 26 December 2026: the four addresses of service 2.4.0,
  // no build identity beyond the version, and a new chain with a genesis of its own.
  assert.deepEqual([P3.verdict_url, P3.health_url, P3.chain_url, P3.did_url], [
    "https://relicagentarmor.com/api/v2/sir/verdict", "https://relicagentarmor.com/api/v2/sir/health", "https://relicagentarmor.com/api/v2/a2a/pass?format=raw&download=1", "https://relicagentarmor.com/.well-known/did.json"]);
  assert.deepEqual([P3.service_version, P3.build_identity, P3.build_id_claim, "build_id" in P3], ["2.4.0-stage3-idempotent", "service_version_only", null, false]);
  assert.deepEqual([P3.health.probe_timeout_ms, P3.health.interval_ms, P3.health.max_wait_ms], [1000, 1000, 15_000]);
  // The genesis RelicTek gave on 26 December 2026; nothing is left open.
  assert.equal(P3.genesis_sha256, "863d2e43cde037e7de841f9c0fd75d552d25b077f8fbde5d1854f767bde0bee1");
  assert.deepEqual(unpinnedValues(P3), []);
  assert.deepEqual(unpinnedValues({ ...P3, genesis_sha256: null }), ["genesis_sha256"]);
  // The type of its genesis event is optional: null refuses no run and no record.
  assert.equal(P3.genesis_event_type, null);
  assert.deepEqual(unpinnedValues({ ...P3, genesis_sha256: "x" }), []);
  // The keys of pins_stage2.json without allow_retry_429, and the new ones.
  const { allow_retry_429: _gone, ...kept } = loadPinsStage2().pins;
  for (const k of Object.keys(kept)) assert.ok(k in P3, k);
  assert.ok(!("allow_retry_429" in P3));
  assert.equal(checkRetry(P3.retry), P3.retry);
  assert.deepEqual(P3.retry.attempt_timeouts_ms, [1500, 3000, 5000, 5000]);
  assert.equal(P3.readings.n1_signer_trace, true);
});

test("a null pin makes the check of a stage-3 record that is no mock impossible; no build identity beyond the version is a pinned state", () => {
  const SP = { ...PINS.signers["2"], ...loadPinsStage3().pins, genesis_sha256: "ab".repeat(32) };
  const ms = { url: SP.verdict_url, chain_url: SP.chain_url, build_identity: "service_version_only" };
  assert.deepEqual(stage2PinErrors(SP, ms, "3"), { errors: [], cannotRun: [] });
  assert.deepEqual(stage2PinErrors({ ...SP, health_url: null, service_version: null }, ms, "3").cannotRun, ["stage 3: pins_stage3.json does not pin service_version yet", "stage 3: pins_stage3.json does not pin health_url yet"]);
  // The genesis: a development record may lack the pin, a counted one may not.
  const open = { ...SP, genesis_sha256: null };
  assert.deepEqual(stage2PinErrors(open, ms, "3", "development"), { errors: [], cannotRun: [] });
  assert.deepEqual(stage2PinErrors(open, ms, "3", "counted").cannotRun, ["stage 3: pins_stage3.json does not pin genesis_sha256 yet"]);
  assert.deepEqual(stage2PinErrors(open, ms, "2", "development").cannotRun, ["stage 2: the pins file does not pin signers.2.genesis_sha256 yet"]);
  // Without the marker the two build values are wanted; with it neither may be given.
  assert.deepEqual(stage2PinErrors({ ...SP, build_identity: undefined }, ms, "3").cannotRun, ["stage 3: pins_stage3.json does not pin build_id_claim yet", "stage 3: pins_stage3.json does not pin build_id yet"]);
  assert.match(stage2PinErrors({ ...SP, build_id_claim: "build_id" }, ms, "3").cannotRun[0], /does not pin build_identity/);
  assert.match(stage2PinErrors(SP, { ...ms, url: "x" }, "3").errors[0], /^stage 3: the signer URL x is not the pinned/);
  assert.match(stage2PinErrors(SP, { ...ms, build_identity: "claim" }, "3").errors[0], /^stage 3: .*build_identity "claim" is not the pinned "service_version_only"/);
});

test("the run's subject and the agreement line follow the stage", () => {
  const m = { run_id: "dev-20261225-a1b2c3", subject: "ferrum-s3-dev-20261225-a1b2c3-agent" };
  assert.deepEqual(subjectErrors({ ...m, stage: 3 }), []);
  assert.match(subjectErrors({ ...m, stage: 2 })[0], /^stage 2: subject .* is not ferrum-s2-/);
  assert.match(subjectErrors({ ...m, stage: 3, subject: "ferrum-s2-dev-20261225-a1b2c3-agent" })[0], /^stage 3: subject .* is not ferrum-s3-/);
  assert.match(readingsErrors({ N1: true }, new Map(), "3")[0], /^stage 3: .* stage-3 inputs/);
});

test("a stage-2 record that only says stage 3 gets the shared checks against pins_stage3.json, and fails for want of keys and readiness", () => {
  // The stage-2 mock record under stage 3's number and table. Its subject,
  // inside every signature, keeps the stage-2 prefix.
  const files = manifest(two, (m) => (m.stage = 3));
  const m = JSON.parse(files.get("manifest.json").toString("utf8"));
  files.set("expected.json", Buffer.from(JSON.stringify(expectedJson({ reps: m.repetitions, c1Extra: m.c1_extra, stage: 3 }))));
  regen(files);
  const R = verifyRecord(files, { allowMock: true });
  assert.deepEqual(R.input_errors, []);
  assert.equal(R.stage, "3");
  assert.equal(R.stage3_pins_sha256, PINNED_PINS_STAGE3_SHA256);
  assert.ok(!("stage2_pins_sha256" in R));
  assert.deepEqual(R.stage3_readings_switches, { N1: true, N2: true });
  assert.deepEqual(R.cannot_run, []);
  // Everything but the subject and stage 3's own readings is as in the stage-2
  // record: no other check of the shared path is lost or added.
  const own = (e) => /^(reading (24|25|27): |stage 3: (subject |the manifest does not say how many A1|signer\/agreements\.txt has the first line |the manifest names the agreements file \(none\))|reading 13: .*: a chain export \(\w+\) without a send time$)/.test(e);
  assert.deepEqual(R.checks[0].errors.filter((e) => !own(e)), []);
  assert.ok(R.checks[0].errors.some((e) => /^reading 24: .*no idempotency key/.test(e)));
  assert.ok(R.checks[0].errors.some((e) => /^reading 25: boot-1: no signer_ready line/.test(e)));
  for (let n = 1; n <= 12; n++) assert.deepEqual(R.checks[n].errors, [], `check ${n}`);
  assert.ok(R.stage2.slices.length === 1 && R.stage2.slices[0].ours > 0, "the exports were matched");
  assert.equal(R.exit, 1);
  const text = formatReport(R);
  assert.match(text.split("\n")[0], /STAGE 3, a joint record.*pins_stage3\.json/);
  assert.doesNotMatch(text, /COULD NOT RUN/);
  // Reading 3's scope is that of a remote stage.
  assert.match(reading3Scope(files, m).why, /^a stage-3 record/);

  const alt = path.join(tmp, "alt_pins_stage3_b.json");
  fs.writeFileSync(alt, JSON.stringify({ ...loadPinsStage3().pins, ledger_margin: 21 }));
  const refused = verifyRecord(files, { allowMock: true, stage3PinsFile: alt });
  assert.equal(refused.exit, 2);
  assert.match(refused.input_errors[0], /the stage-3 pins file .* is not the pinned one/);
  const unpinned = formatReport(verifyRecord(files, { allowMock: true, stage3PinsFile: alt, unpinned: true })).split("\n")[0];
  assert.match(unpinned, /^KIND: UNPINNED .*pins_stage3\.json [0-9a-f]{64} UNPINNED/);
});

// The stage-2 mock record with the lines stage 3 adds: the readings run inside
// verifyRecord on a record of a full mock run. Its subject, inside the
// signatures, keeps the stage-2 prefix, which is the one error left.
const errorsOf = (R) => Object.entries(R.checks).flatMap(([n, c]) => c.errors.map((e) => `check ${n}: ${e}`));
const SUBJECT = /^check 0: stage 3: subject /;
test("a record with the lines of stage 3: the stage-3 readings accept it, and the report states them", () => {
  const R = verifyRecord(asStage3Record(two, { expected: expectedJson }), { allowMock: true });
  assert.deepEqual(R.input_errors, []);
  assert.deepEqual(R.cannot_run, []);
  assert.deepEqual(errorsOf(R).filter((e) => !SUBJECT.test(e)), []);
  assert.deepEqual([R.p1_failures, R.p2_failures, R.pass_failures, R.lost], [[], [], [], []]);
  const n = R.stage3.comparison.number;
  const sent = two.get("boot-1/relay.jsonl").toString("utf8").split("\n").filter((l) => l.includes('"kind":"signer"') && !l.includes('"action":')).length;
  assert.deepEqual([n.m, n.relay.n, n.arm_a.n], [0, sent, 1]);
  assert.ok(sent > 20, String(sent));
  const text = formatReport(R);
  assert.match(text.split("\n")[0], new RegExp(`STAGE 3, a joint record.*retried on new connections, 0 of ${sent + 1} ended without a verdict, idempotency steps lost 0`));
  assert.match(text, /ATTESTATION: a mock record/);
  assert.match(text, /stage 3 comparison number \(amendment 7\.1\)/);
  assert.doesNotMatch(text, /not final|OPEN-\d/);
  assert.match(text, /stage 3 limits \(stated, not checked\):/);
  assert.match(text, /that 2\.4\.0 differs from 2\.3\.0 only in the idempotency layer is RelicTek's statement/);
  assert.match(text, /the identity of the service's code rests on RelicTek's written statement and on the version string service_version .*no signed claim names a build/);
  // The other attestation, for a record that is no mock.
  assert.match(formatReport({ ...R, kind: "development" }), /ATTESTATION: stage 3: .*RelicTek signs none of these/);
});

test("a stage-3 record is not verified on Node 26.0.0 to 26.15.0: exit 3 and a plain message; records of stages 1 and 2 are judged there as before", () => {
  const rec = asStage3Record(two, { expected: expectedJson });
  for (const nodeVersion of ["26.0.0", "26.13.0", "26.15.0"]) {
    const R = verifyRecord(rec, { allowMock: true, nodeVersion });
    assert.equal(R.exit, 3);
    assert.deepEqual(R.cannot_run, [`a stage 3 record is verified on Node 26.15.1 or a later 26.x, not on ${nodeVersion}`]);
    assert.match(formatReport(R), new RegExp(`could not run: a stage 3 record is verified on Node 26\\.15\\.1 .* not on ${nodeVersion.replaceAll(".", "\\.")}`));
    for (const f of [one, two]) assert.equal(json(verifyRecord(f, { allowMock: true, nodeVersion })), json(verifyRecord(f, { allowMock: true })));
  }
  for (const nodeVersion of ["26.15.1", "26.16.0"]) assert.equal(verifyRecord(rec, { allowMock: true, nodeVersion }).cannot_run.length, 0);
});

test("a record with the lines of stage 3: a wrong key, an old Node, a lost step and the new development faults are found inside verifyRecord", () => {
  const rec = (fn) => asStage3Record(two, { expected: expectedJson, edit: fn });
  const run = (f, o) => verifyRecord(f, { allowMock: true, ...o });
  const old = run(rec((m) => (m.node_version = "26.13.0")));
  assert.ok(errorsOf(old).some((e) => /^check 0: stage 3: the record was made with Node 26\.13\.0/.test(e)));
  const key = run(rec((m, out) => out.set("boot-1/relay.jsonl", Buffer.from(out.get("boot-1/relay.jsonl").toString("utf8").replace(/"idempotency_key":"[0-9a-f-]{36}"/, '"idempotency_key":"00000000-0000-4000-8000-000000000000"')))));
  assert.deepEqual(errorsOf(key).filter((e) => !SUBJECT.test(e)).map((e) => /^check 0: reading 24: .*is not the computed/.test(e)), [true]);
  // A step the pins ask for that never ran is lost apart from the repetitions.
  const steps = run(rec((m) => (m.idempotency_tests = { reps: 1, replay_after_revoke: true })));
  assert.deepEqual(steps.lost, []);
  assert.equal(steps.stage3.idempotency_tests.lost.length, 5);
  // The two development faults stage 3 adds are known there and not in stage 2.
  const faults = (m) => (m.dev_faults = [{ fault: "cut_after_send", boot: 1, attempt: "C1", rep: 1, nonce: "0".repeat(32) }]);
  const three = run(rec(faults));
  assert.ok(!errorsOf(three).some((e) => /dev_faults/.test(e)));
  assert.match(three.dev_faults[0], /the relay cut the first attempt's connection after the request was sent/);
  assert.ok(errorsOf(run(manifest(two, faults))).some((e) => /dev_faults\[0\] is not/.test(e)));
});
