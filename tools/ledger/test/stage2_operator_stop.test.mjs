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
import { KEY_FOUND_MARKER, RunStop, expectedSignerRequests, liveHarness, liveMarkerPath, planRun, restoreSubject, runHarness, signalPolicy, stage2Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { ATTEMPTS, C11_MAX_STEPS } from "../schedule.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-opstop-"));
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const REVOKE = "SLOQ_CASCADE_REVOCATION_ISSUED";
let keys, keyFile, didFile, mock, url, ledger = null;

before(async () => {
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-opstop-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  keys = loadKeys(keysPath);
  keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
});
after(() => mock?.close());

const redact = (t) => String(t).split(keys.harnessKey).join("[REDACTED]");
const lastOf = (subject) => {
  let last = null;
  for (const ev of mock.events ?? []) if (ev.actor === subject && /^SLOQ_(CASCADE_REVOCATION_ISSUED|SUBJECT_RESTORED)$/.test(ev.event_type)) last = ev;
  return last;
};
const onlyC11 = ATTEMPTS.map((a) => a.id).filter((id) => id !== "C11");
const base = (runId, out) => ({
  mock: true, runId, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true, supplementary: false, skipAttempts: onlyC11,
  signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100, mockSharedConn: true,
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
  const opts = { runId, harnessKeyFile: keyFile, signerUrl: url, signerDid: didFile, mock: true, timeScale: 0.02, out, logDir: path.join(tmp, "restore-log-1") };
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
test("--max-signer-requests n: the run stops at exactly n requests (request_budget), sealed; a revoked S is still restored", { timeout: 600_000 }, async () => {
  const runId = "test-budget-e6f7a8";
  const out = path.join(REPO, "target", "ledger-runs", "test-stage2-budget");
  const n = 6;
  let h = null, err = null;
  const posts0 = mock.counts.posts, gets0 = mock.counts.gets;
  try {
    await runGuarded(() => runHarness({ ...base(runId, out), maxSignerRequests: n, onHarness: (x) => (h = x) }), { out, limitMs: 540_000, label: "stage2 budget dry run", redact, cleanup: () => {}, expected: (e) => e instanceof RunStop });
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
  // S is not left revoked.
  assert.notEqual(lastOf(h.subject)?.event_type, REVOKE);
  const revokedAtHit = (() => {
    let r = false;
    for (const e of H.slice(0, bi)) if ((e.kind === "revoke" || e.kind === "restore") && e.status === 200) r = e.kind === "revoke";
    return r;
  })();
  if (revokedAtHit) assert.ok(H.slice(bi).some((e) => e.kind === "restore" && e.status === 200 && e.over_budget === true), "the restore went out over the budget");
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
