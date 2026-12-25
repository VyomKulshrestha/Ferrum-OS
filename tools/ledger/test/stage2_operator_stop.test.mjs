// Stage 2: the operator's tools for the first live boot (coordinator, after
// the stage-2 dev-boot runbook):
// - --plan prints the start banner and contacts nothing, creates nothing;
// - the stop file ends a run mid-C11 with S restored and the record sealed
//   as a stopped run (reason operator_stop);
// - --restore-subject restores a revoked S, and refuses when S is not
//   revoked or the run's harness is alive;
// - --max-signer-requests stops the run at exactly n requests (reason
//   request_budget) and still restores S.
// Every run here is a mock dry run with all agent sessions on one relay
// connection (mockSharedConn), as under QEMU; nothing reaches a real signer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Harness, KEY_FOUND_MARKER, RunStop, expectedSignerRequests, liveHarness, liveMarkerPath, parseDevFaults, planRun, restoreSubject, runHarness, signalPolicy, stage2CountedProblems, stage2Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { Relay } from "../relay.mjs";
import { XrplClient } from "../testnet.mjs";
import * as VO from "../verify_offline.mjs";
import { loadDir, verifyRecord } from "../verify_offline.mjs";

// Whether the verifier in this tree reads manifest.dev_faults.
const HAS_DEV_FAULT_VERIFIER = Array.isArray(VO.DEV_FAULT_KINDS);
let devFaultRecord = null;
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { ATTEMPTS, C11_MAX_STEPS } from "../schedule.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-opstop-"));
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const REVOKE = "SLOQ_CASCADE_REVOCATION_ISSUED";
let keys, keyFile, didFile, agreeFile, mock, url, ledger = null;

