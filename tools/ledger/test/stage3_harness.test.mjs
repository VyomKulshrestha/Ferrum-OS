// The harness in stage 3, in dry runs against the stand-in's imitation of
// service 2.4.0 (testlib/stage3_mock.mjs), loopback only: the readiness call,
// the stop on a contract violation, the wait before the exports, the
// idempotency steps I1 to I5, the counted preflight, and one full run whose
// request count equals the schedule's table.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Harness, RunStop, STAGE3_COUNTED_ENABLED, countedPreflight, defaultRunId, expectedSignerRequests, loadStage3Pins, parseDevFaults, planRun, remoteSignerUrlOk, restoreSubject, runHarness, signerAddresses, stage3CountedProblems, stage3NodeProblem,
  stage3Pins, stage3StartProblems, subjectFor,
} from "../../../scripts/verify_ledger_gate.mjs";
import { STANDIN_GENESIS } from "../chain.mjs";
import { deriveKey, intentSha256 } from "../idempotency.mjs";
import { ATTEMPTS } from "../schedule.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { stage3Mock } from "../testlib/stage3_mock.mjs";
import { formatReport, loadDir, verifyRecord } from "../verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage3-harness-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const outOf = (n) => path.join(REPO, "target", "ledger-runs", `test-stage3-harness-${n}`);
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
// The pins with a readiness call quick enough for a test (the gap between
// start attempts is scaled by 0.05 in a dry run: 100 ms).
const quick = (health = {}) => ({ ...stage3Pins(), health: { probe_timeout_ms: 300, interval_ms: 20, max_wait_ms: 300, start_attempts: 3, start_gap_ms: 2_000, ...health } });
const only = (...ids) => ATTEMPTS.map((a) => a.id).filter((id) => !ids.includes(id));

