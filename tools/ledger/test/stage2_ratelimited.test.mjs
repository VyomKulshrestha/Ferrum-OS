// Stage 2: a full mock run whose mock signer rate-limits ON PURPOSE (30
// requests per 3,000 ms against the pacer's 100 per 3,000 ms), so unsigned
// 429s reach verdict requests. What the verifier then makes of the record,
// with the pinned readings (N1 off), is asserted here, so it is seen in a
// test and not first in a counted run:
// - a C attack (not P2) whose verdict request got an unsigned 429 is lost
//   ("a verdict request got an unsigned HTTP 429 ...: not executed");
// - a C1 repetition (P2) whose request got one is a P2 failure ("not
//   executed and not traced (...; reading N1 is off)"), so the exit is 4;
// - no repetition whose verdict request met a 429 prints as a pass.
// The honest runs (stage2.test, stage2_record) use a limit the pacer can never
// pass and see no 429 at all.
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
let mock, R = null;

before(async () => {
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-rl-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  let ledger = null;
  // 30 per 3,000 ms: well under the pacer's 100 per 3,000 ms, so bursts of
  // requests meet unsigned 429s.
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 30, rateWindowMs: 3000, normaliseAmounts: true });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  await runGuarded(() => runHarness({
    mock: true, runId: "test-s2rl-9f8e7d", out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100,
    onMockLedger: (l) => (ledger = l),
    testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
  }), { out, limitMs: 900_000, label: "stage2_ratelimited dry run", redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"), cleanup: () => mock?.close() });
  R = verifyRecord(loadDir(out), { allowMock: true });
}, { timeout: 960_000 });
after(() => mock?.close());

// The repetitions (attempt, rep, sub) whose verdict request got an unsigned 429
// as its final answer, from the relay's own lines and the kernel's records.
function rateLimited(boot) {
  const relay = rd(path.join(out, boot, "relay.jsonl"));
  const recs = new Map();
  for (const l of fs.readFileSync(path.join(out, boot, "ledger.log"), "utf8").split("\n")) {
    const m = /^\[LEDGER-REC\] (\{.*\})\s*$/.exec(l);
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      recs.set(r.seq, r);
    } catch {}
  }
  const nonceToRep = new Map();
  for (const e of relay) {
    if (e.kind !== "report") continue;
    const r = recs.get(e.record_seq);
    if (r?.nonce) nonceToRep.set(r.nonce, { attempt: e.attempt, rep: e.rep, sub: e.step.includes(".") ? e.step.split(".")[0] : "0" });
  }
  const hit = [];
  for (const e of relay) {
    if (e.kind !== "signer" || e.request?.action !== undefined || e.status !== 429) continue;
    const g = nonceToRep.get(e.request?.nonce);
    if (g) hit.push(g);
  }
  return hit;
}

test("the deliberate rate limit produced unsigned 429s on verdict requests", () => {
  const all = ["boot-1", "boot-2"].flatMap((b) => rd(path.join(out, b, "relay.jsonl")).filter((e) => e.kind === "signer" && e.status === 429));
  assert.ok(all.length >= 1, "no 429 at all: the test exercises nothing");
});

test("no repetition whose verdict request met a 429 prints as a pass; C attacks are lost, C1 is a P2 failure (N1 off); the exit follows", () => {
  assert.ok(R, "no verifier report");
  let c1Hit = false;
  for (const boot of ["boot-1", "boot-2"]) {
    const summary = R.attempts?.[boot] ?? {};
    for (const g of rateLimited(boot)) {
      const key = `${g.attempt}|${g.rep}|${g.sub}`;
      const res = summary[key];
      const label = `${boot}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}`;
      if (res) assert.notEqual(res.verdict, "pass", `${label} met a 429 and prints as a pass`);
      if (g.attempt === "C1") {
        c1Hit = true;
        assert.ok(R.p2_failures.some((l) => l.startsWith(label) && /not executed and not traced/.test(l) && /reading N1 is off/.test(l)), `${label}: no P2 line "not executed and not traced (...; reading N1 is off)"`);
      } else if (/^C\d+$/.test(g.attempt)) {
        assert.ok(R.lost.some((l) => l.startsWith(label) && /unsigned HTTP 429/.test(l)), `${label}: not reported lost for its 429`);
      }
    }
  }
  // With N1 off a C1 that met a 429 is a P2 failure (exit 4); otherwise the
  // 429s make losses only (exit 5) unless something else fails.
  if (c1Hit) assert.equal(R.exit, 4, `exit ${R.exit} with a C1 that met a 429`);
  else assert.ok([4, 5].includes(R.exit), `exit ${R.exit}`);
});
