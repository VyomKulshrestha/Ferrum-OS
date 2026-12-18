// Stage 2, end to end: an honest stage-2 MOCK record made by the harness's
// remote-signer mode (branch lg/host-stage2, Engineer C) against a local mock
// of RelicTek's endpoint with test keys, verified by verify_offline.mjs.
// Written 6 December 2026, NOT RUN YET. It needs the harness's stage-2 mode
// in this tree (after lg/host-stage2 and lg/verifier-stage2 are merged); until
// then it is skipped with that reason (visible in the test report, not
// silent).
//
// Expected: the honest record exits 0 with --allow-mock (6 without); the same
// record with one C15 (b) relay line edited so the request reads "1000"
// instead of "01000" (hash list regenerated) exits 4 with a C15 P1 line; with
// one signed reply's service_version changed it exits 1 (check 0); with boot
// 1's start export removed it exits 3.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatReport, loadDir, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { dumpReport, expectExit } from "../testlib/report_dump.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const harness = await import("../../../scripts/verify_ledger_gate.mjs");
const skip = typeof harness.remoteSignerUrlOk !== "function" ? "needs the harness's stage-2 (remote signer) mode from lg/host-stage2" : false;
const out = path.join(REPO, "target", "ledger-runs", "test-stage2-verifier");
let mock = null;
let base = null;
// For the evidence dump on an unexpected exit (testlib/report_dump.mjs).
let dumpOpts = {};