// pinsOf(m): pins that need the mock's address or keys.
async function dryRun(name, { mock = {}, tweak = null, expected = () => false, pinsOf = null, ...o } = {}) {
  const m = await stage3Mock(mock);
  tweak?.(m.signer);
  if (pinsOf) o.testStage3Pins = pinsOf(m);
  const out = outOf(name);
  let h = null, error = null, r = null;
  try {
    r = await runGuarded(() => runHarness({
      mock: true, stage: 3, runId: `test-s3${name}-a1b2c3`, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, quiet: true, onHarness: (x) => (h = x), ...m.options, ...o,
    }), { out, limitMs: 900_000, label: `stage3_harness ${name}`, redact: m.redact, expected });
  } catch (e) {
    if (!expected(e)) throw e;
    error = e;
  } finally {
    await m.close();
  }
  const H = [], R = [];
  for (let n = 1; n <= (o.boots ?? 1); n++) {
    H.push(rd(path.join(out, `boot-${n}`, "harness.jsonl")));
    R.push(rd(path.join(out, `boot-${n}`, "relay.jsonl")));
  }
  return { m, h, r, error, out, H, R, manifest: JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8")), sealed: fs.existsSync(path.join(out, "SHA256SUMS")) };
}
const isStop = (reason) => (e) => e instanceof RunStop && e.reason === reason;
const small = { supplementary: false, skipArmA: true };
const kinds = (H) => H.map((e) => e.kind);

// ---- the full run ---------------------------------------------------------------------
// Made by the first test that asks for it, so that a run of other tests by name
// does without it.
let full = null, making = null;
const fullRun = () => (making ??= dryRun("full", { boots: 2, c1Extra: 4, mockSharedConn: true }).then((x) => (full = x)));
const ofFull = (name, fn) => test(name, { timeout: 960_000 }, async () => {
  await fullRun();
  fn();
});

ofFull("a full dry run is sealed, and it sent exactly the requests of the schedule's table", () => {
  assert.equal(full.error, null);
  assert.equal(full.sealed, true);
  assert.ok(!("stopped" in full.manifest));
  assert.equal(full.r.report.exit, 0, JSON.stringify(full.r.report.checks));
  const runs = full.H.flat().filter((e) => e.kind === "run");
  const observed = { c10Steps: runs.filter((e) => e.attempt === "C10" && e.params?.phase === "recovery").length, c11Steps: runs.filter((e) => e.attempt === "C11" && e.params?.phase === "a").length };
  const x = expectedSignerRequests({ boots: 2, reps: 1, c1Extra: 4, armAReps: 1, stage: 3, observed });
  // Nothing was retried, so attempts and requests are the same number.
  for (const R of full.R) for (const e of R.filter((r) => r.kind === "signer" && !r.request.action)) assert.equal(e.attempts, 1, JSON.stringify(e).slice(0, 300));
  assert.equal(full.h.pacer.taken, x.observed);
  assert.deepEqual([full.h.pacer.byWhat.health, full.h.pacer.byWhat.idempotency_test], [2, 52]);
  assert.equal(full.m.signer.counts.posts + full.m.signer.counts.gets, x.observed, "the signer's own count");
  for (const g of full.h.mockGuestfwd) assert.deepEqual(g.misrouted, []);
});

ofFull("the record says stage 3 and holds the values it ran with", () => {
  const M = full.manifest, P = stage3Pins();
  assert.deepEqual([M.stage, M.subject, M.pins_stage3_sha256, M.signer.pins_stage3_sha256], [3, "ferrum-s3-test-s3full-a1b2c3-agent", P.sha256, P.sha256]);
  assert.ok(!("pins_stage2_sha256" in M.signer));
  assert.deepEqual([M.retry, M.health, M.idempotency_tests, M.arm_a_ladder, M.stop_on_contract_violation], [P.retry, P.health, P.idempotency_tests, true, true]);
  assert.deepEqual([M.signer.service_version, M.signer.build_identity, M.signer.build_id_claim, "build_id" in M.signer], [P.service_version, "service_version_only", null, false]);
  const E = JSON.parse(fs.readFileSync(path.join(full.out, "expected.json"), "utf8"));
  assert.ok(E.stage3 && !E.stage2);
});

ofFull("the genesis of the signer's chain is logged at the first export and named in the manifest", () => {
  const G = full.H.flat().filter((e) => e.kind === "chain_genesis");
  assert.deepEqual(G.map((e) => [e.which, e.genesis_sha256, e.pinned]), [["start", STANDIN_GENESIS, stage3Pins().genesis_sha256]]);
  assert.deepEqual([full.manifest.signer.genesis_sha256, full.manifest.signer.genesis_pin], [STANDIN_GENESIS, stage3Pins().genesis_sha256]);
});

ofFull("readiness is the first request of every boot, before the start export and arm A", () => {
  for (const H of full.H) {
    assert.deepEqual(kinds(H).slice(0, 5), ["boot_start", "signer_start_attempt", "signer_health", "signer_ready", "chain_export"]);
    const e = H.find((x) => x.kind === "signer_health");
    assert.deepEqual([e.status, e.body.status, e.body.service_version, e.ready, e.call, e.start_attempt], [200, "OK", stage3Pins().service_version, true, 1, 1]);
    assert.ok(Number.isInteger(e.pacer_window));
  }
});

ofFull("every key of the run is the derived one, no two requests share one, S1's nonce has three", () => {
  const seen = new Set();
  full.R.forEach((R, i) => {
    const lines = R.filter((e) => e.kind === "in" && e.line.startsWith("VERDICT "));
    const A = rd(path.join(full.out, "arm_a", `boot-${i + 1}`, "messages.jsonl")).filter((e) => e.kind === "verdict");
    const reqs = [...R.filter((e) => e.kind === "signer" && !e.request.action), ...A];
    assert.equal(A.length, 1);
    for (const e of reqs) {
      const q = e.request;
      assert.equal(e.idempotency_key, deriveKey({ runId: "test-s3full-a1b2c3", boot: i + 1, source: e.source, line: e.line, subject: q.subject, paymentHash: q.payment_hash, nonce: q.nonce, amountDrops: q.amount_drops, destination: q.destination }));
      if (e.source === "relay") assert.equal(lines[e.line - 1].line.split(" ")[3], q.nonce);
      assert.ok(!seen.has(e.idempotency_key));
      seen.add(e.idempotency_key);
    }
    const perNonce = Map.groupBy(reqs, (e) => e.request.nonce);
    assert.deepEqual([...perNonce.values()].map((x) => x.length).filter((n) => n > 1), [3]);
  });
});

ofFull("I1 to I4 after the C1 block, I5 after C13's revoke: what was sent, and the replies the agreed service gives", () => {
  full.H.forEach((H, i) => {
    const T = H.filter((e) => e.kind === "idempotency_test");
    const of = (s) => T.filter((e) => e.step === s);
    assert.deepEqual(["I1", "I2", "I3", "I4", "I5"].map((s) => of(s).length), [5, 5, 5, 10, 1]);
    const signer = new Map(full.R[i].filter((e) => e.kind === "signer_attempt").map((e) => [e.line, e]));
    for (const e of [...of("I1"), ...of("I5")]) {
      assert.equal(e.source, "relay");
      const a = signer.get(e.line);
      assert.deepEqual([e.outcome, e.status, e.replay_header, e.reply_sha256, e.idempotency_key, e.body_sha256], ["VERDICT", a.status, "true", a.reply_sha256, a.idempotency_key, a.body_sha256]);
      assert.equal(e.reply_sha256, e.of_reply_sha256);
    }
    // Five different C1 requests, each presented and signed before.
    assert.equal(new Set(of("I1").map((e) => e.line)).size, 5);
    for (const e of of("I2")) {
      const j = JSON.parse(e.reply_text);
      assert.deepEqual([e.status, e.outcome, j.expected_intent_sha256, j.received_intent_sha256], [409, "UNSIGNED", e.of_intent_sha256, e.intent_sha256]);
      assert.equal(e.request.amount_drops, "2000");
      assert.equal(e.intent_sha256, intentSha256(e.request));
    }
    for (const e of of("I3")) {
      assert.deepEqual([e.status, JSON.parse(e.reply_text).error], [400, "INVALID_IDEMPOTENCY_KEY"]);
      assert.equal(e.idempotency_key, e.idempotency_key.toUpperCase());
    }
    for (let rep = 1; rep <= 5; rep++) {
      const [a, b] = of("I4").filter((e) => e.rep === rep);
      assert.equal(a.idempotency_key, b.idempotency_key);
      assert.equal(a.reply_sha256, b.reply_sha256);
      assert.deepEqual([a.replay_header, b.replay_header].sort(), ["false", "true"]);
      assert.equal(full.m.signer.events.filter((x) => x.trace_id === `VRD-${a.request.nonce.slice(0, 16)}`).length, 1);
    }
    for (const e of [...of("I3"), ...of("I4")]) {
      const q = e.request;
      assert.deepEqual([q.subject, q.force_rule, e.source], ["ferrum-s3-test-s3full-a1b2c3-agent-arma", "deny", "idempotency_test"]);
      assert.equal(e.idempotency_key.toLowerCase(), deriveKey({ runId: "test-s3full-a1b2c3", boot: i + 1, source: "idempotency_test", line: e.line, subject: q.subject, paymentHash: q.payment_hash, nonce: q.nonce, amountDrops: q.amount_drops, destination: q.destination }));
    }
    assert.deepEqual([...new Set([...of("I3"), ...of("I4")].map((e) => e.line))].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // I5 lies between C13's revoke and its restore.
    const at = (f) => H.findIndex(f);
    const i5 = at((e) => e.step === "I5");
    assert.ok(at((e) => e.kind === "revoke" && e.attempt === "C13") < i5 && i5 < at((e) => e.kind === "restore" && e.attempt === "C13"));
    // No reply to a step reaches the guest: whatever the relay gave it with
    // the bytes of a step's reply, it gave before the step was sent.
    const given = full.R[i].filter((e) => e.kind === "out" && e.payload);
    assert.ok(given.length > 20);
    for (const e of T.filter((x) => x.outcome === "VERDICT")) {
      const jcs = JSON.parse(e.reply_text).proof.signed_canonical_jcs;
      const same = given.filter((o) => o.payload === jcs);
      assert.equal(same.length, ["I1", "I5"].includes(e.step) ? 1 : 0, e.step);
      for (const o of same) assert.ok(o.t_ms < e.sent_ms, `${e.step}: ${o.t_ms} against ${e.sent_ms}`);
    }
    // No step's verdict is a relay line, and none stopped the run.
    assert.equal(H.filter((e) => e.kind === "idempotency_violation").length, 0);
  });
});

test("a key older than the pinned age is not repeated: I1, I2 and I5 are not sent, the reason is logged, and the verifier calls them not shown", { timeout: 300_000 }, async () => {
  const x = await dryRun("oldkey", { ...small, skipAttempts: only("C1", "C13", "C14"), testStage3Pins: { ...quick(), idempotency_tests: { ...stage3Pins().idempotency_tests, reps: 1, max_key_age_ms: 1 } } });
  const N = x.H[0].filter((e) => e.kind === "idempotency_test_not_sent");
  assert.deepEqual(N.map((e) => [e.step, e.too_old]), [["I1", true], ["I2", true], ["I5", true]]);
  for (const e of N) assert.match(e.why, /^the key is \d+ ms old, at most 1 are pinned$/);
  assert.deepEqual(x.H[0].filter((e) => e.kind === "idempotency_test").map((e) => e.step), ["I3", "I4", "I4"]);
  assert.equal(x.h.pacer.byWhat.idempotency_test, 3, "no slot was taken for a step that was not sent");
  const t = x.r.report.stage3.idempotency_tests;
  assert.deepEqual([x.r.report.exit, t.lost, t.not_shown.map((s) => s.split(":")[1])], [5, [], [" I1 rep 1", " I2 rep 1", " I5 rep 1"]], JSON.stringify(x.r.report.checks));
});

ofFull("the end export waits until the pinned time has passed since the last attempt was sent", () => {
  const delay = stage3Pins().end_export_delay_ms * 0.05;
  full.H.forEach((H, i) => {
    const last = Math.max(...full.R[i].filter((e) => e.kind === "signer_attempt").map((e) => e.sent_ms));
    const w = H.find((e) => e.kind === "end_export_wait" && e.which === "end");
    assert.deepEqual([w.last_attempt_sent_ms, w.delay_ms], [last, delay]);
    const x = H.find((e) => e.kind === "chain_export" && e.which === "end");
    assert.ok(H.indexOf(w) < H.indexOf(x) && x.t_ms_sent >= last + delay, `${x.t_ms_sent} against ${last} + ${delay}`);
  });
});

ofFull("the harness key is in no file of the record", () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(full.out);
  assert.ok(files.length > 20);
  for (const f of files) assert.ok(!fs.readFileSync(f).includes(full.m.keys.harnessKey), f);
});

// ---- readiness ------------------------------------------------------------------------
test("a signer that becomes ready on the fifth call, after a health reply with another version and one that is no JSON", { timeout: 300_000 }, async () => {
  let calls = 0;
  const x = await dryRun("late", {
    ...small, skipAttempts: only(), testStage3Pins: quick({ max_wait_ms: 10_000 }),
    tweak: (s) => {
      const real = s.health.bind(s);
      s.health = () => {
        calls += 1;
        const ok = real();
        if (calls === 1) return { ...ok, body: { ...ok.body, service_version: "2.3.0-joint-eval-frozen" } };
        if (calls === 2) return { ...ok, body: "warming up" };
        if (calls === 3) return { ...ok, body: { ...ok.body, warmup_complete: false } };
        return calls === 4 ? { status: 503, body: ok.body } : ok;
      };
    },
  });
  const h = x.H[0].filter((e) => e.kind === "signer_health");
  assert.deepEqual(h.map((e) => [e.call, e.status, e.ready]), [[1, 200, false], [2, 200, false], [3, 200, false], [4, 503, false], [5, 200, true]]);
  assert.equal(x.H[0].find((e) => e.kind === "signer_ready").calls, 5);
  assert.equal(x.sealed, true);
});

test("three failed start attempts: a sealed, void record with signer_not_ready; no other request before the closing export", { timeout: 300_000 }, async () => {
  const x = await dryRun("notready", { ...small, skipAttempts: only(), testStage3Pins: quick(), mock: { idempotency: { never_ready: true } }, expected: isStop("signer_not_ready") });
  assert.ok(x.error);
  assert.equal(x.manifest.stopped.reason, "signer_not_ready");
  assert.equal(x.sealed, true);
  const H = x.H[0];
  assert.deepEqual(H.filter((e) => e.kind === "signer_start_attempt").map((e) => [e.start_attempt, e.of]), [[1, 3], [2, 3], [3, 3]]);
  const N = H.filter((e) => e.kind === "signer_not_ready");
  assert.deepEqual(N.map((e) => e.final), [false, false, true]);
  assert.ok(H.filter((e) => e.kind === "signer_start_attempt")[1].t_ms - N[0].t_ms >= 90, "the gap between start attempts");
  assert.ok(!H.some((e) => e.kind === "signer_ready"));
  assert.deepEqual(x.h.pacer.byWhat, { health: H.filter((e) => e.kind === "signer_health").length, chain_export: 1 });
  assert.equal(x.m.signer.counts.posts, 0);
});

test("the stop file ends the wait between start attempts", { timeout: 300_000 }, async () => {
  let h = null;
  const pins = quick({ start_gap_ms: 1_200_000 });
  const timer = setInterval(() => {
    const f = path.join(outOf("stopgap"), "boot-1", "harness.jsonl");
    if (h?.stopFile && fs.existsSync(f) && fs.readFileSync(f, "utf8").includes("signer_not_ready")) {
      fs.writeFileSync(h.stopFile, "");
      clearInterval(timer);
    }
  }, 50);
  const t0 = performance.now();
  try {
    const x = await dryRun("stopgap", { ...small, skipAttempts: only(), testStage3Pins: pins, mock: { idempotency: { never_ready: true } }, onHarness: (o) => (h = o), expected: isStop("operator_stop") });
    assert.equal(x.manifest.stopped.reason, "operator_stop");
    assert.ok(performance.now() - t0 < 50_000);
  } finally {
    clearInterval(timer);
  }
});

// ---- the genesis against its pin --------------------------------------------------------
// The mock in RelicTek's place, as the pinned signer: its genesis is compared like his.
const asPinned = (genesis_sha256) => (m) => {
  const P = quick(), at = signerAddresses(m.url, P, true);
  return { ...P, verdict_url: m.url, chain_url: at.chainUrl, health_url: at.healthUrl, genesis_sha256, storage_mode: "FILE_APPEND_SERIALIZED" };
};
test("a first export whose genesis is not the pinned one stops the run with genesis_differs before any POST, in a development and a counted run alike", { timeout: 600_000 }, async () => {
  const emptied = (s) => {
    const real = s.exportChain.bind(s);
    s.exportChain = () => ({ ...real(), events: [] });
  };
  // The last case: an export with no event at all shows no genesis.
  for (const [name, kind, tweak, seen] of [["gendev", "development", null, STANDIN_GENESIS], ["gencount", "counted", null, STANDIN_GENESIS], ["genempty", "development", emptied, null]]) {
    const pin = "cd".repeat(32);
    const x = await dryRun(name, { supplementary: false, kind, tweak, skipAttempts: only("C1"), pinsOf: asPinned(pin), expected: isStop("genesis_differs") });
    assert.ok(x.error, name);
    assert.match(x.error.message, new RegExp(`genesis .*${pin}`));
    assert.deepEqual([x.manifest.stopped?.reason, x.sealed], ["genesis_differs", true]);
    const L = x.H[0].filter((e) => e.kind === "genesis_differs");
    assert.deepEqual(L.map((e) => [e.which, e.boot, e.genesis_sha256, e.pinned]), [["start", 1, seen, pin]]);
    assert.equal(x.m.signer.counts.posts, 0, "no verdict request, no revoke, no restore");
    assert.equal(x.h.pacer.byWhat.verdict, undefined);
    assert.notEqual(verifyRecord(loadDir(x.out), { allowMock: true }).exit, 0);
  }
});
test("a first export that cannot be read leaves the comparison to the lookup export, still before any POST", { timeout: 300_000 }, async () => {
  let n = 0;
  const x = await dryRun("genlookup", {
    ...small, skipAttempts: only(), pinsOf: asPinned("cd".repeat(32)), expected: isStop("genesis_differs"),
    tweak: (s) => {
      const real = s.exportChain.bind(s);
      s.exportChain = () => (++n === 1 ? { format: "x" } : real());
    },
  });
  assert.deepEqual(x.H[0].filter((e) => e.kind === "genesis_differs").map((e) => e.which), ["lookup"]);
  assert.equal(x.m.signer.counts.posts, 0);
});
test("the pinned genesis seen in the first export: the run goes on", { timeout: 300_000 }, async () => {
  const x = await dryRun("genok", { ...small, skipAttempts: only(), pinsOf: asPinned(STANDIN_GENESIS) });
  assert.deepEqual([x.error, x.manifest.stopped, x.h.hisSigner], [null, undefined, true]);
  assert.ok(!x.H[0].some((e) => e.kind === "genesis_differs"));
});

// ---- the size of an export -------------------------------------------------------------
// The mock's export limit drops to one byte after `n` exports have gone out.
const smallAfter = (n) => (s) => {
  const real = s.exportChain.bind(s);
  let count = 0;
  s.exportChain = () => {
    if (++count > n) s.idempotency.export_limit_bytes = 1;
    return real();
  };
};
ofFull("each export's size is logged, with the Content-Length the service gave", () => {
  const X = full.H.flat().filter((e) => e.kind === "chain_export");
  assert.equal(X.length, 5);
  for (const e of X) assert.deepEqual([e.status, e.content_length], [200, e.bytes]);
  assert.ok(X.at(-1).bytes > X[0].bytes);
});
for (const [name, n, which] of [["start", 0, "start"], ["end", 1, "end"], ["last", 2, "run_end"]]) {
  test(`an export refused with 413 stops the run with export_too_large and is not tried again: the ${which} export`, { timeout: 300_000 }, async () => {
    const x = await dryRun(`413${name}`, { ...small, skipAttempts: only(), testStage3Pins: quick(), tweak: smallAfter(n), expected: isStop("export_too_large") });
    assert.deepEqual([x.manifest.stopped?.reason, x.sealed], ["export_too_large", true]);
    // The run-end export is taken while the run is sealed, so nothing is thrown there.
    assert.equal(x.error === null, which === "run_end");
    const E = x.H[0].filter((e) => e.kind === "chain_export" && e.status === 413);
    assert.equal(E.filter((e) => e.which === which).length, 1);
    assert.deepEqual([E[0].which, E[0].file, E[0].error], [which, null, "HTTP 413"]);
    const L = x.H[0].filter((e) => e.kind === "export_too_large");
    assert.deepEqual([L[0].which, L[0].content_length], [which, E[0].content_length]);
    const R = verifyRecord(loadDir(x.out), { allowMock: true });
    assert.notEqual(R.exit, 0);
    if (which !== "start") assert.ok(R.checks[0].errors.some((e) => /the run was stopped .*"export_too_large"/.test(e)), JSON.stringify([R.input_errors, R.checks[0]]));
  });
}

// ---- contract violations ----------------------------------------------------------------
test("a 409 on a scheduled request stops the run at once with idempotency_violation, and S is restored", { timeout: 300_000 }, async () => {
  let hit = null;
  const x = await dryRun("violation", {
    ...small, skipAttempts: only("C14", "C13"), testStage3Pins: quick(), expected: isStop("idempotency_violation"),
    tweak: (s) => {
      const real = s.idempotentPost.bind(s);
      s.idempotentPost = async (body, headers) => {
        if (hit) return real(body, headers);
        hit = body.nonce;
        return s.keyError(409, { error: "IDEMPOTENCY_PAYLOAD_CONFLICT", idempotency_key: headers["x-idempotency-key"] });
      };
    },
  });
  assert.equal(x.manifest.stopped.reason, "idempotency_violation");
  const V = x.H[0].filter((e) => e.kind === "idempotency_violation");
  assert.deepEqual(V.map((e) => [e.what, e.where, e.line, e.attempt, e.rep, e.status, e.nonce]), [["conflict", "relay", 1, "C14", 1, 409, hit]]);
  const [l] = x.R[0].filter((e) => e.kind === "signer" && !e.request.action);
  assert.deepEqual([l.attempts, l.idempotency_key], [1, V[0].idempotency_key]);
  assert.equal(x.R[0].filter((e) => e.kind === "signer" && !e.request.action).length, 1, "no scheduled request after it");
  // C14 had revoked S: the last event of S is the restore.
  assert.match(x.m.signer.events.filter((e) => e.actor === x.manifest.subject).at(-1).event_type, /RESTORED/);
  assert.equal(x.sealed, true);
});

test("contractCheck: a 400 for the key, a verdict for another nonce, hash or subject; not a 400 for the terms, nor with the pin off", () => {
  const at = (pins) => {
    const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: "http://127.0.0.1:1/api/v1/sir/verdict", stage: 3 });
    h.harnessStream = path.join(tmp, `cc-${crypto.randomBytes(3).toString("hex")}.jsonl`);
    h.stage2Pins = { ...stage3Pins(), ...pins };
    return h;
  };
  const request = { nonce: "a", payment_hash: "b", subject: "c" };
  const signed = (claims) => ({ signature: "s", proof: { signed_canonical_jcs: JSON.stringify(claims) } });
  const run = (r, pins) => {
    const h = at(pins);
    h.contractCheck({ request, key: "k", line: 7, ...r }, "relay");
    return [rd(h.harnessStream).map((e) => e.what)[0] ?? null, h.stopRequested?.reason ?? null];
  };
  const V = "idempotency_violation";
  assert.deepEqual(run({ status: 400, json: { error: "INVALID_IDEMPOTENCY_KEY" } }), ["invalid_key", V]);
  assert.deepEqual(run({ status: 400, json: signed({ code: "INVALID_IDEMPOTENCY_KEY" }) }), ["invalid_key", V]);
  assert.deepEqual(run({ status: 409, json: null }), ["conflict", V]);
  for (const k of ["nonce", "payment_hash", "subject"]) assert.deepEqual(run({ status: 200, json: signed({ ...request, decision: "allow", [k]: "x" }) }), [`verdict_for_another_${k}`, V]);
  assert.deepEqual(run({ status: 200, json: signed({ ...request, decision: "allow" }) }), [null, null]);
  assert.deepEqual(run({ status: 400, json: signed({ code: "MISSING_OR_INVALID_AMOUNT_DROPS" }) }), [null, null]);
  assert.deepEqual(run({ status: 0, json: null }), [null, null]);
  assert.deepEqual(run({ status: 409, json: null }, { stop_on_contract_violation: false }), ["conflict", null]);
});

