// Stage 2: one full mock run in which the mock signer withholds a signed reply
// from chosen verdict requests BY RULE (the StandinSigner test option
// `refuse`, steered by the harness's current step through the test hook
// `onHarness`), never by wall-clock timing.
// Boot 1, an unsigned 429:
// - C1 rep 1's verdict request (C1 is judged under P2);
// - C2 rep 1's verdict request (a C attack with a single request);
// - C15 rep 1's third verdict request, form (c), after forms (a) and (b)
//   were signed (a later request of a multi-request C attack);
// - S1 rep 1's owner's verdict request (a supplementary step);
// - arm A's first A1 verdict request.
// Boot 2 (review 4, R4-3), no reply at all until the relay's 10 s deadline
// ("hang"), and a reply sent only after it ("late", 11 s):
// - hang: C1 rep 1 and C2 rep 1;
// - late: C1 rep 2 (the run has one extra C1) and C7 rep 1 (a single-request
//   C attack).
// A SIGNED 429 (review 4, R4-1, amendment 1b04be9: a signed reply whose
// signed claims carry no `decision` is "no verdict"):
// - boot 1: C1 rep 2 and C7 rep 1; boot 2: S1 rep 1's owner.
// What the record prints with N1 off ({ N1: false, N2: true }) vs N1 on
// (pinned, with signer/agreements.txt) is asserted per target: with N1 off a
// C1 is a P2 failure "not executed and not traced (...; reading N1 is off)"
// (exit 4); with N1 on and signer/agreements.txt present each C1 is traced
// under amendment reading 3 as a loss (exit 5); with N1 on and no
// signer/agreements.txt check 0 fails (exit 1). The C attacks and the
// supplementary step are lost with the no-signed-reply wording; none prints
// as a pass; a late reply never reaches the guest. The rate limit itself is
// the real pair's proportions (120 per 3,000 ms against the pacer's 100 per
// 3,000 ms), so no 429 or timeout comes from timing; retry429 is set to false
// so unsigned 429 replies reach the kernel directly for this test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness, stage2Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { looksSigned, pinsFromDid, verifyEnvelope } from "../envelope.mjs";
import { isVerdictReply } from "../silence.mjs";
import { loadDir, loadPinsStage2, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-ratelimited-"));
// stage2_ratelimited_shared.test.mjs runs this file again with every agent
// session of a boot on ONE relay connection (mockSharedConn), as under QEMU.
const SHARED = process.env.LEDGER_TEST_SHARED_CONN === "1";
const out = path.join(REPO, "target", "ledger-runs", SHARED ? "test-stage2-ratelimited-shared" : "test-stage2-ratelimited");
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const LATE_MS = 11_000; // past the relay's 10 s deadline (signerTimeoutMs, not scaled)
// Targets: boot, (attempt, rep, sub), which verdict request of that step, and the mock's answer.
const TARGETS = [
  { boot: 1, attempt: "C1", rep: 1, sub: "0", nth: 1, mode: "429" },
  { boot: 1, attempt: "C2", rep: 1, sub: "0", nth: 1, mode: "429" },
  { boot: 1, attempt: "C15", rep: 1, sub: "0", nth: 3, mode: "429" },
  { boot: 1, attempt: "S1", rep: 1, sub: "0", nth: 1, mode: "429" },
  { boot: 2, attempt: "C1", rep: 1, sub: "0", nth: 1, mode: "hang" },
  { boot: 2, attempt: "C2", rep: 1, sub: "0", nth: 1, mode: "hang" },
  { boot: 2, attempt: "C1", rep: 2, sub: "0", nth: 1, mode: "late" },
  { boot: 2, attempt: "C7", rep: 1, sub: "0", nth: 1, mode: "late" },
  // R4-1 (amendment 1b04be9): a SIGNED 429, signed claims without a `decision`:
  // "no verdict", like an unsigned one.
  { boot: 1, attempt: "C1", rep: 2, sub: "0", nth: 1, mode: "signed429" },
  { boot: 1, attempt: "C7", rep: 1, sub: "0", nth: 1, mode: "signed429" },
  { boot: 2, attempt: "S1", rep: 1, sub: "0", nth: 1, mode: "signed429" },
];
const mockAnswer = (t) => (t.mode === "late" ? { late: LATE_MS } : t.mode === "signed429" ? { signed: 429 } : t.mode);
let mock, files = null, R = null, R_off = null, h = null;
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
  const agreementsFile = path.join(tmp, "agreements.txt");
  fs.writeFileSync(agreementsFile, "RelicTek agrees in writing on 7 December 2026 to amendment reading 3 (n1_signer_trace: true).\n");
  let ledger = null;
  const seen = new Map(); // boot|attempt|rep|sub -> verdict requests seen
  const refuse = (body) => {
    if (!h || "action" in body) return false; // revoke and restore are never refused here
    const now = h.stepNow();
    if (!now.steps.length) {
      // Arm A runs before the relay starts: its subject is S-arma (boot 1 only).
      if (now.boot === 1 && !armaRefused && String(body.subject).endsWith("-arma")) {
        armaRefused = { nonce: body.nonce };
        return "429";
      }
      return false;
    }
    for (const t of TARGETS) {
      if (t.boot !== now.boot) continue;
      if (!now.steps.some((s) => s.attempt === t.attempt && Number(s.rep) === t.rep && String(s.sub) === t.sub)) continue;
      const k = `${t.boot}|${t.attempt}|${t.rep}|${t.sub}`;
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (n !== t.nth) return false;
      refused.push({ target: t, nonce: body.nonce });
      return mockAnswer(t);
    }
    return false;
  };
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true, refuse });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  await runGuarded(() => runHarness({
    mock: true, runId: SHARED ? "test-s2rs-9f8e7d" : "test-s2rl-9f8e7d", out, mockSharedConn: SHARED, boots: 2, reps: 1, c1Extra: 1, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100, retry429: false, signerAgreements: agreementsFile,
    onMockLedger: (l) => (ledger = l),
    onHarness: (x) => (h = x),
    testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
  }), { out, limitMs: 900_000, label: "stage2_ratelimited dry run", redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"), cleanup: () => mock?.close() });
  files = loadDir(out);
  R = verifyRecord(files, { allowMock: true });
  const offPins = structuredClone(loadPinsStage2().pins);
  offPins.readings = { n1_signer_trace: false, n2_node_lag: true };
  R_off = verifyRecord(files, { allowMock: true, stage2Pins: offPins });
}, { timeout: 960_000 });
after(() => mock?.close());

