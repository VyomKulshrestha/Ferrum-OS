// Which path a record takes (stage 1 or stage 2), and that the stage-2 branch
// changes nothing for a stage-1 record. Written 6 December 2026 after the
// review of 58bd8cd, NOT RUN YET.
//
// - A stage-1 mock record claiming stage 2 (manifest edited, hash list
//   regenerated): check 0 fails (exit 1): its expected.json lacks the stage-2
//   section, the stand-in status files are present.
// - A stage-1 mock record with no `stage`: an input error naming the field
//   (exit 2), never a pass.
// - The FULL stage-1 report before and after this branch on one stage-1 mock
//   record: the verifier at BASE (lg/verifier-after-run1, the branch this one
//   is built on, with Engineer C's 1dd2840) is extracted from git into a
//   temporary folder and run on the same record; report text, JSON and exit
//   must be identical.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { expectExit } from "../testlib/report_dump.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const BASE = "1dd2840e9ca90759841c54f6f8e0273b57c24519";
const out = path.join(REPO, "target", "ledger-runs", "test-stage2-path");
let base = null;

before(async () => {
  if (process.env.LEDGER_TEST_REUSE_RUNS === "1" && fs.existsSync(path.join(out, "SHA256SUMS"))) base = loadDir(out);
  else {
    await runHarness({ mock: true, runId: "test-stage2-path", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1 });
    base = loadDir(out);
  }
}, { timeout: 1_800_000 });

const regen = (files) => {
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return files;
};
const withManifest = (edit) => {
  const files = new Map(base);
  const m = JSON.parse(files.get("manifest.json").toString("utf8"));
  edit(m);
  files.set("manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
  return regen(files);
};

test("a stage-1 mock record verifies as before: exit 0 with --allow-mock, no stage-2 member in the report", () => {
  const R = verifyRecord(base, { allowMock: true });
  expectExit(R, 0, "stage-1 mock record", base);
  for (const k of ["stage", "stage2", "stage2_readings"]) assert.ok(!(k in R), `report has ${k}`);
  assert.doesNotMatch(formatReport(R), /STAGE 2|stage 2 /);
});

test("a stage-1 record claiming stage 2: check 0 fails (exit 1)", () => {
  const R = verifyRecord(withManifest((m) => (m.stage = 2)), { allowMock: true });
  expectExit(R, 1, "stage-1 record claiming stage 2");
  assert.ok(R.checks[0].errors.some((e) => /expected\.json differs|stand-in file/.test(e)), R.checks[0].errors.join("\n"));
});

test("a record with no stage: an explicit input error (exit 2), never a pass", () => {
  const R = verifyRecord(withManifest((m) => delete m.stage), { allowMock: true });
  expectExit(R, 2, "input error case");
  assert.ok(R.input_errors.some((e) => /manifest\.stage is missing/.test(e)), R.input_errors.join("\n"));
});

test("a record with an unknown stage (3): an explicit input error (exit 2)", () => {
  const R = verifyRecord(withManifest((m) => (m.stage = 3)), { allowMock: true });
  expectExit(R, 2, "input error case");
  assert.ok(R.input_errors.some((e) => /manifest\.stage is 3/.test(e)));
});

test("a folder holding the harness's key-scan marker is not a record: an input error naming the marker (exit 2)", () => {
  const files = new Map(base);
  files.set("DO_NOT_PUBLISH-SECRET_COPY_FOUND.txt", Buffer.from("key found in boot-1/relay.jsonl\n"));
  const R = verifyRecord(files, { allowMock: true });
  expectExit(R, 2, "input error case");
  assert.ok(R.input_errors.some((e) => /DO_NOT_PUBLISH-SECRET_COPY_FOUND\.txt is present/.test(e)), R.input_errors.join("\n"));
});

test("the stage-2 path refuses a stage-2 pins file that is not the pinned one (exit 2, message names it); a stage-1 record never reads that file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pins2-"));
  const alt = path.join(tmp, "pins_stage2.json");
  const p = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins_stage2.json"), "utf8"));
  p.readings.n1_signer_trace = !p.readings.n1_signer_trace;
  fs.writeFileSync(alt, JSON.stringify(p, null, 2));
  const R = verifyRecord(withManifest((m) => (m.stage = 2)), { allowMock: true, stage2PinsFile: alt });
  expectExit(R, 2, "input error case");
  assert.ok(R.input_errors.some((e) => /the stage-2 pins file .* is not the pinned one/.test(e)), R.input_errors.join("\n"));
  // A stage-1 record with the same altered file: its report is exactly the
  // one with the pinned file (the stage-1 path never reads pins_stage2.json).
  // Compared with itself, not with exit 0, so a fault in the stage-1 mock run
  // (CI 47608427540: the harness regression gave that record exit 1) does not
  // make this test fail for the wrong reason; the record's own exit is pinned
  // by "a stage-1 mock record verifies as before".
  const withAlt = verifyRecord(base, { allowMock: true, stage2PinsFile: alt });
  const withPinned = verifyRecord(base, { allowMock: true });
  assert.equal(withAlt.exit, withPinned.exit);
  assert.equal(formatReport(withAlt), formatReport(withPinned));
});