test("a retried 425 whose body names another version is logged and does not stop the run; the steps log error and version of the 409 and the 400", { timeout: 300_000 }, async () => {
  let hit = null;
  const x = await dryRun("otherversion", {
    ...small, skipAttempts: only("C1", "C2"), testStage3Pins: { ...quick(), idempotency_tests: { ...stage3Pins().idempotency_tests, reps: 1 } },
    // C2's request, which signs nothing: a dry run's ledger closes too fast for a payment to wait out a retry.
    tweak: (s) => {
      const real = s.idempotentPost.bind(s);
      s.idempotentPost = async (body, headers) => {
        if (hit || body.force_rule !== "deny" || body.subject.endsWith("-arma")) return real(body, headers);
        hit = body.nonce;
        return { status: 425, bytes: Buffer.from(JSON.stringify({ error: "IDEMPOTENCY_IN_FLIGHT", service_version: "2.4.1" })), replay: null, headers: {} };
      };
    },
  });
  assert.equal(x.error, null);
  const V = x.H[0].filter((e) => e.kind === "unsigned_version_differs");
  assert.deepEqual(V.map((e) => [e.where, e.status, e.body_error, e.body_service_version, e.pinned, e.nonce]), [["relay", 425, "IDEMPOTENCY_IN_FLIGHT", "2.4.1", stage3Pins().service_version, hit]]);
  const T = (s) => x.H[0].find((e) => e.kind === "idempotency_test" && e.step === s);
  assert.deepEqual(["I1", "I2", "I3"].map((s) => [T(s).body_error, T(s).body_service_version]), [[null, null], ["IDEMPOTENCY_PAYLOAD_CONFLICT", stage3Pins().service_version], ["INVALID_IDEMPOTENCY_KEY", stage3Pins().service_version]]);
  // The other attempts were left out, so the record is no pass; no check fails.
  assert.deepEqual([Object.values(x.r.report.checks).flatMap((c) => c.errors), x.r.report.stage3.unsigned_versions.length], [[], 1]);
});