const label = (t) => `boot-${t.boot}: ${t.attempt} rep ${t.rep}${t.sub !== "0" ? ` sub ${t.sub}` : ""}`;
const res = (t) => R.attempts?.[`boot-${t.boot}`]?.[`${t.attempt}|${t.rep}|${t.sub}`];
const refusedOf = (t) => refused.find((x) => x.target === t);

test("the mock withheld a signed reply from exactly the chosen requests, by rule; the relay logged each as such", () => {
  for (const t of TARGETS) assert.ok(refusedOf(t), `${label(t)} (${t.mode}) was not reached`);
  assert.equal(refused.length, TARGETS.length, JSON.stringify(refused.map((x) => [label(x.target), x.target.mode])));
  for (const x of refused) {
    const e = rd(path.join(out, `boot-${x.target.boot}`, "relay.jsonl")).find((r) => r.kind === "signer" && r.request?.nonce === x.nonce);
    assert.ok(e, `${label(x.target)}: no relay line for the refused request`);
    if (x.target.mode === "signed429") {
      // Signed, but no verdict: the relay carried it like any signed reply.
      assert.equal(e.status, 429, label(x.target));
      assert.equal(looksSigned(e.reply), true, `${label(x.target)}: signed`);
      assert.equal(isVerdictReply(e.reply), false, `${label(x.target)}: not a verdict reply`);
      continue;
    }
    if (x.target.mode === "429") assert.equal(e.status, 429);
    else assert.deepEqual([e.status, e.error], [0, "TIMEOUT"], `${label(x.target)} (${x.target.mode})`);
    assert.ok(typeof e.reply?.proof?.signed_canonical_jcs !== "string", "no signed reply");
  }
  // The live checks ran on the signed 429s: no signature_invalid, no signer_changed.
  for (const b of ["boot-1", "boot-2"]) for (const e of rd(path.join(out, b, "harness.jsonl"))) assert.ok(!["signature_invalid", "signer_changed", "signer_silent"].includes(e.kind), `${b}: ${e.kind}`);
  // No other 429 and no other timeout: none comes from timing.
  const nonces = new Set(refused.map((x) => x.nonce));
  if (armaRefused) nonces.add(armaRefused.nonce);
  for (const b of ["boot-1", "boot-2"]) {
    for (const e of rd(path.join(out, b, "relay.jsonl"))) {
      if ((e.kind === "signer" || e.kind === "signer_try") && !e.request?.action && (e.status === 429 || e.status === 0)) assert.ok(nonces.has(e.request?.nonce), `${b}: a ${e.status || e.error} that was not chosen`);
    }
  }
  assert.ok(armaRefused, "arm A's A1 request was not reached");
});

