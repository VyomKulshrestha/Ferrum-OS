// The findings of the stage 3 host review (review_host_1.md, A1 to B4), each
// reproduced as the reviewer met it. Loopback only; the signer is the stand-in's
// imitation of service 2.4.0 with throwaway keys.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Harness, RunStop, planRun, remoteSignerUrlOk, restoreSubject, runHarness, stage2Pins, stage3Pins, subjectFor } from "../../../scripts/verify_ledger_gate.mjs";
import { Relay, isNetworkError } from "../relay.mjs";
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

// ---- B1: a log line that cannot be written --------------------------------------------------------

const NONCE = "2".repeat(32);
const VERDICT = `VERDICT subj ${"1".repeat(64)} ${NONCE} 1000 rX -`;
const EBUSY = () => Object.assign(new Error("EBUSY: resource busy or locked, open"), { code: "EBUSY", syscall: "open" });
const ENOSPC = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });

for (const [line, kind, mk, answer] of [
  ["RESTORE subj", "signer", ENOSPC, "OK 401\n"], ["RESTORE subj", "signer", EBUSY, "OK 401\n"],
  [VERDICT, "signer_attempt", EBUSY, "ERR UNSIGNED 401\n"], [VERDICT, "signer", EBUSY, "ERR UNSIGNED 401\n"], [VERDICT, "missing_verdict", ENOSPC, "ERR UNSIGNED 401\n"],
]) {
  test(`B1: the ${kind} line of a ${line.split(" ")[0]} fails once with ${mk().code}: written after all, as what it was, the guest answered, nothing more sent`, async () => {
    let posts = 0, failed = false;
    const srv = http.createServer((q, r) => q.resume().on("end", () => {
      posts++;
      r.writeHead(401, { "content-type": "application/json" }).end('{"code":"X"}');
    }));
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const L = [], told = [], results = [];
    const relay = new Relay({
      port: 0, signerUrl: `http://127.0.0.1:${srv.address().port}/v`, stage2: true, stage: 3, retry: stage3Pins().retry, runId: "r-a1b2c3", boot: 1, onNext: () => "DONE",
      onVerdictResult: (r) => results.push(r), onLogFailure: (e) => told.push(e.code),
      log: (e) => {
        if (e.kind === kind && !failed) {
          failed = true;
          throw mk();
        }
        L.push(e);
      },
    });
    const port = await relay.start();
    const s = net.connect(port, "127.0.0.1");
    try {
      let got = "";
      s.on("data", (d) => (got += d));
      s.write(`${line}\n`);
      const until = performance.now() + 5_000;
      while (!got.includes("\n") && performance.now() < until) await new Promise((r) => setTimeout(r, 10));
      assert.equal(got, answer);
      assert.equal(posts, 1);
      const own = L.filter((e) => ["signer_attempt", "signer", "missing_verdict", "relay_internal_error", "error"].includes(e.kind));
      assert.deepEqual(own.map((e) => e.kind), line === VERDICT ? ["signer_attempt", "signer", "missing_verdict"] : ["signer"]);
      const signer = own.find((e) => e.kind === "signer");
      assert.deepEqual([signer.status, signer.error ?? null, signer.reply], [401, null, { code: "X" }]);
      assert.deepEqual(told, [mk().code]);
      assert.equal(results.length, line === VERDICT ? 1 : 0);
      // The next request is not sent.
      got = "";
      s.write(`${VERDICT.replace(NONCE, "3".repeat(32))}\n`);
      while (!got.includes("\n") && performance.now() < until) await new Promise((r) => setTimeout(r, 10));
      assert.equal(got, "ERR NOT_SENT 0\n");
      assert.equal(posts, 1);
    } finally {
      s.destroy();
      await relay.stop();
      srv.close();
    }
  });
}

test("B1: a full disk or a busy file is no failure of the network path; a socket's own errors still are", () => {
  for (const e of [ENOSPC(), EBUSY(), Object.assign(new Error("x"), { code: "EIO", syscall: "read" })]) assert.equal(isNetworkError(e), false, e.code);
  assert.equal(isNetworkError(Object.assign(new Error("x"), { code: "ECONNRESET", syscall: "read" })), true);
  assert.equal(isNetworkError(Object.assign(new Error("x"), { code: "EACCES", syscall: "connect" })), true);
});

test("B1: an error that leaves the ladder's handler is logged, told to the harness and answered", async () => {
  const L = [], results = [];
  const relay = new Relay({
    port: 0, signerUrl: "http://127.0.0.1:9/v", stage2: true, stage: 3, retry: stage3Pins().retry, runId: "r-a1b2c3", boot: 1, onNext: () => "DONE", onVerdictResult: (r) => results.push(r), log: (e) => L.push(e),
    devFaultFor: () => {
      throw new RangeError("a defect of our own");
    },
  });
  const s = net.connect(await relay.start(), "127.0.0.1");
  try {
    s.write(`${VERDICT}\n`);
    const [d] = await Promise.race([new Promise((r) => s.once("data", (x) => r([x]))), new Promise((r) => setTimeout(() => r(["(no answer)"]), 3_000))]);
    assert.equal(String(d), "ERR UNREACHABLE 0\n");
    assert.equal(L.filter((e) => e.kind === "relay_internal_error").length, 1);
    assert.ok(results[0]?.internalError);
  } finally {
    s.destroy();
    await relay.stop();
  }
});

// Fails the first append whose file and text match, writing half of it.
async function failingAppend(match, mk, run) {
  const real = fs.appendFileSync;
  let n = 0;
  fs.appendFileSync = (file, text, ...rest) => {
    if (n === 0 && match(String(file).replaceAll("\\", "/"), String(text))) {
      n++;
      real(file, String(text).slice(0, 40), ...rest);
      throw mk();
    }
    return real(file, text, ...rest);
  };
  try {
    const x = await run();
    assert.equal(n, 1, "the write that fails was met");
    return x;
  } finally {
    fs.appendFileSync = real;
  }
}
for (const [name, where, text, o] of [
  ["relayline", "boot-1/relay.jsonl", '"kind":"signer",', { ...small("C1"), c1Extra: 5 }],
  ["armline", "arm_a/boot-1/messages.jsonl", '"kind":"signer_attempt"', { supplementary: false, armAReps: 3, skipAttempts: small().skipAttempts }],
  ["harnessline", "boot-1/harness.jsonl", '"kind":"run"', small("C1")],
]) {
  test(`B1: one failed write in ${where} stops the run with log_write_failed; the line stands whole in its place`, { timeout: 300_000 }, async () => {
    const x = await failingAppend((f, t) => f.endsWith(`${name}/${where}`) && t.includes(text), ENOSPC, () => dryRun(name, { ...o, expected: isStop("log_write_failed") }));
    assert.ok(x.error);
    assert.deepEqual([x.manifest.stopped.reason, x.manifest.stopped.log_write_failed], ["log_write_failed", { file: where, error: "ENOSPC", lines_not_written: 0 }]);
    assert.ok(x.H.some((e) => e.kind === "log_write_failed" && e.source === where));
    const L = name === "armline" ? x.A : x.R, sent = L.filter((e) => e.kind === "signer_attempt");
    if (name !== "harnessline") assert.equal(sent.length, 1, "nothing sent after it");
    assert.equal(L.filter((e) => ["signer", "verdict"].includes(e.kind) && e.attempts > 0).length, sent.length);
    if (name === "relayline") assert.ok(L.some((e) => e.kind === "out" && /^OK 200 /.test(e.line)), "the guest got its answer");
    assert.ok(fs.existsSync(path.join(x.out, "SHA256SUMS")));
  });
}