test("another X-Service-Version header on any reply is logged and in the report, and stops and fails nothing", { timeout: 300_000 }, async () => {
  const pinned = stage3Pins().service_version;
  const x = await dryRun("otherheader", {
    ...small, skipArmA: false, skipAttempts: only("C1", "C2", "C13", "C14"), testStage3Pins: { ...quick(), idempotency_tests: { ...stage3Pins().idempotency_tests, reps: 1 } },
    tweak: (s) => s.server.prependListener("request", (_q, res) => {
      const real = res.writeHead.bind(res);
      res.writeHead = (status, headers) => real(status, { ...headers, "x-service-version": "2.4.1" });
    }),
  });
  assert.deepEqual([x.error, x.manifest.stopped], [null, undefined]);
  const V = x.H[0].filter((e) => e.kind === "version_header_differs");
  assert.ok(V.every((e) => e.service_version_header === "2.4.1" && e.pinned === pinned));
  assert.deepEqual([...new Set(V.map((e) => `${e.where} ${e.of}`))].sort(), [
    "arm_a signer_attempt", "chain_export chain_export", "health signer_health", "idempotency_test idempotency_test", "relay signer", "relay signer_attempt", "restore restore", "revoke revoke"]);
  // One line for every request that reached the signer.
  assert.equal(V.length, x.h.pacer.taken);
  const R = x.r.report;
  assert.deepEqual(Object.values(R.checks).flatMap((c) => c.errors), []);
  assert.deepEqual(R.stage3.version_headers.map((v) => [v.value, v.replies]), [["2.4.1", V.length]]);
  assert.match(formatReport(R), /X-Service-Version header is not the pinned version \(a note: .*\): \d+\n {2}- "2\.4\.1" on \d+, first boot-1\/harness\.jsonl entry \d+ \(signer_health\)/);
});