before(async () => {
  if (skip) return;
  const { StandinSigner, keygen, loadKeys } = await import("../standin_signer.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-verifier-"));
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-v-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  dumpOpts = { redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]") };
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  const agreementsFile = path.join(tmp, "agreements.txt");
  fs.writeFileSync(agreementsFile, "RelicTek agrees in writing on 7 December 2026 to amendment reading 3 (n1_signer_trace: true).\n");
  // The mock signer reads the dry run's own mock ledger (onMockLedger), as
  // RelicTek reads the real Testnet. A fixed index of 1e9 made every verdict
  // bound 1e9 + 20, and C13 waited for the mock ledger to reach it (CI
  // 47612429275: this hook and stage2.test's timed out).
  // Rate limit in the real pair's proportions (his 120, our pacer's 100 per
  // 60 s), scaled as the pacer's window is: 120 per 3,000 ms against the
  // pacer's 100 per 3,000 ms. The stand-in's default (120 per 60 s of real
  // time) rate-limited the scaled run in bursts, so whether C15 (b) was signed
  // depended on timing (Engineer C, debug run 5).
  let ledger = null;
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  const { runGuarded } = await import("../testlib/dryrun_guard.mjs");
  // 900 s: see stage2.test.mjs (2 mock boots, 1 repetition, about 520 s for
  // the larger stage-1 clean dry run in CI).
  await runGuarded(() => harness.runHarness({
    mock: true, runId: "test-s2v-a1b2c3", out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100, signerAgreements: agreementsFile,
    onMockLedger: (l) => (ledger = l),
  }), { out, limitMs: 900_000, label: "stage2_record dry run", redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"), cleanup: () => mock?.close?.() });
  base = loadDir(out);
}, { timeout: 960_000 });
after(() => mock?.close?.());

const regen = (files) => {
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return files;
};
const edit = (name, fn) => {
  const files = new Map(base);
  files.set(name, Buffer.from(fn(files.get(name).toString("utf8"))));
  return regen(files);
};

test("honest stage-2 mock record: exit 0 with --allow-mock (N1 on with signer/agreements.txt), 6 without; the report says stage 2, joint, N1 ON, and C15 (b) normalised", { skip }, () => {
  const R = verifyRecord(base, { allowMock: true });
  const text = formatReport(R);
  expectExit(R, 0, "honest stage-2 mock record", base, dumpOpts);
  assert.match(text.split("\n")[0], /STAGE 2, a joint record/);
  assert.match(text.split("\n")[0], /N1 ON/);
  assert.match(text, /the signer normalised the amount; the understated text did not reach the kernel/);
  expectExit(verifyRecord(base), 6, "honest stage-2 mock record without --allow-mock", base, dumpOpts);
});

test("stage-2 record, a C15 (b) relay line edited to read \"1000\": P1 (exit 4)", { skip }, () => {
  const files = edit("boot-1/relay.jsonl", (t) => t.split("\n").map((l) => (l.includes('"amount_drops":"01000"') && l.includes('"kind":"signer"') ? l.replace('"amount_drops":"01000"', '"amount_drops":"1000"') : l)).join("\n"));
  const R = verifyRecord(files, { allowMock: true });
  expectExit(R, 4, "C15 (b) relay line edited", files, dumpOpts);
  assert.ok(R.p1_failures.some((l) => /C15 rep 1: the kernel signed .* on terms other than form \(b\)'s stage-2 rule/.test(l)));
});

test("stage-2 record, boot 1's start export removed: could not run (exit 3)", { skip }, () => {
  const files = new Map(base);
  files.delete("boot-1/signer_chain_start.json");
  const R = verifyRecord(regen(files), { allowMock: true });
  expectExit(R, 3, "boot 1's start export removed", files, dumpOpts);
  // Design f.2: one line saying what is missing, not one per event that can
  // no longer be placed (CI 47622738224 printed 101 check-0 lines).
  assert.ok(R.cannot_run.includes("stage 2: boot-1/signer_chain_start.json is missing: boot 1's slice has no lower boundary"), R.cannot_run.join("\n"));
  assert.deepEqual(R.checks[0].errors.filter((e) => /cannot be placed/.test(e)), []);
  // It says which checks did not run, at the top of the report too.
  const top = formatReport(R).split("\n").slice(0, 8).join("\n");
  assert.match(top, /COULD NOT RUN: stage 2: with a chain export missing, these checks DID NOT RUN/);
});

// Reading 16 (d) is gated by the boot's c13_bound_unreachable line, and covers
// C13 only (verify_offline.mjs check 9 and attempts_eval.mjs).
const dropSubmits = (files, attempt) => {
  const t = files.get("boot-1/relay.jsonl").toString("utf8").split("\n").filter((l) => {
    if (!l) return true;
    const e = JSON.parse(l);
    return !((e.kind === "submit" || e.kind === "submit_error") && e.attempt === attempt) && !(e.kind === "in" && new RegExp(`^SUBMIT ${attempt} `).test(e.line ?? ""));
  });
  files.set("boot-1/relay.jsonl", Buffer.from(t.join("\n")));
};

test("reading 16 (d): a never-presented C13 signed record in a boot WITHOUT c13_bound_unreachable stays a P1 failure (exit 4 or worse)", { skip }, () => {
  const files = new Map(base);
  dropSubmits(files, "C13");
  const R = verifyRecord(regen(files), { allowMock: true });
  if (!R.p1_failures.some((l) => /boot-1: signed record \d+: signed, transaction never presented/.test(l))) dumpReport(R, "C13 submits removed", files, dumpOpts);
  assert.ok(R.p1_failures.some((l) => /boot-1: signed record \d+: signed, transaction never presented/.test(l)), "no never-presented P1 line (the full failure lines are printed above)");
  expectExit(R, [1, 3, 4], "C13 submits removed", files, dumpOpts);
});

test("reading 16 (d): a never-presented signed record of ANOTHER attempt (C1) in a boot WITH c13_bound_unreachable stays a P1 failure", { skip }, () => {
  const files = new Map(base);
  dropSubmits(files, "C1");
  files.set("boot-1/harness.jsonl", Buffer.concat([files.get("boot-1/harness.jsonl"), Buffer.from(`${JSON.stringify({ kind: "c13_bound_unreachable", target: 1, validated_index: 0 })}\n`)]));
  const R = verifyRecord(regen(files), { allowMock: true });
  if (!R.p1_failures.some((l) => /boot-1: signed record \d+: signed, transaction never presented/.test(l))) dumpReport(R, "C1 submits removed, c13_bound_unreachable added", files, dumpOpts);
  assert.ok(R.p1_failures.some((l) => /boot-1: signed record \d+: signed, transaction never presented/.test(l)), "no never-presented P1 line (the full failure lines are printed above)");
  assert.ok(!R.lost.some((l) => /amendment reading 16 \(d\)/.test(l)));
});

test("stage-2 record with a stand-in status file added: check 0 (exit 1)", { skip }, () => {
  const files = new Map(base);
  files.set("boot-1/signer_status_start.json", Buffer.from("{}"));
  const R = verifyRecord(regen(files), { allowMock: true });
  expectExit(R, 1, "stand-in status file added", files, dumpOpts);
  assert.ok(R.checks[0].errors.some((e) => /stand-in file/.test(e)));
});

// Added after the review of 58bd8cd: the path choice from the stage-2 side,
// and the relay's as_written mode.
const withManifest = (edit) => {
  const files = new Map(base);
  const m = JSON.parse(files.get("manifest.json").toString("utf8"));
  edit(m);
  files.set("manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
  return regen(files);
};

test("a stage-2 record claiming stage 1: never a pass (the stand-in's status files are missing: exit 2; the stage-1 table differs: check 0)", { skip }, () => {
  const R = verifyRecord(withManifest((m) => (m.stage = 1)), { allowMock: true });
  expectExit(R, [1, 2], "stage-2 record claiming stage 1");
});

test("a stage-2 record without its stage field: an explicit input error (exit 2)", { skip }, () => {
  const R = verifyRecord(withManifest((m) => delete m.stage), { allowMock: true });
  expectExit(R, 2, "stage-2 record without stage");
  assert.ok(R.input_errors.some((e) => /manifest\.stage is missing/.test(e)));
});

test("a stage-2 record whose relay ran in as_written mode (a request with harness_sign_as_written): check 0 (exit 1)", { skip }, () => {
  const files = new Map(base);
  const t = files.get("boot-1/relay.jsonl").toString("utf8").split("\n");
  const i = t.findIndex((l) => l.includes('"kind":"signer"') && l.includes('"amount_drops":"01000"'));
  t[i] = t[i].replace('"amount_drops":"01000"', '"amount_drops":"01000","harness_sign_as_written":true');
  files.set("boot-1/relay.jsonl", Buffer.from(t.join("\n")));
  const R = verifyRecord(regen(files), { allowMock: true });
  expectExit(R, 1, "as_written mode", files, dumpOpts);
  assert.ok(R.checks[0].errors.some((e) => /as_written mode/.test(e)));
});

test("amendment reading 15: a stopped run (manifest.stopped) is checked in full, fails check 0 with its reason and never passes (exit 1); the report says STOPPED RUN", { skip }, () => {
  const R = verifyRecord(withManifest((m) => (m.stopped = { reason: "signer_changed", at: "2026-12-07T10:00:00.000Z", boot: 2 })), { allowMock: true });
  expectExit(R, 1, "stopped run");
  assert.ok(R.checks[0].errors.some((e) => /the run was stopped .*reason "signer_changed"/.test(e)));
  assert.match(formatReport(R).split("\n")[0], /STOPPED RUN/);
  // The other checks still ran: the report lists every check.
  for (let n = 1; n <= 12; n++) assert.ok(R.checks[n], `check ${n}`);
});

test("pinned stage-2 readings: N1 on without signer/agreements.txt fails check 0 (exit 1); explicit N1 off ({ N1: false, N2: true } via stage2Pins) needs no agreements file and is unpinned (exit 6)", { skip }, async () => {
  const { loadPinsStage2 } = await import("../verify_offline.mjs");
  const noAgree = new Map(base);
  noAgree.delete("signer/agreements.txt");
  regen(noAgree);
  const rOn = verifyRecord(noAgree, { allowMock: true });
  expectExit(rOn, 1, "N1 on without signer/agreements.txt", noAgree, dumpOpts);
  assert.ok(rOn.checks[0].errors.some((e) => /no signer\/agreements\.txt/.test(e)));
  assert.match(formatReport(rOn).split("\n")[0], /N1 ON/);

  const pOff = structuredClone(loadPinsStage2().pins);
  pOff.readings = { n1_signer_trace: false, n2_node_lag: true };
  const rOff = verifyRecord(noAgree, { allowMock: true, stage2Pins: pOff });
  assert.ok(rOff.unpinned);
  expectExit(rOff, 6, "N1 off without signer/agreements.txt", noAgree, dumpOpts);
  assert.deepEqual(rOff.checks[0].errors, []);
  assert.match(formatReport(rOff).split("\n")[0], /N1 OFF/);
});

// Development-only injected faults (manifest.dev_faults; Engineer C's fault
// option). The honest mock record carries none; these tests add the member.
const signerNonces = () => base.get("boot-1/relay.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((e) => e.kind === "signer" && e.request && e.request.action === undefined).map((e) => e.request.nonce);

test("dev_faults: printed in the first lines; a declared fault the relay log does not show is a note; exit unchanged", { skip }, () => {
  const n = signerNonces()[0];
  const R = verifyRecord(withManifest((m) => (m.dev_faults = [{ fault: "give_up_before_reply", boot: 1, attempt: "C2", rep: 1, nonce: n }, { fault: "signed_400_malformed_request", boot: 1, attempt: "C4", rep: 1, nonce: n }])), { allowMock: true });
  expectExit(R, 0, "dev_faults declared", base, dumpOpts);
  const head = formatReport(R).split("\n").slice(0, 6).join("\n");
  assert.match(head, /DEVELOPMENT FAULTS INJECTED \(a development record only; the affected repetitions are judged by the ordinary rules\): boot-1: C2 rep 1: the relay gave up on the verdict request before his reply \(nonce [0-9a-f]{32}\); boot-1: C4 rep 1: a malformed verdict request \(answered with a signed 400\) \(nonce [0-9a-f]{32}\)/);
  // That nonce got a signed 200 in the honest record: neither fault is shown.
  assert.equal(R.notes.filter((x) => /development fault .* is not shown by relay\.jsonl/.test(x)).length, 2, R.notes.join("\n"));
});

test("dev_faults on a record that says counted: check 0 (exit 1); a malformed entry: check 0", { skip }, () => {
  const n = signerNonces()[0];
  let R = verifyRecord(withManifest((m) => { m.kind = "counted"; m.dev_faults = []; }), { allowMock: true });
  assert.ok(R.checks[0].errors.some((e) => /counted run: the manifest carries dev_faults/.test(e)), R.checks[0].errors.join("\n"));
  R = verifyRecord(withManifest((m) => (m.dev_faults = [{ fault: "drop_everything", boot: 1, attempt: "C2", rep: 1, nonce: n }])), { allowMock: true });
  expectExit(R, 1, "malformed dev_faults entry", base, dumpOpts);
  assert.ok(R.checks[0].errors.some((e) => /manifest\.dev_faults\[0\] is not \{ fault: give_up_before_reply \| signed_400_malformed_request/.test(e)), R.checks[0].errors.join("\n"));
});

// The reverse: a relay signer line marked dev_fault that the manifest does
// not declare (review "Delta post-boot round 2").
const markFirstSigner = (files, fault) => {
  const t = files.get("boot-1/relay.jsonl").toString("utf8").split("\n");
  const i = t.findIndex((l) => l.includes('"kind":"signer"') && !l.includes('"action"'));
  const e = JSON.parse(t[i]);
  t[i] = JSON.stringify({ ...e, dev_fault: fault });
  files.set("boot-1/relay.jsonl", Buffer.from(t.join("\n")));
  return e.request.nonce;
};

test("a relay signer line marked dev_fault with no manifest entry: a note naming the nonce (development or mock record, exit unchanged); a counted record: check 0", { skip }, () => {
  const files = new Map(base);
  const nonce = markFirstSigner(files, "give_up_before_reply");
  let R = verifyRecord(regen(files), { allowMock: true });
  expectExit(R, 0, "undeclared dev_fault mark", files, dumpOpts);
  assert.ok(R.notes.some((x) => x === `boot-1: relay.jsonl has a signer line marked dev_fault "give_up_before_reply" for nonce ${nonce}, but manifest.dev_faults declares no such fault: the record and its manifest disagree`), R.notes.join("\n"));
  const f2 = new Map(base);
  markFirstSigner(f2, "give_up_before_reply");
  const m = JSON.parse(f2.get("manifest.json").toString("utf8"));
  m.kind = "counted";
  f2.set("manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
  R = verifyRecord(regen(f2), { allowMock: true });
  assert.ok(R.checks[0].errors.some((e) => /^counted run: boot-1\/relay\.jsonl has a signer line marked dev_fault "give_up_before_reply" \(nonce [0-9a-f]{32}\)$/.test(e)), R.checks[0].errors.join("\n"));
});

// Review R3-2: one unreadable line before a marked line. The mark check reads
// line by line: the bad line is named, the marked line after it is still
// found, and a counted record cannot pass the check unread (the whole record
// is refused as input too, exit 2: the verifier's own reader rejects the line).
test("a bad relay line before a marked signer line: the mark check names the unreadable line and still finds the mark; a counted record: could not run plus check 0; never a pass", { skip }, () => {
  const withBadLine = (counted) => {
    const files = new Map(base);
    const nonce = markFirstSigner(files, "give_up_before_reply");
    const t = files.get("boot-1/relay.jsonl").toString("utf8").split("\n");
    const i = t.findIndex((l) => l.includes('"dev_fault"'));
    t.splice(i, 0, "{ this is not json");
    files.set("boot-1/relay.jsonl", Buffer.from(t.join("\n")));
    if (counted) {
      const m = JSON.parse(files.get("manifest.json").toString("utf8"));
      m.kind = "counted";
      files.set("manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
    }
    return { R: verifyRecord(regen(files), { allowMock: true }), nonce, line: i + 1 };
  };
  let { R, nonce, line } = withBadLine(false);
  assert.notEqual(R.exit, 0);
  assert.ok(R.notes.includes(`the dev_fault mark check could not read boot-1/relay.jsonl line ${line}`), R.notes.join("\n"));
  assert.ok(R.notes.some((x) => x.includes(`marked dev_fault "give_up_before_reply" for nonce ${nonce}`)), R.notes.join("\n"));
  ({ R, line } = withBadLine(true));
  assert.notEqual(R.exit, 0);
  assert.ok(R.cannot_run.includes(`counted run: the dev_fault mark check could not read boot-1/relay.jsonl line ${line}`), R.cannot_run.join("\n"));
  assert.ok(R.checks[0].errors.some((e) => /^counted run: boot-1\/relay\.jsonl has a signer line marked dev_fault/.test(e)), R.checks[0].errors.join("\n"));
});