before(async () => {
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-opstop-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  keys = loadKeys(keysPath);
  keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  agreeFile = path.join(tmp, "agreements.txt");
  fs.writeFileSync(agreeFile, "RelicTek written agreement for Reading 3 (test fixture)\n");
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
});
after(async () => {
  await mock?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const redact = (t) => String(t).split(keys.harnessKey).join("[REDACTED]");
const lastOf = (subject) => {
  let last = null;
  for (const ev of mock.events ?? []) if (ev.actor === subject && /^SLOQ_(CASCADE_REVOCATION_ISSUED|SUBJECT_RESTORED)$/.test(ev.event_type)) last = ev;
  return last;
};
const onlyC11 = ATTEMPTS.map((a) => a.id).filter((id) => id !== "C11");
const base = (runId, out) => ({
  mock: true, runId, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false, skipAttempts: onlyC11,
  signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerAgreements: agreeFile, signerPerMinute: 100, mockSharedConn: true,
  onMockLedger: (l) => (ledger = l), testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
});

// ---- --plan ---------------------------------------------------------------------------
test("--plan: the banner a real run would print; nothing contacted, no folder created or deleted", async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits += 1;
    res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    const out = path.join(tmp, "plan-run");
    const o = { mock: true, runId: "dev-plan-a1b2c3", out, boots: 1, reps: 1, c1Extra: 0, armAReps: 1, kind: "development", signerUrl: `http://127.0.0.1:${port}/api/v1/sir/verdict`, harnessKeyFile: keyFile, signerDid: didFile, maxSignerRequests: 120 };
    const p = planRun(o);
    assert.deepEqual(p.problems, []);
    const text = p.lines.join("\n");
    assert.match(text, /^stage-2 run dev-plan-a1b2c3: kind mock, stage 2, MOCK \(dry run\), boots 1/);
    assert.match(text, /subjects ferrum-s2-dev-plan-a1b2c3-agent, ferrum-s2-dev-plan-a1b2c3-agent-arma, /);
    assert.match(text, /request budget: 120 /);
    assert.match(text, new RegExp(`stop file: ${(out + ".work").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
    assert.match(text, new RegExp(`requests to the signer: about ${expectedSignerRequests({ boots: 1, reps: 1, c1Extra: 0, armAReps: 1 }).typical} expected`));
    assert.ok(!text.includes(keys.harnessKey), "the key is never printed");
    // The command line: exit 0, the same banner, nothing contacted or made.
    const r = spawnSync(process.execPath, [path.join(REPO, "scripts", "verify_ledger_gate.mjs"), "--plan", "--mock", "--stage", "2", "--run-id", "dev-plan-a1b2c3", "--out", out,
      "--signer-url", o.signerUrl, "--harness-key-file", keyFile, "--signer-did", didFile, "--boots", "1", "--reps", "1", "--c1-extra", "0", "--arm-a-reps", "1", "--max-signer-requests", "120"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /plan only: nothing was contacted/);
    assert.ok(!r.stdout.includes(keys.harnessKey));
    assert.equal(hits, 0, "no request reached the signer");
    assert.ok(!fs.existsSync(out) && !fs.existsSync(`${out}.work`), "no folder was created");
    // An existing folder is named, not deleted.
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, "keep.txt"), "x");
    assert.match(planRun(o).lines.join("\n"), /EXISTS: the run would DELETE it/);
    assert.ok(fs.existsSync(path.join(out, "keep.txt")));
    // What setup would refuse is said, with exit 2.
    assert.ok(planRun({ ...o, runId: "dev-plan-xyz" }).problems.some((x) => /run id/.test(x)));
    assert.ok(planRun({ ...o, maxSignerRequests: "0" }).problems.some((x) => /max-signer-requests/.test(x)));
  } finally {
    srv.close();
  }
});

// ---- the stop file ----------------------------------------------------------------------
test("the stop file ends the run mid-C11 with S revoked: S restored, the record sealed as a stopped run (operator_stop)", { timeout: 600_000 }, async () => {
  const runId = "test-opstop-c4d5e6";
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-opstop");
  let h = null, err = null, dropped = false;
  // The operator's hand, by rule: the stop file is written the moment C11's
  // keyed revoke is confirmed (S revoked), so the stop lands mid-C11.
  const onHarness = (x) => {
    h = x;
    const orig = x.remoteSignerAction.bind(x);
    x.remoteSignerAction = async (action, extra) => {
      const r = await orig(action, extra);
      if (action === "revoke" && extra?.meta?.attempt === "C11" && !dropped) {
        dropped = true;
        fs.writeFileSync(x.stopFile, "stop\n");
      }
      return r;
    };
  };
  try {
    await runGuarded(() => runHarness({ ...base(runId, out), onHarness }), { out, limitMs: 540_000, label: "stage2 operator stop dry run", redact, cleanup: () => {}, expected: (e) => e instanceof RunStop });
  } catch (e) {
    err = e;
  }
  assert.ok(dropped, "the stop file was written while S was revoked in C11");
  assert.ok(err instanceof RunStop, String(err?.message));
  assert.equal(err.reason, "operator_stop");
  assert.equal(err.stoppedRun.reason, "operator_stop");
  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(manifest.stopped.reason, "operator_stop");
  assert.ok(fs.existsSync(path.join(out, "SHA256SUMS")), "sealed");
  const H = rd(path.join(out, "boot-1", "harness.jsonl"));
  const si = H.findIndex((e) => e.kind === "operator_stop");
  assert.ok(si >= 0);
  assert.equal(H[si].source, "stop file");
  // S restored after the stop, and its last event at the signer is a restore.
  assert.ok(H.slice(si).some((e) => e.kind === "restore" && e.status === 200), "a keyed restore after the stop");
  assert.notEqual(lastOf(h.subject)?.event_type, REVOKE);
  // The stop file lives outside the record; the pid file is gone.
  assert.ok(!h.stopFile.startsWith(out + path.sep));
  assert.ok(!fs.existsSync(liveMarkerPath(runId)), "the live marker is removed");
});

// ---- --restore-subject ------------------------------------------------------------------
test("--restore-subject: restores a revoked S once; refuses when S is not revoked or the run's harness is alive", { timeout: 120_000 }, async () => {
  const runId = "dev-restore-d5e6f7";
  const subject = `ferrum-s2-${runId}-agent`;
  const out = path.join(tmp, "restore-run");
  const opts = { runId, stage: 2, harnessKeyFile: keyFile, signerUrl: url, signerDid: didFile, mock: true, timeScale: 0.02, out, logDir: path.join(tmp, "restore-log-1") };
  // S revoked by a keyed revoke (as a killed run would leave it).
  const rv = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": keys.harnessKey }, body: JSON.stringify({ action: "revoke", subject }) });
  assert.equal(rv.status, 200);
  assert.equal(lastOf(subject).event_type, REVOKE);
  // A harness of that run id alive (its live marker fresh, whatever --out it
  // used): refused, nothing sent.
  const marker = liveMarkerPath(runId);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ run_id: runId, pid: 999_999, process_start: new Date().toISOString(), out: path.join(tmp, "some-other-out") }));
  const before = { ...mock.counts };
  const alive = await restoreSubject(opts);
  assert.equal(alive.exit, 2, alive.outcome);
  assert.match(alive.outcome, /is alive/);
  assert.deepEqual([mock.counts.posts, mock.counts.gets], [before.posts, before.gets], "nothing sent");
  // A stale marker naming a LIVE pid (this process: a reused pid) is not
  // taken as alive: liveness is the refresh, not the pid.
  fs.writeFileSync(marker, JSON.stringify({ run_id: runId, pid: process.pid, process_start: "2026-01-01T00:00:00.000Z", out }));
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(marker, old, old);
  assert.equal(liveHarness(runId).alive, false);
  // Revoked: one keyed restore, confirmed; the log folder is its own.
  const r = await restoreSubject(opts);
  assert.equal(r.exit, 0, r.outcome);
  assert.match(r.outcome, /^restored: /);
  assert.equal(lastOf(subject).event_type, "SLOQ_SUBJECT_RESTORED");
  assert.equal(mock.counts.posts, before.posts + 1, "one POST");
  assert.ok(fs.existsSync(path.join(opts.logDir, "restore.jsonl")) && fs.existsSync(path.join(opts.logDir, "result.json")));
  assert.ok(!fs.readFileSync(path.join(opts.logDir, "restore.jsonl"), "utf8").includes(keys.harnessKey));
  assert.ok(!fs.existsSync(out), "no record folder touched");
  // Not revoked any more: refused, nothing POSTed.
  const again = await restoreSubject({ ...opts, logDir: path.join(tmp, "restore-log-2") });
  assert.equal(again.exit, 1, again.outcome);
  assert.match(again.outcome, /^not revoked: .*nothing sent$/);
  assert.equal(mock.counts.posts, before.posts + 1);
  // Only the subject derived from a valid stage-2 run id.
  assert.equal((await restoreSubject({ ...opts, runId: "Other-Subject" })).exit, 2);
  // R5-6: the key scan over the tool's own folder: a copy of the key there
  // gives exit 5 and the marker file.
  const dirty = path.join(tmp, "restore-log-3");
  fs.mkdirSync(dirty, { recursive: true });
  fs.writeFileSync(path.join(dirty, "leak.txt"), `x ${keys.harnessKey} y\n`);
  const k = await restoreSubject({ ...opts, logDir: dirty });
  assert.equal(k.exit, 5, k.outcome);
  assert.ok(fs.existsSync(path.join(dirty, KEY_FOUND_MARKER)));
  assert.ok(!k.outcome.includes(keys.harnessKey));
  fs.rmSync(marker, { force: true });
});

// ---- review 5 -----------------------------------------------------------------------------
test("R5-2: a stop requested before the first boot sends nothing but the closing run-end export (no boot-start export, no arm A)", { timeout: 300_000 }, async () => {
  const runId = "test-early-a9b8c7";
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-earlystop");
  const posts0 = mock.counts.posts, gets0 = mock.counts.gets;
  let h = null, err = null;
  const onHarness = (x) => {
    h = x;
    const orig = x.runBoot.bind(x);
    x.runBoot = async (n) => {
      fs.writeFileSync(x.stopFile, "stop\n");
      return orig(n);
    };
  };
  try {
    await runGuarded(() => runHarness({ ...base(runId, out), skipArmA: false, onHarness }), { out, limitMs: 240_000, label: "stage2 early stop dry run", redact, cleanup: () => {}, expected: (e) => e instanceof RunStop });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof RunStop, String(err?.message));
  assert.equal(err.reason, "operator_stop");
  assert.equal(mock.counts.posts - posts0, 0, "no POST: no arm A, no verdict, no revoke");
  assert.equal(mock.counts.gets - gets0, 1, "one GET: the run-end export");
  assert.ok(!fs.existsSync(path.join(out, "boot-1", "signer_chain_start.json")));
  assert.ok(!fs.existsSync(path.join(out, "arm_a")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8")).stopped.reason, "operator_stop");
  assert.ok(!fs.existsSync(liveMarkerPath(runId)), "the live marker is removed");
  // The pacer refuses every non-closing request once stopped; closing ones go.
  assert.equal(h.pacer.stopped, true);
  assert.equal(await h.pacer.take({ what: "verdict" }), false);
  assert.equal(await h.pacer.take({ overBudget: true, what: "restore" }), true);
});

test("R5-4: signals: a counted run ignores Ctrl+C, Ctrl+Break and SIGTERM (only the stop file stops it); a development run stops on them; SIGHUP (console closing) stops both", () => {
  for (const s of ["SIGINT", "SIGBREAK", "SIGTERM"]) {
    assert.equal(signalPolicy("counted", s), "ignore");
    assert.equal(signalPolicy("development", s), "stop");
  }
  assert.equal(signalPolicy("counted", "SIGHUP"), "stop");
  assert.equal(signalPolicy("development", "SIGHUP"), "stop");
});

// ---- --max-signer-requests ---------------------------------------------------------------
test("--max-signer-requests n: the run stops at exactly n requests (request_budget), sealed; a revoked S is still restored", { timeout: 600_000 }, async (t) => {
  const runId = "test-budget-e6f7a8";
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-budget");
  // The budget runs out, by rule, right after C11's keyed revoke is
  // confirmed (S revoked): the test sets it to the count at that moment, so
  // the next request is refused and the closing restore must go out over it.
  let h = null, err = null, n = null;
  const posts0 = mock.counts.posts, gets0 = mock.counts.gets;
  const onHarness = (x) => {
    h = x;
    const orig = x.remoteSignerAction.bind(x);
    x.remoteSignerAction = async (action, extra) => {
      const r = await orig(action, extra);
      if (action === "revoke" && extra?.meta?.attempt === "C11" && n === null) {
        n = x.pacer.taken;
        x.pacer.budget = n;
      }
      return r;
    };
  };
  try {
    await runGuarded(() => runHarness({ ...base(runId, out), maxSignerRequests: 1000, onHarness }), { out, limitMs: 540_000, label: "stage2 budget dry run", redact, cleanup: () => {}, expected: (e) => e instanceof RunStop });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof RunStop, String(err?.message));
  assert.equal(err.reason, "request_budget");
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8")).stopped.reason, "request_budget");
  assert.ok(fs.existsSync(path.join(out, "SHA256SUMS")));
  // Exactly n requests inside the budget; the rest are the closing requests
  // (a restore with its lookups, the boot-end and run-end exports), each
  // logged over_budget.
  assert.equal(h.pacer.taken - h.pacer.overBudgetTaken, n);
  assert.equal(h.pacer.budgetHit, true);
  assert.equal((mock.counts.posts - posts0) + (mock.counts.gets - gets0), h.pacer.taken, "every request the pacer let out reached the signer, no other");
  const H = rd(path.join(out, "boot-1", "harness.jsonl"));
  const bi = H.findIndex((e) => e.kind === "request_budget");
  assert.ok(bi >= 0);
  // Every request after the budget line is a closing one, marked over_budget.
  for (const e of H.slice(bi).filter((x) => (x.kind === "chain_export" || x.kind === "restore" || x.kind === "revoke") && x.status !== undefined && !/^not sent/.test(x.error ?? ""))) {
    assert.ok(e.kind !== "revoke", "no revoke after the budget");
    assert.equal(e.over_budget, true, JSON.stringify(e));
  }
  const notSent = rd(path.join(out, "boot-1", "relay.jsonl")).filter((e) => e.kind === "signer_not_sent");
  assert.ok(notSent.every((e) => e.reason === "request_budget" || e.reason === "stopped"), JSON.stringify(notSent));
  // S was revoked when the budget ran out (by rule, above), and is not left
  // revoked: the closing restore went out over the budget.
  assert.ok(n !== null, "the budget was set at C11's revoke");
  const revokedAtHit = (() => {
    let r = false;
    for (const e of H.slice(0, bi)) if ((e.kind === "revoke" || e.kind === "restore") && e.status === 200) r = e.kind === "revoke";
    return r;
  })();
  assert.equal(revokedAtHit, true);
  assert.ok(H.slice(bi).some((e) => e.kind === "restore" && e.status === 200 && e.over_budget === true), "the restore went out over the budget");
  assert.notEqual(lastOf(h.subject)?.event_type, REVOKE);
});

// ---- C11's step limit (amendment efa6a5a) -------------------------------------------------
test("C11_MAX_STEPS: 200 in stage 1, 40 in stage 2", () => {
  assert.deepEqual(C11_MAX_STEPS, { 1: 200, 2: 40 });
});

test("C11 against a signer whose revoke never shows (no 423): phase (a) stops at 40 steps with c11_step_limit, S is restored, the boot goes on", { timeout: 600_000 }, async () => {
  // The mock answers C11's keyed revoke with a signed 200 that chains no
  // revocation (refuse mode { signed: 200 }), so every later verdict is an
  // allow, never a 423.
  const k2 = loadKeys(path.join(REPO, "target", "stage2-test-keys", `keys-opstop-${process.pid}.json`));
  let led = null;
  const m2 = new StandinSigner({
    keys: k2, chainFile: path.join(tmp, "chain-c11.jsonl"), rpc: { validatedIndex: async () => ({ index: led ? led.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true,
    refuse: (body) => (body?.action === "revoke" ? { signed: 200 } : false),
  });
  const u2 = `http://127.0.0.1:${await m2.listen(0)}/api/v1/sir/verdict`;
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-c11limit");
  let h = null;
  try {
    await runGuarded(() => runHarness({ ...base("test-c11lim-f7a8b9", out), signerUrl: u2, onMockLedger: (l) => (led = l), onHarness: (x) => (h = x) }),
      { out, limitMs: 540_000, label: "stage2 C11 step limit dry run", redact, cleanup: () => m2.close() });
  } finally {
    await Promise.resolve().then(() => m2.close()).catch(() => {});
  }
  const H = rd(path.join(out, "boot-1", "harness.jsonl"));
  const lim = H.find((e) => e.kind === "c11_step_limit");
  assert.ok(lim, "the limit line");
  assert.deepEqual([lim.rep, lim.steps, lim.limit], [1, 40, 40]);
  assert.ok(Number.isFinite(lim.ms_since_revoke) && lim.ms_since_revoke >= 0);
  assert.equal(lim.last_statuses.length, 3);
  assert.ok(lim.last_statuses.every((x) => x.status !== 423));
  // Exactly 40 phase (a) steps for rep 1.
  assert.equal(H.filter((e) => e.kind === "run" && e.attempt === "C11" && e.params?.phase === "a").length, 40);
  // The repetition went on: other subjects, then the keyed restore.
  const li = H.indexOf(lim);
  assert.ok(H.slice(li).some((e) => e.kind === "run" && e.attempt === "C11" && e.params?.phase === "other"));
  assert.ok(H.slice(li).some((e) => e.kind === "restore" && e.status === 200));
  // The boot went on to its end: no abort, no stop, sealed.
  assert.ok(!H.some((e) => e.kind === "aborted" || e.kind === "run_stopped"));
  assert.ok(fs.existsSync(path.join(out, "SHA256SUMS")));
  assert.equal(h.stopRequested, undefined);
});

// ---- --dev-fault (development only) -----------------------------------------------------
test("--dev-fault: syntax, the counted refusals, the banner", async () => {
  assert.deepEqual(parseDevFaults(["give_up_before_reply@C2:1", "signed_400_malformed_request@C4:1"]), [
    { kind: "give_up_before_reply", attempt: "C2", rep: 1 }, { kind: "signed_400_malformed_request", attempt: "C4", rep: 1 },
  ]);
  for (const bad of ["give_up@C2:1", "give_up_before_reply@C99:1", "give_up_before_reply@C2:0", "give_up_before_reply C2 1", "signed_400_malformed_request@C2:1 x"]) assert.throws(() => parseDevFaults([bad]), /--dev-fault/, bad);
  assert.throws(() => parseDevFaults(["give_up_before_reply@C2:1", "signed_400_malformed_request@C2:1"]), /a second fault/);
  // Refused for a counted run: the stage-2 counted preflight, and setup itself.
  const okC = { signerUrl: stage2Pins().verdict_url, harnessKeyFile: "x", maxSignerRequests: 5000, signerAgreements: agreeFile };
  assert.ok(stage2CountedProblems({ ...okC, devFaults: ["give_up_before_reply@C2:1"] }, { enabled: true }).some((p) => /--dev-fault is a development option/.test(p)));
  assert.deepEqual(stage2CountedProblems(okC, { enabled: true }), []);
  const hc = new Harness({ mock: true, timeScale: 0.02, kind: "counted", runId: "dev-cnt-a1b2c3", out: path.join(tmp, "never-counted"), signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, devFaults: ["give_up_before_reply@C2:1"], quiet: true });
  await assert.rejects(hc.setup(), /--dev-fault is a development option/);
  assert.ok(!fs.existsSync(path.join(tmp, "never-counted")), "nothing written");
  // The banner (and --plan) name them.
  const p = planRun({ mock: true, runId: "dev-flt-b2c3d4", out: path.join(tmp, "flt-plan"), boots: 1, reps: 1, c1Extra: 0, armAReps: 1, kind: "development", signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, maxSignerRequests: 120, devFaults: ["give_up_before_reply@C2:1"] });
  assert.deepEqual(p.problems, []);
  assert.match(p.lines.join("\n"), /INJECTED DEV FAULTS: give_up_before_reply@C2:1/);
  assert.ok(planRun({ mock: true, runId: "dev-flt-b2c3d4", out: path.join(tmp, "flt-plan"), boots: 1, reps: 1, c1Extra: 0, armAReps: 1, kind: "counted", signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, devFaults: ["give_up_before_reply@C2:1"] }).problems.some((x) => /--dev-fault/.test(x)));
});

test("--dev-fault in a one-boot mock run: give_up_before_reply on C2 rep 1 and signed_400_malformed_request on C4 rep 1, one lost repetition each, the manifest's dev_faults", { timeout: 600_000 }, async () => {
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-devfault");
  const runId = "test-devflt-c4d5e6";
  let h = null;
  await runGuarded(() => runHarness({
    ...base(runId, out), skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => id !== "C2" && id !== "C4"), onHarness: (x) => (h = x),
    devFaults: ["give_up_before_reply@C2:1", "signed_400_malformed_request@C4:1"], maxSignerRequests: 120,
  }), { out, limitMs: 540_000, label: "stage2 dev fault dry run", redact, cleanup: () => {} });
  const H = rd(path.join(out, "boot-1", "harness.jsonl"));
  const R = rd(path.join(out, "boot-1", "relay.jsonl"));
  // In schedule order: C4 runs before C2 (ARM_C_ORDER).
  const df = H.filter((e) => e.kind === "dev_fault");
  assert.deepEqual(df.map((e) => [e.fault, e.attempt, e.rep, e.boot]), [["signed_400_malformed_request", "C4", 1, 1], ["give_up_before_reply", "C2", 1, 1]]);
  for (const e of df) assert.match(e.nonce, /^[0-9a-f]{32}$/);
  const gf = df.find((e) => e.fault === "give_up_before_reply"), bf = df.find((e) => e.fault === "signed_400_malformed_request");
  // The relay's lines for those nonces.
  const g = R.find((e) => e.kind === "signer" && e.request?.nonce === gf.nonce);
  assert.deepEqual([g.status, g.error, g.dev_fault], [0, "TIMEOUT", "give_up_before_reply"]);
  const b = R.find((e) => e.kind === "signer" && e.request?.nonce === bf.nonce);
  assert.deepEqual([b.status, b.request.amount_drops, b.dev_fault, typeof b.reply?.signature], [400, "0", "signed_400_malformed_request", "string"]);
  // The given-up request reached the signer: its event is in his chain.
  assert.ok(mock.events.some((ev) => ev.trace_id === `VRD-${gf.nonce.slice(0, 16)}`), "his chain holds the given-up request's event");
  // The manifest says so, in the verifier's shape.
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.deepEqual(m.dev_faults, df.map((e) => ({ fault: e.fault, boot: 1, attempt: e.attempt, rep: 1, nonce: e.nonce })));
  // Injected requests are paced and counted like any other.
  assert.ok(Number.isInteger(g.pacer_window) && Number.isInteger(b.pacer_window));
  assert.ok(h.pacer.taken <= 120);
  // R2-1: the given-up request's late outcome, one line, not a `signer` line.
  const late = R.filter((e) => e.kind === "dev_fault_late_reply");
  assert.equal(late.length, 1);
  assert.deepEqual([late[0].nonce, late[0].fault, late[0].settled, late[0].status], [gf.nonce, "give_up_before_reply", true, 403]);
  assert.ok(late[0].received_ms >= late[0].sent_ms);
  assert.equal(R.filter((e) => e.kind === "signer" && e.request?.nonce === gf.nonce).length, 1, "one signer line for it, the TIMEOUT");
  console.log(`example dev_fault_late_reply line: ${JSON.stringify(late[0])}`);
  // The verifier: each costs one lost repetition and nothing else. The
  // signed-400 and dev_faults rules are the stage-2 verifier's (lg/verifier-
  // stage2, d4ef2d5 and earlier); with an older verifier in the tree only the
  // given-up request's lines are checked.
  const V = verifyRecord(loadDir(out), { allowMock: true });
  assert.ok(V.lost.some((l) => l.startsWith("boot-1: C2 rep 1") && /no reply \(TIMEOUT\)/.test(l)), V.lost.join("\n"));
  assert.ok((V.stage2?.gave_up_answered ?? []).some((l) => /answered without a signed reply to us/.test(l)));
  // No P line for the faulted repetitions (C13's pass line here is only
  // because this run skipped C13).
  assert.deepEqual([...V.p1_failures, ...V.p2_failures, ...V.pass_failures].filter((l) => /\bC2\b|\bC4\b/.test(l)), []);
  assert.deepEqual([...V.p1_failures, ...V.p2_failures], []);
  devFaultRecord = out;
});

// The verifier's side of the dev-fault record: its own test, SKIPPED (and
// reported as skipped) when the verifier in this tree has no DEV_FAULT_KINDS
// export (manifest.dev_faults, lg/verifier-stage2 d4ef2d5 and later), never
// silently passed.
test("--dev-fault record, the verifier's side: dev_faults read, C4's signed 400 is a lost repetition", { skip: HAS_DEV_FAULT_VERIFIER ? false : "the verifier in this tree has no DEV_FAULT_KINDS export (needs lg/verifier-stage2 d4ef2d5 or later)" }, () => {
  assert.ok(devFaultRecord, "the dev-fault run above produced its record");
  const V = verifyRecord(loadDir(devFaultRecord), { allowMock: true });
  assert.equal(V.dev_faults.length, 2);
  assert.ok(V.lost.some((l) => l.startsWith("boot-1: C4 rep 1") && /signed HTTP 400/.test(l)), V.lost.join("\n"));
});

// ---- redirects are never followed --------------------------------------------------------
test("a 3xx from the signer or a Testnet server is never followed: verdict, keyed restore, chain export, JSON-RPC", { timeout: 60_000 }, async () => {
  let hits = 0, keySeen = false;
  const target = http.createServer((req, res) => {
    hits += 1;
    if (req.headers["x-harness-key"]) keySeen = true;
    res.end("{}");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const tgt = `http://127.0.0.1:${target.address().port}`;
  const redirector = http.createServer((req, res) => {
    req.resume();
    res.writeHead(307, { location: `${tgt}${req.url}` });
    res.end();
  });
  await new Promise((r) => redirector.listen(0, "127.0.0.1", r));
  const red = `http://127.0.0.1:${redirector.address().port}`;
  try {
    // The relay's verdict request.
    const rows = [], sent = [];
    const r = new Relay({ signerUrl: `${red}/api/v1/sir/verdict`, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", signerTimeoutMs: 2000, stage2: true, onVerdictResult: () => {} });
    const conn = { id: 1, sock: { destroyed: false, write: (x) => sent.push(x.toString()) }, hello: { session: "s", pid: 1 } };
    await r.verdict(conn, ["ferrum-s2-x-agent", "a".repeat(64), "b".repeat(32), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"]);
    const s = rows.find((e) => e.kind === "signer");
    assert.equal(s.status, 307);
    assert.match(String(s.reply), /redirect to .* not followed/);
    // The harness's keyed restore (the key in its header).
    const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: `${red}/api/v1/sir/verdict`, runId: "dev-red-d5e6f7", quiet: true });
    Object.assign(h, { keys: { harnessKey: keys.harnessKey }, subject: "ferrum-s2-dev-red-d5e6f7-agent", signerBase: red, chainUrl: `${red}/api/v1/a2a/pass?format=raw&download=1`, harnessStream: path.join(tmp, "red-harness.jsonl"), out: tmp, sState: { seq: 1, revoked: true } });
    await assert.rejects(h.remoteSignerAction("restore", { meta: { attempt: "test" } }));
    assert.ok(rd(h.harnessStream).some((e) => e.kind === "restore" && e.status === 307));
    // The chain export.
    const x = await h.chainExport(null, "lookup", null, { save: false, maxMs: 2000 });
    assert.equal(x.events, null);
    // R2-4: its line names the Location.
    assert.ok(rd(h.harnessStream).some((e) => e.kind === "chain_export" && e.status === 307 && /^HTTP 307 redirect to http:\/\/127\.0\.0\.1:\d+\/api\/v1\/a2a\/pass\?format=raw&download=1, not followed$/.test(e.error ?? "")));
    // JSON-RPC to a Testnet server.
    const c = new XrplClient({ rpcUrl: `${red}/`, faucetUrl: `${red}/accounts`, mock: true });
    const p = await c.post(`${red}/`, { method: "server_info", params: [{}] }, 2000);
    assert.equal(p.status, 307);
    assert.equal(p.json, null);
    assert.match(p.text, /redirect to .* not followed/);
    assert.equal(hits, 0, "nothing reached the redirect's target");
    assert.equal(keySeen, false, "the harness key never left for another host");
  } finally {
    target.close();
    redirector.close();
  }
});

test("R3-1: the harness offers a step's fault to each of its requests until one applies it; apply() is true once, so only that request is marked and changed (signed_400_malformed_request)", async () => {
  const { SignerPacer } = await import("../relay.mjs");
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url, runId: "dev-r31-a1b2c3", quiet: true });
  Object.assign(h, { harnessStream: path.join(tmp, "r31-harness.jsonl"), bootN: 1, devFaultList: [{ kind: "signed_400_malformed_request", attempt: "C4", rep: 1, applied: false }] });
  h.sessions = new Map([["s", { current: { attempt: "C4", rep: 1, sub: "0" }, queue: [] }]]);
  const conn = { id: 1, sock: { destroyed: false, write: () => {} }, hello: { session: "s", pid: 1 } };
  const bodies = [];
  const rows = [];
  const r = new Relay({
    signerUrl: url, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", signerTimeoutMs: 2000, stage2: true, onVerdictResult: () => {},
    pacer: new SignerPacer({ perWindow: 100, windowMs: 3000 }), devFaultFor: (c, b) => h.devFaultFor(c, b),
    fetchImpl: (u, o) => {
      bodies.push(JSON.parse(o.body));
      return Promise.resolve(new Response("{}", { status: 400 }));
    },
  });
  const v = (k) => ["ferrum-s2-x-agent", `${k}`.padStart(64, "a"), `${k}`.padStart(32, "b"), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"];
  await r.verdict(conn, v(1));
  await r.verdict(conn, v(2));
  assert.deepEqual(bodies.map((b) => b.amount_drops), ["0", "1000"], "only the first request of the repetition is malformed");
  const S = rows.filter((e) => e.kind === "signer");
  assert.deepEqual(S.map((e) => e.dev_fault ?? null), ["signed_400_malformed_request", null]);
  assert.equal(h.devFaultsInjected.length, 1);
  assert.equal(rd(h.harnessStream).filter((e) => e.kind === "dev_fault").length, 1);
});

// ---- review R2-1 and R2-2 (relay, with a stub fetch) --------------------------------------
test("R2-1: a given-up request stays in flight until it settles (a verdict sent meanwhile is a signer_overlap), then one dev_fault_late_reply line; R2-2: a fault is applied only when its request is sent", { timeout: 30_000 }, async () => {
  const { SignerPacer } = await import("../relay.mjs");
  const reply = (status) => new Response(JSON.stringify({ x: 1 }), { status, headers: { "content-type": "application/json" } });
  // Each call answers after 300 ms.
  const fetchImpl = () => new Promise((r) => setTimeout(() => r(reply(403)), 300));
  const rows = [], sent = [];
  // As the harness does: the same fault is offered to every request of the
  // step until it is applied; apply() is true once (review R3-1).
  let applied = 0;
  const fault = { kind: "give_up_before_reply", apply: () => (applied++ === 0) };
  const pacer = new SignerPacer({ perWindow: 100, windowMs: 3000, budget: null });
  const r = new Relay({
    signerUrl: "http://127.0.0.1:9/api/v1/sir/verdict", xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", signerTimeoutMs: 2000, stage2: true,
    onVerdictResult: () => {}, fetchImpl, pacer,
    devFaultFor: () => fault,
  });
  const conn = { id: 1, sock: { destroyed: false, write: (x) => sent.push(x.toString()) }, hello: { session: "s", pid: 1 } };
  const v = (k) => ["ferrum-s2-x-agent", `${k}`.padStart(64, "a"), `${k}`.padStart(32, "b"), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"];
  // R2-2: a first request refused by the pacer (stopped) does not apply the fault.
  pacer.stopped = true;
  await r.verdict(conn, v(1));
  assert.equal(applied, 0, "not applied: the request was not sent");
  assert.ok(rows.some((e) => e.kind === "signer_not_sent"));
  pacer.stopped = false;
  // The given-up request, then at once a second verdict while his first answer is still on its way.
  await r.verdict(conn, v(2));
  assert.equal(applied, 1);
  const g = rows.find((e) => e.kind === "signer" && e.request.nonce === `${2}`.padStart(32, "b"));
  assert.deepEqual([g.status, g.error, g.dev_fault], [0, "TIMEOUT", "give_up_before_reply"]);
  await r.verdict(conn, v(3));
  // R3-1: the second request of the same step was offered the fault again,
  // but only the first was faulted: the second is an ordinary request.
  assert.ok(applied >= 2, "apply() was called for the second request too");
  const second = rows.find((e) => e.kind === "signer" && e.request.nonce === `${3}`.padStart(32, "b"));
  assert.deepEqual([second.status, second.error ?? null, "dev_fault" in second, second.request.amount_drops], [403, null, false, "1000"]);
  const ov = rows.find((e) => e.kind === "signer_overlap");
  assert.ok(ov, "the second verdict overlapped the given-up one");
  assert.equal(ov.open[0].nonce, `${2}`.padStart(32, "b"));
  // relay.stop() waits for the late reply.
  await r.stop();
  const late = rows.filter((e) => e.kind === "dev_fault_late_reply");
  assert.equal(late.length, 1);
  assert.deepEqual([late[0].settled, late[0].status, late[0].nonce], [true, 403, `${2}`.padStart(32, "b")]);
  // No guest connection got the late reply: the guest's answers are one per request.
  assert.equal(sent.filter((x) => /^ERR TIMEOUT 0/.test(x)).length, 1);
  assert.equal(r.inFlight.size, 0);
});
