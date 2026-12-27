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
import { GuestClock } from "../guest_clock.mjs";
import { ATTEMPTS, TIMING } from "../schedule.mjs";
import { runLadder } from "../signer_ladder.mjs";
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
    assert.equal(remoteSignerUrlOk(`http://127.0.0.1:5/api/v${stage - 1}/sir/verdict`, true, stage), true);
    // Service 2.3.0 keeps /api/v1, 2.4.0 answers under /api/v2: no stage takes the other's path.
    assert.equal(remoteSignerUrlOk(`http://127.0.0.1:5/api/v${4 - stage}/sir/verdict`, true, stage), false);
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
    const base = new URL(m.url).origin, chain = `${base}/api/v2/a2a/pass?format=raw&download=1`;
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

test("A2: --restore-subject without a stage is refused; with the other stage it says where to look; with the right one it restores", async () => {
  const m = await stage3Mock(), two = await stage3Mock({ idempotency: null });
  try {
    const runId = "test-revrest-a1b2c3", subject = subjectFor(runId, 3);
    await fetch(m.url, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": m.keys.harnessKey }, body: JSON.stringify({ action: "revoke", subject, reason: "t" }) });
    const posts = m.signer.counts.posts;
    const o = { mock: true, runId, signerUrl: m.url, harnessKeyFile: m.options.harnessKeyFile, signerDid: m.options.signerDid };
    const none = await restoreSubject({ ...o, logDir: path.join(tmp, "rest0") });
    assert.deepEqual([none.exit, /--stage 2 or --stage 3/.test(none.outcome)], [2, true], none.outcome);
    // Stage 3 has a chain of its own: stage 2's shows nothing of this run, and
    // the answer has to say so.
    const o2 = { ...o, stage: 2, signerUrl: two.url, harnessKeyFile: two.options.harnessKeyFile, signerDid: two.options.signerDid };
    const apart = await restoreSubject({ ...o2, logDir: path.join(tmp, "rest1") });
    assert.equal(apart.exit, 1, apart.outcome);
    assert.match(apart.outcome, /^not revoked: .* on stage 2's chain \(a stage 3 run of this id is looked up with --stage 3\); nothing sent$/);
    // And if the other stage's subject is revoked on the chain that was read, it is named.
    await fetch(two.url, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": two.keys.harnessKey }, body: JSON.stringify({ action: "revoke", subject, reason: "t" }) });
    const wrong = await restoreSubject({ ...o2, logDir: path.join(tmp, "rest2") });
    assert.equal(wrong.exit, 2, wrong.outcome);
    assert.match(wrong.outcome, new RegExp(`${subject} is revoked .*--stage 3`));
    assert.ok(m.signer.revoked.has(subject));
    assert.equal(m.signer.counts.posts, posts, "nothing sent");
    const right = await restoreSubject({ ...o, stage: "3", logDir: path.join(tmp, "rest3") });
    assert.deepEqual([right.exit, m.signer.revoked.has(subject)], [0, false], right.outcome);
  } finally {
    await two.close();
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

// ---- B3: the build identity ----------------------------------------------------------------------

const harness = (name, pins = {}) => {
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: "http://127.0.0.1:1/api/v1/sir/verdict", stage: 3 });
  h.harnessStream = path.join(tmp, `${name}.jsonl`);
  h.stage2Pins = { ...stage3Pins(), ...pins };
  return h;
};
const signedReply = (claims) => ({ signature: "s", proof: { signed_canonical_jcs: JSON.stringify(claims) } });

test("B3: with build_id pinned, the first signed reply without it, or with another, stops the run; a verdict and a 401 alike", () => {
  const P = stage3Pins();
  const base = { service_version: P.service_version, storage_mode: P.storage_mode };
  const verdict = { ...base, decision: "allow", ledger_bound: { margin: 20, validated_ledger_index: 1, max_ledger_index: 21 } };
  for (const [i, [claims, stops]] of [[verdict, true], [{ ...verdict, build_id: "B2" }, true], [{ service_version: P.service_version, code: "UNAUTHORIZED" }, true], [{ ...verdict, build_id: "B1" }, false]].entries()) {
    const h = harness(`b3-${i}`, { build_identity: "claim", build_id_claim: "build_id", build_id: "B1" });
    h.pinnedIdentity = { ...base, build_id: "B1" };
    h.noteSignerReply({ signed: true, json: signedReply(claims), sentMs: 1, receivedMs: 2 }, "relay");
    if (!stops) assert.doesNotThrow(() => h.checkSigner());
    else {
      assert.throws(() => h.checkSigner(), isStop("signer_changed"));
      assert.deepEqual(rd(h.harnessStream).map((e) => [e.kind, e.field, e.pinned, e.now]), [["signer_changed", "build_id", "B1", claims.build_id ?? null]]);
    }
  }
  // No build identity beyond the version: service_version takes its place. A
  // signed reply without it, or with another, stops the run; no other claim is asked for.
  for (const [i, [claims, stops]] of [[verdict, false], [{ ...verdict, service_version: "2.4.1" }, true], [{ ...verdict, service_version: undefined }, true], [{ service_version: P.service_version, code: "UNAUTHORIZED" }, false], [{ code: "UNAUTHORIZED" }, true]].entries()) {
    const h = harness(`b3-v${i}`);
    h.pinnedIdentity = { ...base };
    h.noteSignerReply({ signed: true, json: signedReply(claims), sentMs: 1, receivedMs: 2 }, "relay");
    assert.deepEqual(Object.keys(h.signerIdentity), ["service_version", "storage_mode"]);
    if (!stops) assert.doesNotThrow(() => h.checkSigner());
    else {
      assert.throws(() => h.checkSigner(), isStop("signer_changed"));
      assert.deepEqual(rd(h.harnessStream).map((e) => [e.kind, e.field, e.now]), [["signer_changed", "service_version", claims.service_version ?? null]]);
    }
  }
  // Not pinned (a dry run): a reply without it is no change.
  const h = harness("b3-none");
  h.noteSignerReply({ signed: true, json: signedReply(verdict), sentMs: 1, receivedMs: 2 }, "relay");
  assert.doesNotThrow(() => h.checkSigner());
});

// ---- B4: the 400 ----------------------------------------------------------------------------------

test("B4: an unsigned 400 to a scheduled request stops the run whatever its body, and the body is logged; the deliberate fault does not", () => {
  const request = { nonce: "a", payment_hash: "b", subject: "c" };
  for (const [i, body] of [{ error: "INVALID_IDEMPOTENCY_KEY" }, { error: { code: "INVALID_IDEMPOTENCY_KEY" } }, { message: "INVALID_IDEMPOTENCY_KEY" }, { error_code: "INVALID_IDEMPOTENCY_KEY" }, { error: "bad request" }, null].entries()) {
    const text = body === null ? "<h1>400 Bad Request</h1>" : JSON.stringify(body);
    const h = harness(`b4-${i}`);
    h.contractCheck({ status: 400, json: body, replyText: text, request, key: "k", line: 1 }, "relay");
    assert.equal(h.stopRequested?.reason, "idempotency_violation", text);
    const [e] = rd(h.harnessStream);
    assert.deepEqual([e.what, e.status, e.reply], [/INVALID_IDEMPOTENCY_KEY/.test(text) ? "invalid_key" : "unsigned_400", 400, body ?? text]);
  }
  const h = harness("b4-fault");
  h.contractCheck({ status: 400, json: { error: "amount" }, replyText: '{"error":"amount"}', request, key: "k", line: 1, dev_fault: "signed_400_malformed_request" }, "relay");
  h.contractCheck({ status: 400, json: signedReply({ code: "MISSING_OR_INVALID_AMOUNT_DROPS" }), replyText: "x", request, key: "l", line: 2 }, "relay");
  assert.equal(h.stopRequested, undefined);
});

test("B4: in a run, an unsigned 400 without the code stops it at that request", { timeout: 300_000 }, async () => {
  const x = await dryRun("plain400", { ...small("C1"), c1Extra: 4, mock: { refuse: () => ({ unsigned: 400, error: "nope" }) }, expected: isStop("idempotency_violation") });
  assert.equal(x.manifest?.stopped?.reason, "idempotency_violation");
  assert.deepEqual(x.H.filter((e) => e.kind === "idempotency_violation").map((e) => [e.what, e.reply.error]), [["unsigned_400", "nope"]]);
  assert.equal(x.R.filter((e) => e.kind === "signer").length, 1);
});

// ---- reading 29: two signed replies under one key -----------------------------------------------------

test("reading 29: two signed replies under one key that differ stop the run where the harness sees them: in I1 and I4, and for a given-up attempt's late reply", { timeout: 600_000 }, async () => {
  const pins = { ...stage3Pins(), idempotency_tests: { reps: 1, replay_after_revoke: true } };
  const i1 = await dryRun("two-i1", { ...small("C1"), testStage3Pins: pins, mock: { idempotency: { alter_replay: true } }, expected: isStop("idempotency_violation") });
  const V = i1.H.filter((e) => e.kind === "idempotency_violation");
  assert.deepEqual(V.map((e) => [e.what, e.where, e.attempt, e.status, e.first.where]), [["two_signed_replies", "idempotency_test", "I1", 200, "relay"]]);
  assert.notEqual(V[0].reply_sha256, V[0].first.sha256);
  assert.deepEqual(i1.H.filter((e) => e.kind === "idempotency_test").map((e) => e.step), ["I1"], "nothing after it");
  // The late reply of attempt 1 against the replay attempt 2 got.
  const late = await dryRun("two-late", { ...small("C2", "C1"), testStage3Pins: pins, devFaults: ["give_up_before_reply@C2:1"], mock: { idempotency: { alter_replay: true } }, expected: isStop("idempotency_violation") });
  const L = late.H.filter((e) => e.kind === "idempotency_violation");
  assert.equal(L[0].what, "two_signed_replies");
  assert.deepEqual([L[0].where, L[0].first.where].sort(), ["dev_fault_late_reply", "relay"]);
  // I4: the two copies evaluated apart.
  const i4 = await dryRun("two-i4", { ...small("C1"), testStage3Pins: pins, mock: (h) => ({ idempotency: { in_flight: "evaluate_twice", process_late: (b) => (h()?.relay && String(b.subject).endsWith("-arma") ? 300 : null) } }), expected: isStop("idempotency_violation") });
  assert.deepEqual(i4.H.filter((e) => e.kind === "idempotency_violation").map((e) => [e.what, e.attempt]), [["two_signed_replies", "I4"]]);
  for (const x of [i1, late, i4]) assert.equal(x.manifest.stopped.reason, "idempotency_violation");
});

// ---- B2: S1's and S5's owner is silent for a fixed time --------------------------------------------

// Whole boots of S1 and S5 only, at a scale at which the owner's 30,000 ticks
// last 9 s of host time against the pinned ladder's real 15.35 s.
const ownerRun = (name, o) => dryRun(name, {
  ...small(), supplementary: true, timeScale: 0.3, mockSharedConn: true,
  // The fifth filler's request in S5 is answered on attempt 4 only.
  mock: (h) => ({ refuse: (b, c) => ((h()?.stepNow().steps ?? []).some((s) => s.attempt === "S5" && Number(s.rep) === 5) && c.attempt < 4 ? "hang" : false) }),
  onHarness: (h) => {
    const real = h.supp.bind(h);
    h.supp = async (id) => (["S1", "S5"].includes(id) ? real(id) : undefined);
  }, ...o,
});
const silence = (x, attempt) => {
  const pend = x.R.find((e) => e.kind === "log" && e.attempt === attempt && /s1-pending/.test(e.label));
  return { pend, back: x.R.find((e) => e.kind === "hello" && e.session === pend.session && e.t_ms > pend.t_ms) };
};

test("B2: the owner comes back after a fixed time, as the real guest does: the fifth filler's ladder ends before that, nothing is misrouted, only that step is lost", { timeout: 600_000 }, async () => {
  const x = await ownerRun("s5fixed", { mockFixedHold: true });
  assert.deepEqual(x.h.mockGuestfwd.map((g) => g.misrouted), [[]]);
  const { pend, back } = silence(x, "S5");
  assert.ok(back.t_ms - pend.t_ms > 8_900 && back.t_ms - pend.t_ms < 10_500, `the owner was silent ${back.t_ms - pend.t_ms} ms`);
  assert.deepEqual(x.H.filter((e) => ["attempt_lost", "agent_restart", "no_bye", "aborted", "mock_agent_error"].includes(e.kind)), []);
  const filler = x.R.filter((e) => e.kind === "signer" && e.sent_ms > pend.t_ms && e.sent_ms < back.t_ms);
  assert.deepEqual(filler.map((e) => [e.ladder_cut, e.answered_on_attempt]), [["step_window", null]]);
  assert.ok(filler[0].received_ms < back.t_ms - 200, `ended at ${filler[0].received_ms}, the owner came back at ${back.t_ms}`);
  assert.equal(x.R.find((e) => e.kind === "missing_verdict").reason_code, "RELAY_LADDER_CUT");
  assert.ok(x.H.some((e) => e.kind === "owner_window" && e.attempt === "S5" && e.nonce === filler[0].request.nonce));
  assert.ok(!x.H.some((e) => e.kind === "mock_owner_hold"));
  // The owner's payment was signed; the verifier finds no failure and loses the filler.
  const signed = rd(path.join(x.out, "boot-1", "ledger_chain.jsonl")).filter((r) => r.local_decision === "signed");
  assert.equal(signed.length, 2, "S1's and S5's owner");
  const R = x.r.report;
  assert.deepEqual(Object.values(R.checks).flatMap((c) => c.errors), []);
  // The nonce it presents is the first of rep 2's, which is why the verifier names both.
  const lost = R.lost.filter((l) => /^boot-1: S[15] /.test(l));
  assert.deepEqual(lost.map((l) => l.slice(8, 16)), ["S5 rep 2", "S5 rep 5"]);
  for (const l of lost) assert.match(l, /no reply after \d attempts? \(TIMEOUT.*, the ladder cut short on our side \(step_window\) from our relay: no verdict, not executed/);
});

test("B2: with the mock's signal the same ladder runs to attempt 4, and the harness log says that this shows nothing about the real guest", { timeout: 600_000 }, async () => {
  const x = await ownerRun("s5signal", {});
  const { pend, back } = silence(x, "S5");
  assert.ok(back.t_ms - pend.t_ms > 11_000);
  assert.deepEqual(x.R.filter((e) => e.kind === "signer" && e.sent_ms > pend.t_ms && e.sent_ms < back.t_ms).map((e) => [e.ladder_cut, e.answered_on_attempt]), [[null, 4]]);
  const M = x.H.filter((e) => e.kind === "mock_owner_hold");
  assert.equal(M.length, 2);
  assert.ok(M[1].held_ms > M[1].asked_ms + 1_500 && /MOCK ONLY: the real guest gets no such signal/.test(M[1].note));
  assert.ok(!x.H.some((e) => e.kind === "owner_window"));
});

// One ladder of nothing but timeouts, or with `busy` of 425s after the deployed
// wait of 2.5 s once attempt 1 has timed out, sent `after` ms after the owner's ISSUED
// record on a guest clock of `rate` ticks per ms, on a clock of its own.
async function windowed(after, rate, { hold = TIMING.s5HoldMs, busy = false } = {}) {
  let now = 0;
  const h = harness("window");
  Object.assign(h, { scale: 1, clock: new GuestClock({ now: () => now }), readRecords: () => [], ownerWindow: { attempt: "S5", session: "s1", wake: 1_000 + hold } });
  h.harnessStream = null;
  for (let t = -300_000; t <= after; t += 500) h.clock.sample(1_000 + Math.round(t * rate) + 300_000, t);
  h.ownerWindow.wake += 300_000;
  now = after;
  const r = await runLadder({
    url: "x", bodyBytes: Buffer.from("{}"), key: "03fdc006-b1c1-499f-9826-f0a2c1494f21", retry: stage3Pins().retry, clock: () => now, sleep: async (t) => (now += t), windowLeft: h.windowOf({ hello: { session: "s2" } }, { nonce: "n" }),
    transport: async (q) => {
      if (busy && q.headers["x-attempt-number"] !== "1" && q.timeoutMs >= 2_500) {
        now += 2_500;
        return { status: 425, headers: { "retry-after": "1" }, bytes: Buffer.from("{}"), error: null };
      }
      now += q.timeoutMs;
      return { status: 0, headers: {}, bytes: null, error: "TimeoutError" };
    },
  });
  return { attempts: r.attempts.length, cut: r.cut, end: now, back: hold / rate };
}
test("B2: at the times and the guest clock of stage 2's boots, S5's filler gets two attempts (one where it came latest), S1's requests all four", async () => {
  // Seconds after the owner's ISSUED record, and ticks per ms, from the record.
  assert.deepEqual(await windowed(34_100, 0.668).then((x) => [x.attempts, x.cut]), [2, "step_window"]);
  assert.deepEqual(await windowed(39_000, 0.674).then((x) => [x.attempts, x.cut]), [1, "step_window"]);
  for (const at of [7_800, 13_600]) assert.deepEqual(await windowed(at, 0.664).then((x) => [x.attempts, x.cut]), [4, null]);
});
test("B2: whatever the guest clock's rate up to the fastest one assumed, only a first attempt can end after the owner is back", async () => {
  for (let i = 0; i < 400; i++) {
    const rate = 0.5 + Math.random() * 0.765, after = Math.random() * 40_000;
    const x = await windowed(after, rate, { busy: i % 2 === 1 });
    assert.ok(x.attempts === 1 || x.end <= x.back, `${after} ms at ${rate}: ${JSON.stringify(x)}`);
  }
});