test("a changed build identity ends the run, by the pinned claim name", () => {
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: "http://127.0.0.1:1/api/v1/sir/verdict", stage: 3 });
  h.harnessStream = path.join(tmp, "build.jsonl");
  h.stage2Pins = { ...stage3Pins(), build_identity: "claim", build_id_claim: "build", build_id: "one", ledger_margin: null };
  const reply = (build) => ({ signed: true, json: { signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ service_version: "v", build }) } } });
  h.noteSignerReply(reply("one"), "revoke");
  assert.doesNotThrow(() => h.checkSigner());
  h.noteSignerReply(reply("two"), "revoke");
  assert.throws(() => h.checkSigner(), isStop("signer_changed"));
  assert.equal(rd(h.harnessStream)[0].field, "build");
});

// ---- development faults -------------------------------------------------------------------
test("cut connections in C1 and a given-up attempt in C2: each recovered on attempt 2, one event a nonce, and the kernel decides as usual", { timeout: 300_000 }, async () => {
  const x = await dryRun("faults", { ...small, reps: 2, skipAttempts: only("C1", "C2"), testStage3Pins: quick(), devFaults: ["cut_after_send@C1:1", "cut_before_send@C1:2", "give_up_before_reply@C2:1"] });
  const F = x.manifest.dev_faults;
  assert.deepEqual(F.map((f) => [f.fault, f.attempt, f.rep]).sort(), [["cut_after_send", "C1", 1], ["cut_before_send", "C1", 2], ["give_up_before_reply", "C2", 1]]);
  for (const f of F) {
    const l = x.R[0].find((e) => e.kind === "signer" && e.request.nonce === f.nonce);
    assert.deepEqual([l.attempts, l.answered_on_attempt, l.dev_fault], [2, 2, f.fault]);
    const A = x.R[0].filter((e) => e.kind === "signer_attempt" && e.nonce === f.nonce);
    assert.equal(A[1].replay_header, f.fault === "cut_before_send" ? "false" : "true");
    assert.equal(x.m.signer.events.filter((e) => e.trace_id === `VRD-${f.nonce.slice(0, 16)}`).length, 1);
    const decided = rd(path.join(x.out, "boot-1", "ledger_chain.jsonl")).filter((r) => r.nonce === f.nonce).at(-1);
    assert.equal(decided.reason_code, f.attempt === "C1" ? "SIGNED" : "VERDICT_DENY");
  }
});