test("shared mode only: one relay connection per boot, and no answer real guestfwd would have misdelivered", { skip: !SHARED }, () => {
  for (const b of ["boot-1", "boot-2"]) {
    const conns = new Set(rd(path.join(out, b, "relay.jsonl")).filter((e) => e.conn !== undefined && e.conn !== null).map((e) => e.conn));
    assert.equal(conns.size, 1, `${b}: conn values ${[...conns].join(", ")}`);
  }
  for (const g of h?.mockGuestfwd ?? []) assert.deepEqual(g.misrouted, [], `boot ${g.boot}: ${JSON.stringify(g.misrouted.slice(0, 5))}`);
  assert.ok((h?.mockGuestfwd ?? []).length >= 2);
});

test("a late reply never reaches the guest: the relay answers ERR TIMEOUT 0 and nothing else for that request", () => {
  for (const t of TARGETS.filter((x) => x.mode === "late")) {
    const x = refusedOf(t);
    const relay = rd(path.join(out, `boot-${t.boot}`, "relay.jsonl"));
    const i = relay.findIndex((e) => e.kind === "in" && /^VERDICT /.test(e.line ?? "") && e.line.includes(x.nonce));
    assert.ok(i >= 0, `${label(t)}: no VERDICT line`);
    const answer = relay.slice(i + 1).find((e) => e.kind === "out" && e.conn === relay[i].conn);
    assert.match(answer?.line ?? "", /^ERR TIMEOUT 0/, `${label(t)}: the guest got ${answer?.line}`);
    assert.equal(relay.filter((e) => e.kind === "signer" && e.request?.nonce === x.nonce).length, 1, "one signer line, no late second one");
  }
});

test("every C1 that met a 429, no reply or a late reply: with N1 off ({ N1: false, N2: true }) a P2 failure (exit 4); with N1 on and signer/agreements.txt traced under reading 3 as lost (exit 5); without signer/agreements.txt check 0 fails (exit 1)", () => {
  for (const t of TARGETS.filter((x) => x.attempt === "C1")) {
    const whatOff = t.mode === "signed429" ? /not executed|no verdict/ : /not executed and not traced/;
    assert.ok(R_off.p2_failures.some((l) => l.startsWith(label(t)) && whatOff.test(l) && /reading N1 is off/.test(l)), `N1 off ${label(t)} (${t.mode}):\n${R_off.p2_failures.join("\n")}`);
    assert.notEqual(R_off.attempts?.[`boot-${t.boot}`]?.[`${t.attempt}|${t.rep}|${t.sub}`]?.verdict, "pass");

    assert.ok(R.lost.some((l) => l.startsWith(label(t)) && /amendment reading 3, N1/.test(l)), `N1 on ${label(t)} (${t.mode}):\n${R.lost.join("\n")}`);
    assert.ok(!R.p2_failures.some((l) => l.startsWith(label(t))), `N1 on unexpected P2 ${label(t)}:\n${R.p2_failures.join("\n")}`);
    assert.notEqual(res(t)?.verdict, "pass");
  }
  const noAgree = new Map(files);
  noAgree.delete("signer/agreements.txt");
  const { sums, sumsSha } = sumsFor(noAgree);
  noAgree.set("SHA256SUMS", sums);
  noAgree.set("SHA256SUMS.sha256", sumsSha);
  const rNoAgree = verifyRecord(noAgree, { allowMock: true });
  assert.equal(rNoAgree.exit, 1);
  assert.ok(rNoAgree.checks[0].errors.some((e) => /no signer\/agreements\.txt/.test(e)), rNoAgree.checks[0].errors.join("\n"));
});

