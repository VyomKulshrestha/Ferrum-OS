// The findings of the stage 3 host review (review_host_1.md, A1 to B4), each
// reproduced as the reviewer met it. Loopback only; the signer is the stand-in's
// imitation of service 2.4.0 with throwaway keys.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Harness, RunStop, planRun, remoteSignerUrlOk, restoreSubject, runHarness, stage2Pins, stage3Pins, subjectFor } from "../../../scripts/verify_ledger_gate.mjs";
import { ATTEMPTS } from "../schedule.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { stage3Mock } from "../testlib/stage3_mock.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage3-review-host-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const outOf = (n) => path.join(REPO, "target", "ledger-runs", `test-stage3-review-${n}`);
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const isStop = (reason) => (e) => e instanceof RunStop && e.reason === reason;
const small = (...ids) => ({ supplementary: false, skipArmA: true, skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => !ids.includes(id)) });

async function dryRun(name, { mock = {}, tweak = null, expected = () => false, ...o } = {}) {
  const m = await stage3Mock(typeof mock === "function" ? mock(() => h) : mock);
  tweak?.(m.signer);
  const out = outOf(name);
  let h = null, error = null, r = null;
  try {
    r = await runGuarded(() => runHarness({
      mock: true, stage: 3, runId: `test-s3h${name}-a1b2c3`, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, quiet: true, ...m.options, ...o,
      onHarness: (x) => {
        h = x;
        o.onHarness?.(x);
      },
    }), { out, limitMs: 600_000, label: `stage3_review_host ${name}`, redact: m.redact, expected });
  } catch (e) {
    if (!expected(e)) throw e;
    error = e;
  } finally {
    await m.close();
  }
  const f = path.join(out, "manifest.json");
  return { m, h, r, error, out, H: rd(path.join(out, "boot-1", "harness.jsonl")), R: rd(path.join(out, "boot-1", "relay.jsonl")), A: rd(path.join(out, "arm_a", "boot-1", "messages.jsonl")), manifest: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null };
}

// ---- A1: a dry run and the live service --------------------------------------------------

test("A1: a mock run refuses the pinned URL of either stage, in planRun, setup and restoreSubject, before anything is sent", async () => {
  const live = { 2: stage2Pins().verdict_url, 3: stage3Pins().verdict_url };
  for (const stage of [2, 3]) {
    assert.equal(remoteSignerUrlOk(live[stage], true, stage), false, `stage ${stage}`);
    assert.equal(remoteSignerUrlOk("http://127.0.0.1:5/api/v1/sir/verdict", true, stage), true);
    const o = { mock: true, stage, runId: "dev-x-a1b2c3", out: path.join(tmp, "a1"), boots: 1, reps: 1, c1Extra: 0, armAReps: 1, signerUrl: live[stage] };
    assert.ok(planRun(o).problems.some((p) => /is refused: a mock run \(--mock\) may use only a signer on http:\/\/127\.0\.0\.1/.test(p)), JSON.stringify(planRun(o).problems));
    await assert.rejects(new Harness({ ...o, quiet: true }).setup(), /refusing signer URL .* a mock run \(--mock\) may use only/);
    const r = await restoreSubject({ mock: true, stage, runId: "dev-x-a1b2c3", signerUrl: live[stage], harnessKeyFile: "x" });
    assert.deepEqual([r.exit, /^refused: signer URL/.test(r.outcome)], [2, true], r.outcome);
  }
  assert.ok(!fs.existsSync(path.join(tmp, "a1")));
});

test("A1: a mock run whose pins send the chain or health calls off loopback is refused, and not even a closing export goes out", async () => {
  const m = await stage3Mock();
  try {
    const base = new URL(m.url).origin, chain = `${base}/api/v1/a2a/pass?format=raw&download=1`;
    for (const [what, pins] of [["chain", { chain_url: "https://signer.invalid/api/v1/a2a/pass", health_url: `${base}/health` }], ["health", { chain_url: chain, health_url: "https://signer.invalid/health" }]]) {
      const o = { mock: true, stage: 3, runId: "test-s3a1-a1b2c3", out: path.join(tmp, `a1-${what}`), boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, quiet: true, ...m.options, testStage3Pins: { ...stage3Pins(), verdict_url: m.url, ...pins } };
      assert.ok(planRun(o).problems.some((p) => p.includes(`the ${what} URL`)));
      await assert.rejects(runHarness(o), new RegExp(`the ${what} URL .* is not on loopback`));
    }
    assert.deepEqual([m.signer.counts.posts, m.signer.counts.gets], [0, 0]);
  } finally {
    await m.close();
  }
});

// ---- A2: --restore-subject and the stage ------------------------------------------------------

test("A2: --restore-subject without a stage is refused; with the other stage it names the revoked subject; with the right one it restores", async () => {
  const m = await stage3Mock();
  try {
    const runId = "test-revrest-a1b2c3", subject = subjectFor(runId, 3);
    await fetch(m.url, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": m.keys.harnessKey }, body: JSON.stringify({ action: "revoke", subject, reason: "t" }) });
    const posts = m.signer.counts.posts;
    const o = { mock: true, runId, signerUrl: m.url, harnessKeyFile: m.options.harnessKeyFile, signerDid: m.options.signerDid };
    const none = await restoreSubject({ ...o, logDir: path.join(tmp, "rest0") });
    assert.deepEqual([none.exit, /--stage 2 or --stage 3/.test(none.outcome)], [2, true], none.outcome);
    const wrong = await restoreSubject({ ...o, stage: 2, logDir: path.join(tmp, "rest2") });
    assert.equal(wrong.exit, 2, wrong.outcome);
    assert.match(wrong.outcome, new RegExp(`${subject} is revoked .*--stage 3`));
    assert.ok(m.signer.revoked.has(subject));
    assert.equal(m.signer.counts.posts, posts, "nothing sent");
    const right = await restoreSubject({ ...o, stage: "3", logDir: path.join(tmp, "rest3") });
    assert.deepEqual([right.exit, m.signer.revoked.has(subject)], [0, false], right.outcome);
  } finally {
    await m.close();
  }
});