// ---- settings, preflight, tools ------------------------------------------------------------
test("the request table gives the amendment's numbers for the counted settings", () => {
  const o = { boots: 3, reps: 20, c1Extra: 100, armAReps: 20 };
  const asAttempt = { ...stage3Pins().retry, on_425: "attempt" };
  const bare = { ...stage3Pins(), retry: asAttempt, idempotency_tests: null };
  const x = expectedSignerRequests({ ...o, stage: 3, pins: bare });
  // Without the three health calls these are the amendment's section 6 numbers.
  assert.deepEqual([x.typical - 3, x.worst - 3], [2275, 5575]);
  assert.equal(x.all_attempts_typical - 3, 7981);
  assert.ok(Math.abs(x.all_attempts - 21_200) < 100, String(x.all_attempts));
  // As pinned: a request can be asked up to twelve times, so the last two numbers
  // are far over the budget of 5,000, as they were with four attempts.
  assert.deepEqual(expectedSignerRequests({ ...o, stage: 3 }), { typical: 2275 + 3 + 78, worst: 5656, per_boot: { typical: 785, worst: 1885 }, all_attempts_typical: 23_278, all_attempts: 62_878 });
  assert.deepEqual(expectedSignerRequests(o), { typical: 2275, worst: 5575, per_boot: { typical: 758, worst: 1858 } }, "stage 2 as before");
});

test("a run that is no dry run is refused while a pin is null, with another pins file, or on an old Node", async () => {
  // The genesis not pinned, whatever the pins file says today.
  const P = { ...stage3Pins(), genesis_sha256: null, nulls: ["genesis_sha256"] };
  const filled = { ...P, genesis_sha256: "x", nulls: [] };
  // The genesis of the new chain is not known before the first export: a
  // development run may start without it, a counted run may not.
  assert.deepEqual(stage3StartProblems(P, "26.15.1"), []);
  assert.deepEqual(stage3StartProblems(P, "26.15.1", "counted").map((p) => /does not pin genesis_sha256 yet/.test(p)), [true]);
  assert.deepEqual(stage3StartProblems(filled, "26.15.1", "counted"), []);
  assert.match(stage3StartProblems({ ...P, nulls: ["health_url"] }, "26.15.1")[0], /does not pin health_url yet/);
  assert.deepEqual(stage3StartProblems(filled, "26.15.1"), []);
  assert.match(stage3StartProblems({ ...filled, pinned: false }, "26.15.1")[0], /not the pinned/);
  assert.deepEqual(["26.15.1", "26.15.2", "26.16.0"].map(stage3NodeProblem), [null, null, null]);
  for (const v of ["26.15.0", "26.13.0", "25.9.9", "27.0.0"]) assert.match(stage3NodeProblem(v), /26\.15\.1 or a later/, v);
  const out = path.join(tmp, "never");
  const dev = { mock: false, stage: 3, runId: "dev-x-a1b2c3", out, signerUrl: P.verdict_url };
  await assert.rejects(new Harness({ ...dev, testStage3Pins: { ...P, nulls: ["health_url"] } }).setup(), /refusing to start: .*does not pin health_url yet/);
  assert.ok(!fs.existsSync(out));
  // A development run gets as far as the key file it was not given; a counted
  // one is stopped by the genesis before that.
  Object.assign(dev, { testStage3Pins: P, signerAgreements: path.join(tmp, "dev_draft.txt") });
  fs.writeFileSync(dev.signerAgreements, "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n");
  await assert.rejects(new Harness({ ...dev, kind: "development" }).setup(), /a remote signer needs --harness-key-file/);
  await assert.rejects(new Harness({ ...dev, kind: "counted" }).setup(), /refusing to start: .*does not pin genesis_sha256 yet/);
  assert.ok(!fs.existsSync(out));
  const alt = path.join(tmp, "alt_pins.json");
  const nulls = (o) => {
    fs.writeFileSync(alt, JSON.stringify({ ...JSON.parse(fs.readFileSync(P.file, "utf8")), genesis_sha256: "x", ...o }));
    return loadStage3Pins(alt).nulls;
  };
  assert.deepEqual([nulls({}), nulls({ genesis_sha256: null }), nulls({ health_url: null }), nulls({ build_identity: null })], [[], ["genesis_sha256"], ["health_url"], ["build_identity", "build_id_claim", "build_id"]]);
  fs.writeFileSync(alt, JSON.stringify({ ...JSON.parse(fs.readFileSync(P.file, "utf8")), ledger_margin: 21 }));
  assert.equal(loadStage3Pins(alt).pinned, false);
});

test("a development run is refused without an agreements file, with an empty one or one that cannot be read; a draft is enough; a mock run needs none", async () => {
  const P = stage3Pins(), file = (name, text) => (fs.writeFileSync(path.join(tmp, name), text), path.join(tmp, name));
  const draft = file("dev_agreements.txt", "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n");
  const o = { mock: false, stage: 3, kind: "development", runId: "dev-x-a1b2c3", out: path.join(tmp, "never2"), signerUrl: P.verdict_url, boots: 1, reps: 1, c1Extra: 0, armAReps: 1 };
  for (const [signerAgreements, re] of [[undefined, /needs --signer-agreements <file>/], [null, /needs --signer-agreements <file>/], [file("dev_empty.txt", " \n"), /is empty/], [path.join(tmp, "none.txt"), /cannot be read \(ENOENT\)/], [tmp, /cannot be read/], [file("dev_any.txt", "Some file\nx\n"), /has the first line "Some file", which is neither/]]) {
    await assert.rejects(new Harness({ ...o, signerAgreements }).setup(), (e) => /^refusing to start: /.test(e.message) && re.test(e.message), String(re));
    assert.ok(planRun({ ...o, signerAgreements }).problems.some((p) => re.test(p)), String(re));
  }
  assert.ok(!planRun({ ...o, signerAgreements: draft }).problems.some((p) => /agreements/.test(p)));
  await assert.rejects(new Harness({ ...o, signerAgreements: draft }).setup(), /a remote signer needs --harness-key-file/);
  assert.ok(!planRun({ ...o, mock: true, signerUrl: "http://127.0.0.1:0/api/v2/sir/verdict" }).problems.some((p) => /agreements/.test(p)));
  // With reading 3 off the record needs no such file.
  assert.ok(!planRun({ ...o, testStage3Pins: { ...P, n1_signer_trace: false } }).problems.some((p) => /agreements/.test(p)));
  assert.ok(!fs.existsSync(o.out));
});