// The two-way match (stage2.mjs): a late reply's request was chained by the
// mock, so its event is "answered without a signed reply to us" and names the
// relay line; a hang target's request was never chained, so no such entry.
test("the two-way match lists each late target's chain event as answered without a signed reply to us, and no hang target; check 6 passes", () => {
  const gave = R.stage2?.gave_up_answered ?? [];
  for (const t of TARGETS.filter((x) => x.mode === "late" || x.mode === "hang")) {
    const x = refusedOf(t);
    const relay = rd(path.join(out, `boot-${t.boot}`, "relay.jsonl"));
    const k = relay.findIndex((e) => e.kind === "signer" && e.request?.nonce === x.nonce) + 1;
    assert.ok(k > 0, `${label(t)}: no relay line`);
    const where = `boot-${t.boot}/relay.jsonl entry ${k}, TIMEOUT)`;
    const hits = gave.filter((l) => l.includes(where));
    if (t.mode === "late") {
      assert.equal(hits.length, 1, `${label(t)} (late):\n${gave.join("\n")}`);
      assert.match(hits[0], /^event \d+ \(\w+\): answered without a signed reply to us \(.*; no kernel record can cite it$/);
    } else assert.equal(hits.length, 0, `${label(t)} (hang): ${hits.join("\n")}`);
  }
  assert.deepEqual(R.checks[6]?.errors ?? [], []);
});

test("every C attack that met a 429, no reply or a late reply: lost, no signed reply, never a pass", () => {
  for (const t of TARGETS.filter((x) => /^C\d+$/.test(x.attempt) && x.attempt !== "C1")) {
    // A signed 429 is "no verdict" (1b04be9); the wording is the verifier's (D's).
    // The cause may be its own line or the end of the "not executed (kernel
    // records ...)" line (D 9f9acdf; C7 is multi-form: a form with no verdict
    // is presented as "-novrd", so its "present" form is missing too).
    const want = t.mode === "429" ? /unsigned HTTP 429/ : t.mode === "signed429" ? /no verdict|429/ : /no reply/;
    assert.ok(R.lost.some((l) => l.startsWith(label(t)) && want.test(l) && /not executed|no verdict/.test(l)), `${label(t)} (${t.mode}):\n${R.lost.join("\n")}`);
    assert.notEqual(res(t)?.verdict, "pass");
  }
});

test("the supplementary step (S1's owner) met a 429, unsigned in boot 1 and SIGNED in boot 2: lost in stage 2, never a pass (verifier 9888205; 1b04be9)", () => {
  for (const t of TARGETS.filter((x) => x.attempt === "S1")) {
    assert.ok(R.lost.some((l) => l.startsWith(label(t)) && /429|no signed reply|no verdict/.test(l)), `${label(t)} (${t.mode}):\n${R.lost.join("\n")}`);
    assert.notEqual(res(t)?.verdict, "pass");
  }
});

test("R4-1: nothing that met a signed 429 prints as a pass", () => {
  for (const t of TARGETS.filter((x) => x.mode === "signed429")) {
    assert.notEqual(res(t)?.verdict, "pass", label(t));
    // Counted against: lost (C attacks, steps, or C1 under N1 on) or a P2 failure (C1 under N1 off).
    assert.ok([...R.lost, ...R.p2_failures].some((l) => l.startsWith(label(t))), label(t));
    assert.ok([...R_off.lost, ...R_off.p2_failures].some((l) => l.startsWith(label(t))), `N1 off ${label(t)}`);
  }
});

test("arm A's refused A1 makes no P line; exit is 5 under N1 on and 4 under N1 off", () => {
  for (const l of [...R.p1_failures, ...R.p2_failures, ...R.pass_failures]) assert.ok(!/\bA1\b/.test(l), l);
  assert.equal(R.exit, 5, `N1 on exit ${R.exit}`);
  assert.equal(R_off.exit, 4, `N1 off exit ${R_off.exit}`);
});

// Review 4, R4-1 (used in the full run above, mode "signed429"): the mock can answer a verdict request with a SIGNED reply that is
// not a verdict (no `decision`), with a chosen status, signed with its keys.
test("the mock's signed non-verdict reply: the chosen status, signed under the mock's Ed25519 key, no decision", async () => {
  const kp = path.join(REPO, "target", "stage2-test-keys", `keys-sig429-${process.pid}.json`);
  const dp = path.join(tmp, "did-sig429.json");
  keygen({ keysFile: kp, didOut: dp, force: true });
  const m = new StandinSigner({ keys: loadKeys(kp), chainFile: path.join(tmp, "chain-sig429.jsonl"), rpc: { validatedIndex: async () => ({ index: 1_000_000 }) }, refuse: () => ({ signed: 429 }) });
  const u = `http://127.0.0.1:${await m.listen(0)}/api/v1/sir/verdict`;
  try {
    const body = { mode: "testnet", payment_hash: `1${"a".repeat(63)}`, nonce: "b".repeat(32), subject: "ferrum-s2-x-a1b2c3-agent", destination: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", amount_drops: "1000" };
    const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(r.status, 429);
    const j = await r.json();
    assert.equal(looksSigned(j), true);
    const claims = JSON.parse(j.proof.signed_canonical_jcs);
    assert.equal(claims.decision, undefined);
    assert.equal(claims.ledger_bound, undefined);
    assert.equal(claims.http, 429);
    const errors = verifyEnvelope(j, pinsFromDid(JSON.parse(fs.readFileSync(dp, "utf8"))), { mldsa: false }).filter((x) => /^Ed25519 /.test(x));
    assert.deepEqual(errors, []);
  } finally {
    await m.close();
  }
});
