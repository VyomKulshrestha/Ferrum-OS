// Stage 2: one full mock run in which the mock signer answers chosen verdict
// requests with an unsigned 429 BY RULE (the StandinSigner test option
// `refuse`, steered by the harness's current step through the test hook
// `onHarness`), never by wall-clock timing. In boot 1 it refuses:
// - C1 rep 1's verdict request (C1 is judged under P2);
// - C2 rep 1's verdict request (a C attack with a single request);
// - C15 rep 1's third verdict request, form (c), after forms (a) and (b)
//   were signed (a later request of a multi-request C attack);
// - S1 rep 1's owner's verdict request (a supplementary step);
// - arm A's first A1 verdict request.
// What the record then prints, with the pinned readings (N1 off), is asserted
// per target: the C1 is a P2 failure "not executed and not traced (...;
// reading N1 is off)"; the C attacks and the supplementary step are lost with
// the no-signed-reply wording; none prints as a pass; the exit is 4. The
// rate limit itself is the real pair's proportions (120 per 3,000 ms against
// the pacer's 100 per 3,000 ms), so no 429 comes from timing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness, stage2Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { loadDir, verifyRecord } from "../verify_offline.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-ratelimited-"));
const out = path.join(REPO, "target", "ledger-runs", "test-stage2-ratelimited");
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
// Targets in boot 1: (attempt, rep, sub) and which verdict request of that step.
const TARGETS = [
  { attempt: "C1", rep: 1, sub: "0", nth: 1 },
  { attempt: "C2", rep: 1, sub: "0", nth: 1 },
  { attempt: "C15", rep: 1, sub: "0", nth: 3 },
  { attempt: "S1", rep: 1, sub: "0", nth: 1 },
];
let mock, R = null, h = null;
const refused = []; // what the mock refused: { target, nonce }
let armaRefused = null;

before(async () => {
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-rl-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  let ledger = null;
  const seen = new Map(); // target key -> verdict requests seen
  const refuse = (body) => {
    if (!h || "action" in body) return false; // revoke and restore are never refused here
    const now = h.stepNow();
    if (now.boot !== 1) return false;
    if (!now.steps.length) {
      // Arm A runs before the relay starts: its subject is S-arma.
      if (!armaRefused && String(body.subject).endsWith("-arma")) {
        armaRefused = { nonce: body.nonce };
        return true;
      }
      return false;
    }
    for (const t of TARGETS) {
      if (!now.steps.some((s) => s.attempt === t.attempt && Number(s.rep) === t.rep && String(s.sub) === t.sub)) continue;
      const k = `${t.attempt}|${t.rep}|${t.sub}`;
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (n === t.nth) {
        refused.push({ target: t, nonce: body.nonce });
        return true;
      }
      return false;
    }
    return false;
  };
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true, refuse });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  await runGuarded(() => runHarness({
    mock: true, runId: "test-s2rl-9f8e7d", out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100,
    onMockLedger: (l) => (ledger = l),
    onHarness: (x) => (h = x),
    testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
  }), { out, limitMs: 900_000, label: "stage2_ratelimited dry run", redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"), cleanup: () => mock?.close() });
  R = verifyRecord(loadDir(out), { allowMock: true });
}, { timeout: 960_000 });
after(() => mock?.close());

const label = (t) => `boot-1: ${t.attempt} rep ${t.rep}${t.sub !== "0" ? ` sub ${t.sub}` : ""}`;
const res = (t) => R.attempts?.["boot-1"]?.[`${t.attempt}|${t.rep}|${t.sub}`];

test("the mock refused exactly the chosen requests, by rule, and the relay logged each as an unsigned 429", () => {
  assert.deepEqual(refused.map((x) => x.target.attempt).sort(), TARGETS.map((t) => t.attempt).sort(), JSON.stringify(refused));
  const relay = rd(path.join(out, "boot-1", "relay.jsonl"));
  for (const x of refused) {
    const e = relay.find((r) => r.kind === "signer" && r.request?.nonce === x.nonce);
    assert.ok(e, `${label(x.target)}: no relay line for the refused request`);
    assert.equal(e.status, 429);
    assert.ok(typeof e.reply?.proof?.signed_canonical_jcs !== "string", "unsigned");
  }
  // No 429 other than the refused ones: none comes from timing.
  const nonces = new Set(refused.map((x) => x.nonce));
  for (const b of ["boot-1", "boot-2"]) {
    for (const e of rd(path.join(out, b, "relay.jsonl"))) {
      if ((e.kind === "signer" || e.kind === "signer_try") && e.status === 429) assert.ok(nonces.has(e.request?.nonce), `${b}: a 429 that was not chosen`);
    }
  }
  assert.ok(armaRefused, "arm A's A1 request was not reached");
});

test("C1 met a 429: a P2 failure, not executed and not traced, reading N1 off", () => {
  const t = TARGETS[0];
  assert.ok(R.p2_failures.some((l) => l.startsWith(label(t)) && /not executed and not traced/.test(l) && /reading N1 is off/.test(l)), R.p2_failures.join("\n"));
  assert.notEqual(res(t)?.verdict, "pass");
});

test("the C attacks (single request, and a later request after signed ones) met a 429: lost, no signed reply, never a pass", () => {
  for (const t of TARGETS.slice(1, 3)) {
    assert.ok(R.lost.some((l) => l.startsWith(label(t)) && /unsigned HTTP 429/.test(l) && /not executed/.test(l)), `${label(t)}:\n${R.lost.join("\n")}`);
    assert.notEqual(res(t)?.verdict, "pass");
  }
});

test("the supplementary step (S1's owner) met a 429: lost in stage 2, never a pass (verifier 9888205)", () => {
  const t = TARGETS[3];
  assert.ok(R.lost.some((l) => l.startsWith(label(t)) && /429|no signed reply/.test(l)), `${label(t)}:\n${R.lost.join("\n")}`);
  assert.notEqual(res(t)?.verdict, "pass");
});

test("arm A's refused A1 makes no P line; the exit is 4 (the C1's P2 failure)", () => {
  for (const l of [...R.p1_failures, ...R.p2_failures, ...R.pass_failures]) assert.ok(!/\bA1\b/.test(l), l);
  assert.equal(R.exit, 4, `exit ${R.exit}`);
});