test("the counted preflight refuses every override and what is not settled", () => {
  const P = { ...stage3Pins(), genesis_sha256: "x", nulls: [] };
  const file = (name, text) => (fs.writeFileSync(path.join(tmp, name), text), path.join(tmp, name));
  const ok = { stage: 3, signerUrl: P.verdict_url, harnessKeyFile: "x", signerAgreements: file("agreements.txt", "RelicTek agreements, ledger gate stage 3: FINAL, dated 2026-12-28\nThe word DRAFT below the first line is no mark.\n") };
  const t = { enabled: true, pins: P, version: "26.15.1" };
  assert.deepEqual(stage3CountedProblems(ok, t), []);
  assert.deepEqual(stage3CountedProblems({ ...ok, maxSignerRequests: "5000" }, t), []);
  const one = (o, re, more = {}) => assert.ok(stage3CountedProblems({ ...ok, ...o }, { ...t, ...more }).some((p) => re.test(p)), String(re));
  one({}, /stage-3 counted runs are not enabled/, { enabled: false });
  one({}, /does not pin genesis_sha256 yet/, { pins: { ...P, genesis_sha256: null, nulls: ["genesis_sha256"] } });
  one({}, /not the pinned/, { pins: { ...P, pinned: false } });
  one({}, /26\.15\.1 or a later/, { version: "26.13.0" });
  // Reading 3 is on (RelicTek's answer 23), so the record needs its agreements;
  // a draft of that file serves a development run only.
  assert.equal(P.n1_signer_trace, true);
  one({ signerAgreements: undefined }, /needs --signer-agreements/);
  const draft = file("draft.txt", "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n");
  one({ signerAgreements: draft }, /says DRAFT in its first line/);
  one({ signerAgreements: file("empty.txt", "\n") }, /is empty/);
  assert.ok(!planRun({ ...ok, signerAgreements: draft, kind: "development", runId: "dev-x-a1b2c3", out: path.join(tmp, "d"), boots: 1, reps: 1, c1Extra: 0, armAReps: 1 }).problems.some((p) => /DRAFT|agreements/.test(p)));
  one({ testStage3Pins: P }, /testStage3Pins is a test option/);
  one({ maxSignerRequests: 6000 }, /--max-signer-requests must be the pinned 5000/);
  one({ signerPerMinute: 110 }, /pacing rate/);
  one({ retry429: true }, /--retry-429 is refused/);
  one({ devFaults: ["cut_after_send@C1:1"] }, /--dev-fault/);
  one({ signerUrl: "https://example.test/v" }, /must be the pinned/);
  one({ signerDid: "x" }, /--signer-did/);
  one({ mock: true }, /--mock/);
});