test("stage-2 path readings: pinned N1 on without signer/agreements.txt fails check 0; with it, or with explicit N1 off ({ N1: false, N2: true }), that check-0 error disappears", () => {
  const p = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins_stage2.json"), "utf8"));
  const s2NoAgree = withManifest((m) => (m.stage = 2));
  const rNoAgree = verifyRecord(s2NoAgree, { allowMock: true });
  assert.ok(rNoAgree.checks[0].errors.some((e) => /no signer\/agreements\.txt/.test(e)), rNoAgree.checks[0].errors.join("\n"));
  assert.match(formatReport(rNoAgree).split("\n")[0], /N1 ON/);

  const s2WithAgree = new Map(s2NoAgree);
  s2WithAgree.set("signer/agreements.txt", Buffer.from("RelicTek agrees in writing on 7 December 2026 to reading 3.\n"));
  const rWithAgree = verifyRecord(regen(s2WithAgree), { allowMock: true });
  assert.deepEqual(rWithAgree.checks[0].errors.filter((e) => /signer\/agreements\.txt/.test(e)), []);
  assert.match(formatReport(rWithAgree).split("\n")[0], /N1 ON/);

  const n1Off = verifyRecord(s2NoAgree, { allowMock: true, stage2Pins: { ...p, readings: { n1_signer_trace: false, n2_node_lag: true } } });
  assert.deepEqual(n1Off.checks[0].errors.filter((e) => /signer\/agreements\.txt/.test(e)), []);
  assert.match(formatReport(n1Off).split("\n")[0], /N1 OFF/);
});

test("the full stage-1 report (text, JSON, exit) is identical under the verifier before this branch (BASE) and after it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verifier-base-"));
  const list = execFileSync("git", ["-C", REPO, "ls-tree", "-r", "--name-only", BASE, "tools/ledger", "userland/ledger-core/vectors"], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of list) {
    const dest = path.join(tmp, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, execFileSync("git", ["-C", REPO, "show", `${BASE}:${f}`], { maxBuffer: 64 * 1024 * 1024 }));
  }
  const old = await import(pathToFileURL(path.join(tmp, "tools", "ledger", "verify_offline.mjs")).href);
  const json = (R) => JSON.stringify(R, (k, v) => (typeof v === "bigint" ? v.toString() : Buffer.isBuffer(v) ? v.toString("hex") : v));
  for (const allowMock of [true, false]) {
    // Both read the same pins file (the committed one), as a counted check would.
    const pinsFile = path.join(REPO, "tools", "ledger", "pins.json");
    const a = old.verifyRecord(base, { allowMock, pinsFile, selftestData: path.join(REPO, "userland", "ledger-core", "vectors", "relictek") });
    const b = verifyRecord(base, { allowMock, pinsFile, selftestData: path.join(REPO, "userland", "ledger-core", "vectors", "relictek") });
    assert.equal(b.exit, a.exit);
    assert.equal(formatReport(b), old.formatReport(a));
    assert.equal(json(b), json(a));
  }
});