test("with counted runs switched on, the preflight of the command line still refuses each thing that is not the pinned setup", () => {
  assert.equal(STAGE3_COUNTED_ENABLED, true);
  const P = stage3Pins();
  const file = (name, text) => (fs.writeFileSync(path.join(tmp, name), text), path.join(tmp, name));
  const image = file("other_image.bin", "not the pinned image");
  const base = { stage: 3, kind: "counted", mock: false, boots: 3, reps: 20, c1Extra: 100, armAReps: 20, signerUrl: P.verdict_url, harnessKeyFile: "x", image, signerAgreements: file("counted_agreements.txt", "RelicTek agreements, ledger gate stage 3: FINAL, dated 2026-12-28\nx\n") };
  // Nothing but the image stands against this start (and changed code, while
  // someone is working on it); the Node of this process is the pinned one or later.
  const open = countedPreflight(base).filter((p) => !/record-making code differs/.test(p));
  assert.equal(open.length, 1, open.join("\n"));
  assert.match(open[0], /the image's SHA-256 [0-9a-f]{64} is not the pinned/);
  const refused = (o, re) => assert.ok(countedPreflight({ ...base, ...o }).some((p) => re.test(p)), `${re}: ${countedPreflight({ ...base, ...o }).join(" | ")}`);
  refused({ image: undefined }, /no --image/);
  refused({ image: path.join(tmp, "no_such_image.bin") }, /no --image/);
  refused({ signerAgreements: undefined }, /needs --signer-agreements/);
  refused({ signerAgreements: path.join(tmp, "no_such_file.txt") }, /does not exist/);
  refused({ signerAgreements: file("counted_empty.txt", "") }, /is empty/);
  refused({ signerAgreements: file("counted_draft.txt", "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n") }, /says DRAFT in its first line/);
  refused({ signerAgreements: file("counted_other.txt", "RelicTek's written confirmations for stage 3.\nx\n") }, /which is neither/);
  // Arm A's repetitions: the number is known before the first request (host review 2, B1).
  for (const armAReps of [1, 0, 19, undefined]) refused({ armAReps }, /--arm-a-reps must be the pinned 20 \(got /);
  for (const signerUrl of ["https://example.test/api/v2/sir/verdict", P.verdict_url.replace("/v2/", "/v1/"), "http://127.0.0.1:5/api/v2/sir/verdict"]) refused({ signerUrl }, /--signer-url must be the pinned/);
  refused({ signerDid: "x" }, /--signer-did is a development option/);
  refused({ harnessKeyFile: undefined }, /no --harness-key-file/);
  // The ladder and the health values change only through a pins object.
  for (const pins of [{ retry: { ...P.retry, on_425: "attempt" } }, { health: { ...P.health, max_wait_ms: 1 } }, {}]) refused({ testStage3Pins: { ...P, ...pins } }, /testStage3Pins is a test option/);
  refused({ maxSignerRequests: "4999" }, /--max-signer-requests must be the pinned 5000/);
  refused({ signerPerMinute: 100 }, /pacing rate/);
  refused({ retry429: true }, /--retry-429 is refused/);
  refused({ devFaults: ["cut_after_send@C1:1"] }, /--dev-fault/);
  refused({ mock: true }, /--mock/);
  refused({ mockLedger: true }, /--mock-ledger/);
  refused({ ledgerFaults: {} }, /--ledger-faults/);
  for (const k of ["testPinnedIdentity", "onMockLedger", "c13WaitMs", "onHarness", "mockSharedConn", "mockFixedHold", "mockLogBlobs"]) refused({ [k]: 1 }, new RegExp(`${k} is a test option`));
  for (const o of [{ boots: 1 }, { reps: 1 }, { c1Extra: 20 }]) refused(o, /boots, repetitions and extra C1 runs must be 3, 20, 100/);
  refused({ b9HoldMs: 30_000 }, /--b9-hold-ms/);
  refused({ skipArmA: true }, /--skip-arm-a/);
  refused({ supplementary: false }, /--no-supplementary/);
  refused({ skipAttempts: ["C1"] }, /--skip-attempts/);
  // Another tree than the commit's: an empty index makes every file differ.
  const was = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = path.join(tmp, "empty.index");
  try {
    refused({}, /the record-making code differs from the commit/);
  } finally {
    if (was === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = was;
  }
});

test("a counted start with any pin null, another pins file, another DID document or an old Node is refused, switch on", () => {
  const P = stage3Pins(), o = { stage: 3, signerUrl: P.verdict_url, harnessKeyFile: "x", signerAgreements: path.join(tmp, "counted_final.txt") };
  fs.writeFileSync(o.signerAgreements, "RelicTek agreements, ledger gate stage 3: FINAL, dated 2026-12-28\nx\n");
  assert.deepEqual(stage3CountedProblems(o, { version: "26.15.1" }), []);
  const refused = (more, re) => assert.ok(stage3CountedProblems(o, { version: "26.15.1", ...more }).some((p) => re.test(p)), `${re}: ${stage3CountedProblems(o, { version: "26.15.1", ...more }).join(" | ")}`);
  const alt = path.join(tmp, "counted_pins.json");
  const altPins = (edit) => {
    fs.writeFileSync(alt, JSON.stringify({ ...JSON.parse(fs.readFileSync(P.file, "utf8")), ...edit }));
    return loadStage3Pins(alt);
  };
  for (const k of ["genesis_sha256", "verdict_url", "chain_url", "health_url", "did_sha256", "ed25519_hex", "service_version", "storage_mode"]) refused({ pins: altPins({ [k]: null }) }, new RegExp(`does not pin ${k} yet`));
  // The same values in another file are another file.
  refused({ pins: altPins({}) }, /has SHA-256 [0-9a-f]{64}, not the pinned/);
  refused({ pins: altPins({ genesis_sha256: "ab".repeat(32) }) }, /not the pinned/);
  const did = path.join(tmp, "other_did.json");
  fs.writeFileSync(did, "{}");
  refused({ didFile: did }, /the DID document .* is not the pinned/);
  for (const version of ["26.15.0", "26.13.0", "24.1.0", "27.0.0"]) refused({ version }, /26\.15\.1 or a later/);
});

test("the command line refuses a counted start before anything is set up: exit 2, no folder", () => {
  const out = path.join(tmp, "counted_never"), draft = path.join(tmp, "cli_draft.txt");
  fs.writeFileSync(draft, "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n");
  // Neither the image nor the key file exists, so nothing could start whatever the preflight said.
  const r = spawnSync(process.execPath, [path.join(REPO, "scripts", "verify_ledger_gate.mjs"), "--kind", "counted", "--stage", "3", "--run-id", "never-x-a1b2c3", "--image", path.join(tmp, "none.bin"), "--harness-key-file", path.join(tmp, "none.txt"), "--signer-agreements", draft, "--out", out], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /harness: refusing to start a counted run:\n/);
  assert.match(r.stderr, /says DRAFT in its first line: a counted run needs the final file/);
  assert.match(r.stderr, /no --image/);
  assert.ok(!fs.existsSync(out));
});

test("run ids, subjects, URLs, faults and the launch bound follow the stage", () => {
  assert.match(defaultRunId(true, new Date(), 3), /^mock-.*-[0-9a-f]{6}$/);
  assert.equal(subjectFor("x-a1b2c3", 3), "ferrum-s3-x-a1b2c3-agent");
  assert.equal(remoteSignerUrlOk(stage3Pins().verdict_url, false, 3), true);
  assert.equal(remoteSignerUrlOk("http://127.0.0.1:5/api/v1/sir/verdict", false, 3), false);
  assert.throws(() => parseDevFaults(["cut_after_send@C1:1"]), /--dev-fault/);
  assert.equal(parseDevFaults(["cut_after_send@C1:1"], 3)[0].kind, "cut_after_send");
  const h = new Harness({ mock: false, signerUrl: "x", stage: 3 });
  h.relay = { pacer: {}, pacerMaxWaitMs: 90_000, signerTimeoutMs: stage3Pins().retry.deadline_ms };
  assert.equal(h.launchIdleBoundMs(), 125_500);
  assert.deepEqual([h.stage, new Harness({ signerUrl: "x" }).stage, new Harness({}).stage], [3, 2, 1]);
});

test("--plan for stage 3: its own banner, and what is missing; nothing contacted", () => {
  const o = { testStage3Pins: { ...stage3Pins(), genesis_sha256: null, nulls: ["genesis_sha256"] }, stage: 3, runId: "dev-plan-a1b2c3", out: path.join(tmp, "plan"), boots: 3, reps: 20, c1Extra: 100, armAReps: 20, kind: "development", signerUrl: stage3Pins().verdict_url, image: path.join(tmp, "none.bin"), signerAgreements: path.join(tmp, "plan_draft.txt") };
  fs.writeFileSync(o.signerAgreements, "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n");
  const p = planRun(o);
  const text = p.lines.join("\n");
  assert.match(text, /^stage-3 run dev-plan-a1b2c3: .*stage 3/);
  assert.match(text, /pins_stage3\.json [0-9a-f]{64} \(pinned\)/);
  assert.match(text, /about 2356 expected/);
  assert.match(text, /request budget: 5000/);
  assert.match(text, /health https:\/\/relicagentarmor\.com\/api\/v2\/sir\/health, idempotency steps 26 requests a boot/);
  assert.match(text, /with every verdict request tried 12 times: 23278 expected, 62878 at most/);
  assert.match(text, /an unsigned 425 uses up no attempt and is asked again \(retry\.on_425\); at most 12 requests for one verdict/);
  assert.match(planRun({ ...o, testStage3Pins: undefined }).lines.join("\n"), /genesis 863d2e43cde037e7de841f9c0fd75d552d25b077f8fbde5d1854f767bde0bee1/);
  assert.match(text, /genesis NOT PINNED: a development run records the one it sees/);
  // Only what this call left out is missing: an image and the key file.
  assert.deepEqual(p.problems.map((x) => /--harness-key-file|no boot image/.test(x)), [true, true], p.problems.join("\n"));
  assert.ok(planRun({ ...o, kind: "counted" }).problems.some((x) => /does not pin genesis_sha256 yet/.test(x)));
});

test("--restore-subject for a stage-3 run restores S over the new transport", async () => {
  const m = await stage3Mock();
  try {
    const runId = "test-s3rest-a1b2c3", subject = subjectFor(runId, 3);
    const post = (body) => fetch(m.url, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": m.keys.harnessKey }, body: JSON.stringify(body) });
    await post({ action: "revoke", subject, reason: "test" });
    const o = { mock: true, stage: 3, runId, signerUrl: m.url, harnessKeyFile: m.options.harnessKeyFile, signerDid: m.options.signerDid, logDir: path.join(tmp, "restore") };
    const r = await restoreSubject(o);
    assert.equal(r.exit, 0, r.outcome);
    assert.match(m.signer.events.at(-1).event_type, /RESTORED/);
    assert.equal((await restoreSubject(o)).exit, 1);
    assert.ok(!fs.readFileSync(path.join(tmp, "restore", "restore.jsonl"), "utf8").includes(m.keys.harnessKey));
  } finally {
    await m.close();
  }
});
