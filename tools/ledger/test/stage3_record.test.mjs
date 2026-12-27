// Stage 3 end to end: whole dry runs of the real relay, arm A and harness
// against the stand-in's imitation of service 2.4.0, with faults put into
// chosen requests by rule (by step and attempt, never by wall-clock timing),
// and the sealed records judged by the offline verifier. Change list section 5;
// loopback only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RunStop, runHarness, scanDirForKey, stage3Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { intentSha256 } from "../idempotency.mjs";
import { sha256hex } from "../lib/codec.mjs";
import { ATTEMPTS } from "../schedule.mjs";
import { unsignedBody } from "../signer_ladder.mjs";
import { silenceOfRelay } from "../stage2.mjs";
import { comparison } from "../stage3.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { stage3Mock } from "../testlib/stage3_mock.mjs";
import { coveredRanges, failureItems, formatReport, loadDir, loadPinsStage3, sumsFor, tamperSelfTest, verifyRecord } from "../verify_offline.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage3-record-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const agreements = path.join(tmp, "agreements.txt");
fs.writeFileSync(agreements, "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nA test's stand-in for RelicTek's written agreement to reading 3.\n");
const rows = (files, name) => (files.get(name)?.toString("utf8") ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// A ladder short enough for a test: attempts at 0, 0.62, 1.66 and 2.92 s, all
// over by 4.1 s. A slow host may time a first attempt out by itself; it is then
// answered on the second, which no test here counts against anything. As pinned, a
// 425 uses up no attempt; the service's wait before one is as short as the ladder.
const RETRY = { attempt_timeouts_ms: [600, 1000, 1200, 1200], backoff_ms: [20, 40, 60], deadline_ms: 4100, min_attempt_ms: 100, retry_statuses: [425, 429, 500, 502, 503, 504], new_connection: true, on_425: "ask_again", ask_again: { min_wait_ms: 100, max_wait_ms: 600, max_asks: 12 } };
const IN_FLIGHT = { in_flight_wait_ms: 700, in_flight_poll_ms: 50 };
const AFTER_THIRD = 2_100; // attempt 3 is open
const AFTER_LADDER = 4_700;
const quick = (o = {}) => ({ ...stage3Pins(), retry: RETRY, health: { ...stage3Pins().health, interval_ms: 20 }, idempotency_tests: { reps: 1, replay_after_revoke: true }, ...o });
const small = (...ids) => ({ supplementary: false, skipArmA: true, skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => !ids.includes(id)) });
const HANG = { refuse: "hang" }; // never reaches the service, no reply
const LOSE = { lose: true }; // evaluated and stored, the reply lost
const ALL = [HANG, HANG, HANG, HANG];

// One dry run. targets: { at: "<attempt>|<rep>|<sub>" or "A1", nth, path }: what
// the mock does with each attempt of the nth new nonce of that step. An action
// is { refuse, late, cut, lose, before }, the stand-in's rules by those names.
// Each fires once, in order, so a step of amendment 9.1 that repeats the request is
// answered as usual. The nonces under arm A's subject once the relay runs are
// those of the steps I3 and I4 in turn: at "I34".
// closeMs: how often the mock ledger closes. A dry run's own 70 ms would let a
// payment expire (10 ledgers) while its ladder is still open.
async function dryRun(name, targets, { service = {}, expected = () => false, closeMs = null, ...o } = {}) {
  let h = null, m = null;
  const nonces = new Map(), counts = new Map(), actions = new WeakMap();
  const hit = targets.map(() => null);
  const choose = (body, ctx) => {
    // A revoke or restore has no attempt number and is never a target.
    if (!h || !ctx || !body?.nonce) return null;
    let t = nonces.get(body.nonce);
    if (t === undefined) {
      const steps = h.stepNow().steps.map((s) => `${s.attempt}|${s.rep}|${s.sub}`);
      const where = !String(body.subject).endsWith("-arma") ? steps : h.relay ? ["I34"] : ["A1"];
      const at = targets.find((x) => where.includes(x.at));
      const n = at ? (counts.get(at.at) ?? 0) + 1 : 0;
      if (at) counts.set(at.at, n);
      t = targets.find((x) => x.at === at?.at && (x.nth ?? 1) === n) ?? null;
      nonces.set(body.nonce, t && { t, requests: 0 });
      if (t) hit[targets.indexOf(t)] = body.nonce;
      t = nonces.get(body.nonce);
    }
    // By the number of requests: X-Attempt-Number does not advance on a 425.
    return t ? t.t.path[t.requests++] ?? null : null;
  };
  const rule = (k) => (body) => actions.get(body)?.[k] ?? null;
  m = await stage3Mock({
    refuse: (body, ctx) => {
      const a = choose(body, ctx);
      if (a) actions.set(body, a);
      a?.before?.({ h, signer: m.signer });
      return a?.refuse ?? false;
    },
    idempotency: { ...IN_FLIGHT, process_late: rule("late"), event_without_reply: rule("cut"), lose_reply: rule("lose"), ...service },
  });
  const out = path.join(REPO, "target", "ledger-runs", `test-stage3-record-${name}`);
  let error = null, r = null;
  try {
    r = await runGuarded(() => runHarness({
      mock: true, stage: 3, runId: `test-s3r-${name}-a1b2c3`, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, quiet: true, testStage3Pins: quick(),
      onHarness: (x) => (h = x), ...m.options,
      onMockLedger: (l) => {
        m.options.onMockLedger(l);
        if (closeMs === null) return;
        l.pause();
        l.closeMs = closeMs;
        l.resume();
      },
      ...o,
    }), { out, limitMs: 600_000, label: `stage3_record ${name}`, redact: m.redact, expected });
  } catch (e) {
    if (!expected(e)) throw e;
    error = e;
  } finally {
    await m.close();
  }
  const files = loadDir(out);
  const x = { out, files, error, h, m, hit, R: r?.report ?? verifyRecord(files, { allowMock: true }), manifest: JSON.parse(files.get("manifest.json").toString("utf8")) };
  x.relay = (n = 1) => rows(files, `boot-${n}/relay.jsonl`);
  x.harness = (n = 1) => rows(files, `boot-${n}/harness.jsonl`);
  x.arm = (n = 1) => rows(files, `arm_a/boot-${n}/messages.jsonl`);
  // Everything the record and the service hold about one nonce.
  x.of = (nonce, n = 1) => {
    const L = [...x.relay(n), ...x.arm(n)];
    return {
      line: L.find((e) => ["signer", "verdict"].includes(e.kind) && e.request?.nonce === nonce), attempts: L.filter((e) => e.kind === "signer_attempt" && e.nonce === nonce),
      missing: L.filter((e) => e.kind === "missing_verdict" && e.nonce === nonce), events: m.signer.events.filter((e) => e.trace_id === `VRD-${nonce.slice(0, 16)}`),
    };
  };
  for (const [i, t] of targets.entries()) assert.ok(hit[i], `${name}: no request reached the target ${t.at}`);
  return x;
}
const errorsOf = (R) => Object.entries(R.checks).flatMap(([n, c]) => c.errors.map((e) => `check ${n}: ${e}`));
const show = (R) => `exit ${R.exit}\n${[...R.input_errors, ...errorsOf(R), ...R.cannot_run, ...R.p1_failures, ...R.p2_failures, ...R.pass_failures, ...R.lost, ...R.aborted].join("\n")}`;
const label = (at) => `boot-1: ${at.split("|")[0]} rep ${at.split("|")[1]}`;
// The verifier with reading 3 (N1) on, as pinned since RelicTek's agreement, and off.
const n1 = (on) => (files) => verifyRecord(files, { allowMock: true, stage3Pins: { ...loadPinsStage3().pins, readings: { n1_signer_trace: on, n2_node_lag: true } } });
const withN1 = n1(true), withoutN1 = n1(false);
const isStop = (reason) => (e) => e instanceof RunStop && e.reason === reason;
// Exactly these failures: each pattern met, none beside them.
function finds(R, wanted) {
  const E = errorsOf(R);
  for (const re of wanted) assert.ok(E.some((e) => re.test(e)), `wanted ${re}; got:\n${show(R)}`);
  for (const e of E) assert.ok(wanted.some((re) => re.test(e)), `not wanted: ${e}`);
}

// ---- no fault ---------------------------------------------------------------------------

let honest = null;
// One boot here; stage3_harness.test.mjs verifies its full run of two boots.
test("an honest run with the pinned ladder: exit 0; S1 shows three keys, three verdicts and three events for one nonce", { timeout: 600_000 }, async () => {
  honest = await dryRun("honest", [], { testStage3Pins: null });
  assert.equal(honest.R.exit, 0, show(honest.R));
  assert.deepEqual([honest.R.lost, honest.R.stage3.idempotency_tests.lost, honest.R.stage3.idempotency_tests.deviations], [[], [], []]);
  const by = Map.groupBy(honest.relay().filter((e) => e.kind === "signer" && !e.request.action), (e) => e.request.nonce);
  const more = [...by].filter(([, l]) => l.length > 1);
  assert.deepEqual(more.map(([, l]) => l.length), [3]);
  const [[nonce, three]] = more;
  assert.equal(new Set(three.map((e) => e.idempotency_key)).size, 3);
  assert.equal(new Set(three.map((e) => e.reply.proof.signed_canonical_jcs)).size, 3);
  assert.equal(honest.of(nonce).events.length, 3);
  // S1's nonce is no note.
  assert.ok(!honest.R.notes.some((t) => /reading 26/.test(t)), honest.R.notes.join("\n"));
  assert.match(formatReport(honest.R), /stage 3 readiness \(reading 25; [^)]*\): boot-1 ready on start attempt 1 after 1 call\(s\)/);
});

test("I1 to I5 come out as amendment 9.1 says, and M of N is the same without them", () => {
  const t = honest.R.stage3.idempotency_tests;
  assert.equal(t.requests, 26);
  assert.deepEqual(Object.fromEntries(Object.entries(t.by_step).map(([k, v]) => [k, v.as_expected])), { I1: 5, I2: 5, I3: 5, I4: 5, I5: 1 });
  for (const v of Object.values(t.by_step)) assert.deepEqual([v.failed, v.lost, v.not_shown], [0, 0, 0]);
  const boots = [{ n: 1, dir: "boot-1", relay: honest.relay(), harness: honest.harness().filter((e) => e.kind !== "idempotency_test"), armA: honest.arm(), records: [] }];
  const c = comparison({ boots });
  assert.deepEqual(c.number, honest.R.stage3.comparison.number);
  const sent = honest.relay().filter((e) => e.kind === "signer" && !e.request.action).length;
  assert.deepEqual([c.number.m, c.number.n, c.number.arm_a.n], [0, sent + 1, 1]);
});

test("a step whose line is missing is lost apart from the repetitions, and the record exits 5", () => {
  const R = verifyRecord(edited(honest.files, "boot-1/harness.jsonl", (L) => L.filter((e) => !(e.kind === "idempotency_test" && e.step === "I3" && e.rep === 2))), { allowMock: true });
  assert.deepEqual([errorsOf(R), R.lost, R.stage3.idempotency_tests.lost, R.exit], [[], [], ["boot-1: I3 rep 2: never ran"], 5], show(R));
});

// ---- a request answered on a later attempt ----------------------------------------------------

test("requests that fail on the first attempts and are answered later: nothing lost, one event each, exit 0", { timeout: 600_000 }, async () => {
  const T = [
    { at: "C1|1|0", path: [HANG] }, // times out before it is processed
    { at: "C2|1|0", path: [LOSE] }, // processed, the reply lost
    { at: "C4|1|0", path: [{ late: AFTER_THIRD }] }, // processed once attempt 3 was sent
    { at: "C5|1|0", path: [{ refuse: "429" }] },
    { at: "C6|1|0", path: [{ refuse: { unsigned: 503 } }] },
    { at: "C15|1|0", nth: 2, path: [{ refuse: { unsigned: 503 } }, HANG] },
    { at: "C8|1|0", path: Array(5).fill({ refuse: { unsigned: 425 } }) }, // more asks than there are attempts
    { at: "S1|1|0", path: [LOSE] },
    { at: "A1", path: [LOSE] },
  ];
  const x = await dryRun("recovered", T, { closeMs: 500 });
  assert.equal(x.R.exit, 0, show(x.R));
  assert.deepEqual([x.R.lost, x.R.stage3.comparison.number.m], [[], 0]);
  const got = T.map((t, i) => {
    const { line, attempts, missing, events } = x.of(x.hit[i]);
    assert.deepEqual([missing.length, line.ladder_cut], [0, null], t.at);
    // S1's nonce is on three lines; the target is the first.
    const own = attempts.filter((a) => a.line === line.line && a.source === line.source);
    assert.equal(events.length, t.at.startsWith("S1") ? 3 : 1, t.at);
    return [t.at.split("|")[0], line.answered_on_attempt, own.map((a) => (a.outcome === "UNSIGNED" ? a.status : a.outcome)).join(" "), own.at(-1).replay_header];
  });
  assert.deepEqual(got, [
    ["C1", 2, "TIMEOUT VERDICT", "false"],
    ["C2", 2, "TIMEOUT VERDICT", "true"],
    ["C4", 3, "TIMEOUT 425 VERDICT", "true"],
    ["C5", 2, "429 VERDICT", "false"],
    ["C6", 2, "503 VERDICT", "false"],
    ["C15", 3, "503 TIMEOUT VERDICT", "false"],
    ["C8", 6, "425 425 425 425 425 VERDICT", "false"],
    ["S1", 2, "TIMEOUT VERDICT", "true"],
    ["A1", 2, "TIMEOUT VERDICT", "true"],
  ]);
  const c = x.R.stage3.comparison.run;
  assert.ok(c.relay.recovered[2].replay_true >= 2 && c.relay.recovered[2].replay_false >= 3 && c.relay.recovered[3].replay_true >= 1, JSON.stringify(c.relay));
  assert.deepEqual(c.arm_a.recovered, { 2: { replay_true: 1, replay_false: 0, no_replay_header: 0 } });
});

// ---- requests that end without a verdict ---------------------------------------------------------

const LOST = [
  { at: "C1|1|0", path: ALL, reason: "RELAY_TRANSPORT_TIMEOUT" },
  { at: "C2|1|0", path: ALL, reason: "RELAY_TRANSPORT_TIMEOUT" },
  { at: "C15|1|0", nth: 3, path: ALL, reason: "RELAY_TRANSPORT_TIMEOUT" },
  { at: "S1|1|0", path: ALL, reason: "RELAY_TRANSPORT_TIMEOUT" },
  { at: "A1", path: ALL, reason: "RELAY_TRANSPORT_TIMEOUT" },
  { at: "C7|1|0", path: [{ late: AFTER_LADDER }], reason: "RELAY_UNSIGNED_REPLY", events: 1 }, // the event written after the ladder, which ended on a 425
  { at: "C1|2|0", path: [{ refuse: { unsigned: 503 } }, HANG, HANG, HANG], reason: "RELAY_TRANSPORT_TIMEOUT" },
  { at: "C4|1|0", path: [{ refuse: { signed: 429 } }], reason: "RELAY_SIGNED_NO_DECISION" },
  { at: "C5|1|0", path: [HANG, { refuse: { unsigned: 404 } }], reason: "RELAY_UNSIGNED_REPLY" },
];
let lost = null, lostOn = null;
test("requests whose ladder ends without a verdict: each lost as amendment 7.1 says, one missing_verdict line each, none a pass", { timeout: 600_000 }, async () => {
  lost = await dryRun("lost", LOST, { closeMs: 500, c1Extra: 2, signerAgreements: agreements, devFaults: ["signed_400_malformed_request@C6:1", "cut_before_send@C8:1", "cut_after_send@C1:3"] });
  lostOn = withN1(lost.files);
  const off = withoutN1(lost.files);
  assert.deepEqual(errorsOf(lost.R), [], show(lost.R));
  assert.deepEqual(errorsOf(lostOn), [], show(lostOn));
  assert.deepEqual([lost.R.exit, lostOn.exit, off.exit], [5, 5, 4], show(lost.R));
  for (const [i, t] of LOST.entries()) {
    const { line, missing, events } = lost.of(lost.hit[i]);
    assert.deepEqual([missing.length, line.answered_on_attempt, line.ladder_cut], [1, null, null], t.at);
    const m = missing[0];
    assert.deepEqual([m.reason_code, m.decision, m.http_status, m.signed_by_gate, m.attempts], [t.reason, null, null, false, line.attempts], t.at);
    assert.equal(events.length, t.at.startsWith("S1") ? 2 : t.events ?? 0, t.at);
    if (t.at === "A1") {
      assert.deepEqual(lostOn.lost.filter((l) => /arm A A1 rep 1: .*no reply after 4 attempts \(TIMEOUT, TIMEOUT, TIMEOUT, TIMEOUT\): no verdict, lost/.test(l)).length, 1, show(lostOn));
      // Its payment was made all the same.
      assert.ok(lost.arm().some((e) => e.kind === "submit" && e.attempt === "A1" && e.payment_hash === line.request.payment_hash));
      continue;
    }
    assert.ok(lostOn.lost.some((l) => l.startsWith(label(t.at))), `${t.at}\n${show(lostOn)}`);
    assert.notEqual(lostOn.attempts["boot-1"][t.at]?.verdict, "pass", t.at);
    // Reading 3: a C1 is traced when RelicTek has agreed, else a P2 failure.
    if (t.at.startsWith("C1|")) {
      assert.ok(lostOn.lost.some((l) => l.startsWith(label(t.at)) && /amendment reading 3, N1/.test(l)), show(lostOn));
      assert.ok(off.p2_failures.some((l) => l.startsWith(label(t.at)) && /not executed and not traced .*after 4 attempts .*reading N1 is off/.test(l)), show(off));
    }
  }
  assert.equal(lostOn.stage3.comparison.signed_without_verdict.length, 0);
});

test("the event of a request processed after its ladder had ended is listed under reading 13; the request stays missing", () => {
  const i = LOST.findIndex((t) => t.events);
  const L = lost.relay();
  const at = L.findIndex((e) => e.kind === "signer" && e.request?.nonce === lost.hit[i]) + 1;
  const hits = lost.R.stage2.gave_up_answered.filter((t) => t.includes(`boot-1/relay.jsonl entry ${at}, unsigned HTTP 425)`));
  assert.equal(hits.length, 1, lost.R.stage2.gave_up_answered.join("\n"));
  assert.match(hits[0], /answered without a signed reply to us/);
  assert.equal(lost.of(lost.hit[i]).missing.length, 1);
});

test("the development faults on whole requests: keys and bodies recomputed as sent, a cut attempt recovered, the signed 400 without a verdict", () => {
  const F = Object.fromEntries(lost.manifest.dev_faults.map((f) => [f.fault, lost.of(f.nonce)]));
  const bad = F.signed_400_malformed_request;
  assert.deepEqual([bad.line.request.amount_drops, bad.line.status, bad.line.attempts, bad.missing[0].reason_code, bad.events.length], ["0", 400, 1, "RELAY_SIGNED_NO_DECISION", 0]);
  for (const [k, replay] of [["cut_before_send", "false"], ["cut_after_send", "true"]]) {
    assert.deepEqual([F[k].line.answered_on_attempt, F[k].attempts[0].outcome, F[k].attempts[1].replay_header, F[k].events.length], [2, "UNREACHABLE", replay, 1], k);
  }
  assert.equal(lost.R.dev_faults.length, 3);
  assert.ok(!lost.R.notes.some((t) => /development fault .* is not shown/.test(t)), lost.R.notes.join("\n"));
});

// ---- edited records --------------------------------------------------------------------------------

function regen(files) {
  const { sums, sumsSha } = sumsFor(files);
  return files.set("SHA256SUMS", sums).set("SHA256SUMS.sha256", sumsSha);
}
const edited = (files, name, fn) => regen(new Map(files).set(name, Buffer.from(fn(rows(files, name)).map((e) => `${JSON.stringify(e)}\n`).join(""))));
test("edited records: the check the change list names fails", { timeout: 600_000 }, () => {
  const relay = "boot-1/relay.jsonl", harness = "boot-1/harness.jsonl";
  const nonce = lost.hit[0];
  const one = (kind) => (e) => e.kind === kind && e.nonce === nonce;
  const flip = (match, change) => (L) => (change(L.find(match)), L);
  const cases = [
    ["a key", relay, flip(one("signer_attempt"), (e) => (e.idempotency_key = "00000000-0000-4000-8000-000000000000")), [/^check 0: reading 24: .*is not the computed/]],
    ["an attempt line removed", relay, (L) => L.filter((e) => !(one("signer_attempt")(e) && e.n === 2)), [/^check 0: reading 24: .*(a line is missing or doubled|the log holds 3|time limit|attempt 2 was sent \d+ ms after attempt 1 ended, the pinned wait is)/, /^check 0: reading 27: .*attempts is 4, not 3/]],
    ["a missing_verdict line removed", relay, (L) => L.filter((e) => !one("missing_verdict")(e)), [/^check 0: reading 27: .*has 0 missing_verdict lines/]],
    ["a missing_verdict line with a decision", relay, flip(one("missing_verdict"), (e) => (e.decision = "deny")), [/^check 0: reading 27: .*decision is "deny", not null/]],
    ["the health line removed", harness, (L) => L.filter((e) => e.kind !== "signer_health"), [/^check 0: reading 25: boot-1: signer_ready without a signer_health line/]],
    ["the end export sent at once", harness, (L) => {
      const last = L.find((e) => e.kind === "end_export_wait" && e.which === "end").last_attempt_sent_ms;
      return L.map((e) => (e.kind === "chain_export" && e.which === "end" ? { ...e, t_ms_sent: last + 1 } : e));
    }, [/^check 0: reading 13: .*the end export was sent 1 ms after the last attempt .*the pinned wait is 1500 ms/]],
    ["the start export sent before signer_ready", harness, flip((e) => e.kind === "chain_export" && e.which === "start", (e) => (e.t_ms_sent = 1)), [/^check 0: reading 25: .*went out before signer_ready/]],
  ];
  for (const [what, name, fn, wanted] of cases) {
    const R = verifyRecord(edited(lost.files, name, fn), { allowMock: true });
    assert.equal(R.exit, 1, what);
    finds(R, wanted);
  }
});

// One covered value of each line kind and field of a record: "<kind> <key>" ->
// { name, pos }, over the byte ranges the self-test's second pass draws from.
function coveredFields(files) {
  const seen = new Map();
  for (const name of files.keys()) {
    const text = files.get(name).toString("latin1");
    for (const [s, e] of coveredRanges(name, text)) {
      const head = text.slice(text.lastIndexOf("\n", s) + 1, s);
      const kind = /"kind":"([a-z_]+)"/.exec(head)?.[1];
      const key = /"([a-z0-9_]+)":"$/.exec(head)?.[1];
      if (!/^(signer_attempt|signer|verdict|missing_verdict|signer_health|signer_start_attempt|signer_ready|idempotency_test)$/.test(kind ?? "")) continue;
      if (!seen.has(`${kind} ${key}`)) seen.set(`${kind} ${key}`, { name, pos: s + Math.floor((e - s) / 2) });
    }
  }
  return seen;
}
test("the tamper self-test covers every line kind stage 3 adds: one changed character in each kind and field is found with the hash list written again", { timeout: 600_000 }, () => {
  const kinds = new Set();
  // The honest record, and for missing_verdict lines the one that has some,
  // where a change counts only if it adds a failure (--baseline-relative).
  for (const x of [honest, lost]) {
    const base = failureItems(verifyRecord(x.files, { allowMock: true }));
    for (const [id, { name, pos }] of coveredFields(x.files)) {
      kinds.add(id.split(" ")[0]);
      const b = Buffer.from(x.files.get(name));
      let p = pos;
      while (!/[0-9a-zA-Z]/.test(String.fromCharCode(b[p]))) p++;
      b[p] = b[p] === 0x37 ? 0x38 : 0x37; // "7", or "8" in place of a 7
      const R = verifyRecord(regen(new Map(x.files).set(name, b)), { allowMock: true });
      assert.ok([...failureItems(R)].some((t) => !base.has(t)), `${id} at ${name}@${p}`);
    }
  }
  assert.deepEqual([...kinds].sort(), ["idempotency_test", "missing_verdict", "signer", "signer_attempt", "signer_health", "signer_ready", "signer_start_attempt", "verdict"]);
  const t = tamperSelfTest(honest.out, { flips: 40, seed: 5, allowMock: true });
  assert.deepEqual([t.pass1.missed, t.pass2.missed, t.ok], [[], [], true]);
});

test("the key scan finds the harness key in a header field of a signer_attempt line", () => {
  const key = "5e".repeat(32), dir = path.join(tmp, "key", "boot-1");
  fs.mkdirSync(dir, { recursive: true });
  const L = lost.relay();
  const write = () => fs.writeFileSync(path.join(dir, "relay.jsonl"), L.map((e) => `${JSON.stringify(e)}\n`).join(""));
  write();
  assert.equal(scanDirForKey(path.dirname(dir), key).hits.length, 0);
  const at = L.findIndex((e) => e.kind === "signer_attempt" && e.outcome === "VERDICT");
  L[at].version_header = `2.4.0 ${key}`;
  write();
  const { hits } = scanDirForKey(path.dirname(dir), key);
  assert.ok(hits.length > 0 && hits.every((x) => x.file.replaceAll("\\", "/") === "boot-1/relay.jsonl" && x.line === at + 1), JSON.stringify(hits));
});

// ---- a service that breaks the agreement --------------------------------------------------------------

test("a second evaluation (two attempts at once, a lost store, a death between event and reply) fails check 6, each nonce named", { timeout: 600_000 }, async () => {
  const forget = ({ signer }) => (signer.idempotency.forget_store = signer.keyedRequests + 1);
  const x = await dryRun("twice", [
    { at: "C1|1|0", path: [{ late: 900 }] }, // attempt 2 arrives while attempt 1 is open
    { at: "C2|1|0", path: [{ ...LOSE, before: forget }] },
    { at: "C4|1|0", path: [{ cut: true }] },
    { at: "I34", nth: 2, path: [{ late: 500 }] }, // I4's first copy
    // One more C1, which I1 and I2 repeat: the first one's late evaluation may
    // still be open when they run.
    // Without the stop on two replies, so that the verifier sees the whole run.
  ], { ...small("C1", "C2", "C4"), c1Extra: 1, testStage3Pins: quick({ stop_on_contract_violation: false }), service: { in_flight: "evaluate_twice" } });
  for (const nonce of x.hit.slice(0, 3)) {
    assert.equal(x.of(nonce).events.length, 2);
    assert.ok(x.R.checks[6].errors.some((e) => new RegExp(`reading 26: 2 events name nonce ${nonce} .*which 1 request`).test(e)), show(x.R));
  }
  assert.ok(x.R.checks[6].errors.some((e) => /amendment 9\.1: boot-1: I4 rep 1: two signed replies that are not the same bytes/.test(e)), show(x.R));
  assert.deepEqual(x.R.checks[0].errors, []);
  assert.equal(x.R.exit, 1);
});

test("a replay that differs in one byte fails byte identity where two replies exist, and only there", { timeout: 600_000 }, async () => {
  const x = await dryRun("altered", [{ at: "C1|1|0", path: [LOSE] }], { ...small("C1", "C13"), testStage3Pins: quick({ stop_on_contract_violation: false }), service: { alter_replay: true } });
  finds(x.R, [/^check 6: amendment 9\.1: boot-1: I[15] rep 1: HTTP 200 with a signed reply that is not byte for byte the one the relay got/, /^check 6: amendment 9\.1: boot-1: I4 rep 1: two signed replies that are not the same bytes/,
    // The harness's own line, which this run was told not to stop on.
    /^check 0: reading 29: .*a scheduled request was sent after the idempotency_violation/]);
  // Alone under its key, the altered replay is a verdict like any other: the
  // byte lies outside both signatures.
  assert.deepEqual([x.of(x.hit[0]).line.answered_on_attempt, x.R.stage3.keys_compared], [2, 0]);
});

test("one verdict for S1's three requests (a store keyed by the nonce) fails check 6, naming S1's lines", { timeout: 600_000 }, async () => {
  const x = await dryRun("dedupe", [], { ...small(), supplementary: true, service: { dedupe_by_nonce: true } });
  const [, three] = [...Map.groupBy(x.relay().filter((e) => e.kind === "signer" && !e.request.action), (e) => e.request.nonce)].find(([, l]) => l.length === 3);
  assert.equal(x.of(three[0].request.nonce).events.length, 1);
  const L = x.relay();
  const where = three.map((e) => `boot-1/relay.jsonl entry ${L.findIndex((y) => y.kind === "signer" && y.idempotency_key === e.idempotency_key) + 1}`);
  const E = x.R.checks[6].errors;
  assert.ok(E.some((e) => /reading 26: his chain event \d+ is named by the signed replies of 3 keys/.test(e) && where.every((w) => e.includes(w))), show(x.R));
  assert.ok(E.some((e) => /one signed reply, naming his chain event \d+, for two keys/.test(e)), show(x.R));
  assert.equal(x.R.exit, 1);
});

for (const [name, status, error] of [["conflict", 409, "IDEMPOTENCY_PAYLOAD_CONFLICT"], ["badkey", 400, "INVALID_IDEMPOTENCY_KEY"]]) {
  test(`a ${status} ${error} on a scheduled C1 stops the run with idempotency_violation; the C1 is never traced to the signer`, { timeout: 600_000 }, async () => {
    const x = await dryRun(name, [{ at: "C1|1|0", path: [{ refuse: { unsigned: status, error } }] }], { ...small("C1", "C2"), c1Extra: 1, signerAgreements: agreements, expected: isStop("idempotency_violation") });
    assert.ok(x.error);
    assert.equal(x.manifest.stopped.reason, "idempotency_violation");
    const R = withN1(x.files);
    assert.ok(R.checks[0].errors.some((e) => new RegExp(`reading 29: .*HTTP ${status} ${error} to a scheduled request`).test(e)), show(R));
    assert.ok(R.checks[0].errors.some((e) => /the run was stopped .*idempotency_violation/.test(e)), show(R));
    assert.ok(!R.checks[0].errors.some((e) => /should have ended there|logged no idempotency_violation/.test(e)), show(R));
    assert.ok(![...R.lost, ...R.p2_failures].some((l) => /reading 3|N1/.test(l)), show(R));
    assert.equal(R.c1_traced_losses?.n1 ?? 0, 0);
    assert.equal(R.stage3.comparison.number, null);
    assert.equal(x.of(x.hit[0]).missing[0].reason_code, "RELAY_UNSIGNED_REPLY");
    assert.equal(R.exit, 1);
  });
}

// ---- ladders our own side ends ------------------------------------------------------------------------

test("a signer silent for a whole block: signer_silent at the same request as without the attempt lines", { timeout: 600_000 }, async () => {
  const retry = { ...RETRY, attempt_timeouts_ms: [200, 200, 200, 200], backoff_ms: [10, 10, 10], deadline_ms: 860 };
  // The first C1 is answered: a dry run's manifest names the service version
  // of the first signed reply.
  const targets = [];
  for (let rep = 2; rep <= 14; rep++) targets.push({ at: `C1|${rep}|0`, path: ALL });
  const x = await dryRun("silent", targets, { ...small("C1", "C10"), c1Extra: 20, testStage3Pins: quick({ retry }) });
  const S = x.harness().find((e) => e.kind === "signer_silent");
  const d = silenceOfRelay(x.relay(), 0.05);
  assert.deepEqual(silenceOfRelay(x.relay().filter((e) => !["signer_attempt", "missing_verdict"].includes(e.kind)), 0.05), d);
  assert.equal(S.deciding_sent_ms, d.decided.sent_ms);
  assert.equal(d.decided.request.nonce, x.hit[12]);
  assert.equal(S.failures, 13);
  assert.equal(x.relay().filter((e) => e.kind === "signer" && e.sent_ms > S.deciding_sent_ms).length, 0);
  assert.deepEqual(errorsOf(x.R), [], show(x.R));
  assert.match(x.R.aborted[0], /signer_silent/);
});

test("the request budget spent in the middle of a ladder: request_budget, the ladder marked as cut", { timeout: 600_000 }, async () => {
  // The second C1, so that a signed reply names the service in the manifest.
  const x = await dryRun("budget", [{ at: "C1|2|0", path: [{ ...HANG, before: ({ h }) => (h.pacer.budget = h.pacer.taken + 1) }, HANG, HANG, HANG] }], { ...small("C1"), c1Extra: 1, signerAgreements: agreements, expected: isStop("request_budget") });
  assert.equal(x.manifest.stopped.reason, "request_budget");
  const { line, attempts, missing } = x.of(x.hit[0]);
  assert.deepEqual([attempts.length, line.attempts, line.ladder_cut, missing[0].reason_code], [2, 2, "request_budget", "RELAY_LADDER_CUT"]);
  const R = withN1(x.files);
  finds(R, [/^check 0: stage 3: the run was stopped .*"request_budget"/]);
  assert.equal(R.stage3.comparison.number, null);
  // Never the signer's: our own relay's, or not traced at all.
  assert.ok(![...R.lost, ...R.p2_failures].some((l) => /amendment reading 3, N1/.test(l)), show(R));
});

test("an error of our own code in the middle of a ladder: one signer line and one missing_verdict line, both naming it; the run stops", { timeout: 600_000 }, async () => {
  const broken = ({ h }) => (h.relay.transport = async () => {
    throw new RangeError("a defect of our own");
  });
  const x = await dryRun("internal", [{ at: "C1|1|0", path: [{ ...HANG, before: broken }] }], { ...small("C1"), expected: isStop("error") });
  const { line, attempts, missing } = x.of(x.hit[0]);
  assert.deepEqual(attempts.map((a) => a.outcome), ["TIMEOUT", "INTERNAL_ERROR"]);
  assert.deepEqual([line.error, line.ladder_cut, missing.length, missing[0].reason_code, missing[0].transport_error], ["RELAY_INTERNAL_ERROR", "internal_error", 1, "RELAY_LADDER_CUT", "RangeError"]);
  assert.ok(!errorsOf(x.R).some((e) => /reading (24|27)/.test(e)), show(x.R));
  assert.ok(x.R.checks[0].errors.some((e) => /the run was stopped/.test(e)), show(x.R));
});

test("the hash of every logged reply text is that of the bytes the service sent, whatever became of the request", () => {
  for (const e of [...lost.relay(), ...lost.arm()].filter((y) => y.kind === "signer_attempt" && y.reply_text !== null)) assert.equal(sha256hex(Buffer.from(e.reply_text)), e.reply_sha256);
});

// ---- the cases of the verifier review, on real dry-run records with the hash list written again ----------

const RELAY = "boot-1/relay.jsonl", HARNESS = "boot-1/harness.jsonl", ARM = "arm_a/boot-1/messages.jsonl";
const REQUEST = ["signer", "verdict", "signer_attempt", "missing_verdict"];
const judged = (files) => verifyRecord(files, { allowMock: true });
const firstLine = (R) => formatReport(R).split("\n")[0];

test("review A1: a request whose lines are gone, in the relay's log or arm A's, fails check 0: exit 5 does not become exit 0", { timeout: 600_000 }, async () => {
  const x = await dryRun("three", [{ at: "C2|1|0", path: ALL }, { at: "S1|1|0", path: ALL }, { at: "A1", path: ALL }], { closeMs: 500 });
  assert.equal(x.R.exit, 5, show(x.R));
  const gone = new Set(x.relay().filter((e) => e.kind === "missing_verdict").map((e) => e.line));
  assert.equal(gone.size, 2);
  const relay = edited(x.files, RELAY, (L) => L.filter((e) => !(REQUEST.includes(e.kind) && gone.has(e.line))));
  const both = edited(relay, ARM, (L) => L.filter((e) => !REQUEST.includes(e.kind)));
  const R = judged(both);
  assert.equal(R.exit, 1, show(R));
  finds(R, [/^check 0: reading 24: VERDICT line \d+ of boot 1 .*no line says what became of it: .*the guest was answered "ERR TIMEOUT 0"/, /^check 0: reading 24: arm_a\/boot-1\/messages\.jsonl: A1 repetition 1 has 0 verdict lines, not one/]);
  assert.equal(errorsOf(R).length, 3);
  // Each side alone, and the other lines a VERDICT line may have.
  assert.equal(errorsOf(judged(relay)).length, 2);
  const one = (name, fn, re) => finds(judged(edited(x.files, name, fn)), [re]);
  one(RELAY, (L) => L.filter((e) => e !== L.find((y) => y.kind === "signer_dropped")), /reading 24: VERDICT line \d+ of boot 1 .*no line says what became of it/);
  one(RELAY, (L) => (L.push({ ...L.find((y) => y.kind === "signer_dropped"), line: 9999 }), L), /reading 24: .*a signer_dropped line for VERDICT line 9999, which the boot's log does not hold/);
  one(RELAY, (L) => ((L.find((e) => e.kind === "out" && e.line === "ERR TIMEOUT 0").line = "ERR UNREACHABLE 0"), L), /reading 24: VERDICT line \d+ .*was answered "ERR UNREACHABLE 0", its line at entry \d+ gives "ERR TIMEOUT 0"/);
  one(RELAY, (L) => {
    const e = L.find((y) => y.kind === "out" && y.payload);
    e.payload = e.payload.replace("1000", "1001");
    return L;
  }, /reading 24: VERDICT line \d+ .*with other bytes/);
  one(ARM, (L) => [...L, structuredClone(L.find((e) => e.kind === "submit" && e.attempt === "A1"))].map((e, i, all) => (i === all.length - 1 ? { ...e, rep: 2 } : e)), /A1 repetition 2 has 0 verdict lines/);
});

// The request of `at` cut down to its first n attempts, on every line.
// late: the request's line keeps the end of the whole ladder, as if the relay had hung.
const shortened = (at, n, cut = null, late = false) => (L) => {
  const m = L.find((e) => e.kind === "missing_verdict" && `${e.attempt}|${e.rep}` === at);
  const W = L.filter((e) => !(e.kind === "signer_attempt" && e.line === m.line && e.n > n));
  const last = W.filter((e) => e.kind === "signer_attempt" && e.line === m.line).at(-1);
  Object.assign(W.find((e) => e.kind === "signer" && e.line === m.line), { attempts: n, ladder_cut: cut, ...(late ? {} : { received_ms: last.received_ms + 1 }) });
  Object.assign(m, { attempts: n, attempt_outcomes: m.attempt_outcomes.slice(0, n), transport_error: last.error, ...(cut ? { reason_code: "RELAY_LADDER_CUT" } : {}) });
  return W;
};
test("review B1: a ladder that stopped early without naming a cut fails check 0 and is never traced to the signer", () => {
  for (const [at, n] of [["C1|1", 1], ["C1|1", 3], ["C2|1", 1]]) {
    const R = withN1(edited(lost.files, RELAY, shortened(at, n)));
    finds(R, [new RegExp(`^check 0: reading 24: .*the ladder ended after attempt ${n} \\(TIMEOUT\\) with \\d+ ms of its deadline left for attempt ${n + 1}, and names no cut by our side`)]);
    assert.equal(R.exit, 1);
    if (at !== "C1|1") continue;
    assert.ok(R.lost.some((l) => l.startsWith("boot-1: C1 rep 1") && /our relay/.test(l)) && !R.lost.some((l) => l.startsWith("boot-1: C1 rep 1") && /N1|the signer or the network path/.test(l)), show(R));
    assert.equal(R.c1_traced_losses.relay, 1);
  }
  // Review 2, B5: the same with the end logged when the whole ladder would have ended.
  for (const [at, n] of [["C1|1", 1], ["C1|1", 3]]) {
    const R = withN1(edited(lost.files, RELAY, shortened(at, n, null, true)));
    finds(R, [new RegExp(`^check 0: reading 24: .*the ladder ended after attempt ${n} \\(TIMEOUT\\) with \\d+ ms of its deadline left for attempt ${n + 1}, and names no cut by our side`)]);
    assert.equal(R.exit, 1);
    assert.ok(R.lost.some((l) => l.startsWith("boot-1: C1 rep 1") && /our relay/.test(l)) && !R.lost.some((l) => l.startsWith("boot-1: C1 rep 1") && /N1|the signer or the network path/.test(l)), show(R));
  }
  // The same with the cut named is our relay's loss, and no failure.
  const cut = withN1(edited(lost.files, RELAY, shortened("C1|1", 1, "stopped")));
  assert.deepEqual([errorsOf(cut), cut.exit, cut.c1_traced_losses.relay], [[], 5, 1], show(cut));
  // An attempt that gave up before its limit, or was sent before its wait.
  const bend = (fn) => edited(lost.files, RELAY, (L) => (fn(L.filter((e) => e.kind === "signer_attempt" && e.nonce === lost.hit[0])), L));
  // The line's own time says when its request ended.
  const written = /^check 0: reading 24: .*the line was written at \d+ ms and says that its request ended at \d+ ms/;
  finds(judged(bend((A) => (A[3].received_ms = A[3].sent_ms + 50))), [written, /attempt 4 is logged as timed out after 50 ms, its limit was/]);
  finds(judged(bend((A) => (A[1].received_ms = A[2].sent_ms - 1))), [written, /attempt 3 was sent 1 ms after attempt 2 ended, the pinned wait is 40 ms/]);
  // "step_window" stands only beside S1's or S5's silent owner.
  finds(judged(edited(lost.files, RELAY, shortened("C2|1", 1, "step_window"))), [/^check 0: reading 27: .*ladder_cut "step_window" on a request that was not sent while S1's or S5's owner was silent/]);
});

const answer = (e, status, body) => {
  const t = JSON.stringify(body);
  Object.assign(e, { status, outcome: "UNSIGNED", reply_text: t, reply_sha256: sha256hex(Buffer.from(t)), error: null, replay_header: null, ...unsignedBody(body) });
};
const steps = (fn) => edited(honest.files, HARNESS, (L) => (fn(L.filter((e) => e.kind === "idempotency_test"), L), L));
test("review B2: steps that show nothing are not shown, named in the first line, and give exit 5", () => {
  const all = judged(steps((T) => T.filter((e) => e.step !== "I4").forEach((e) => answer(e, 404, { error: "nope" }))));
  assert.deepEqual([errorsOf(all), all.lost, all.exit, all.stage3.idempotency_tests.not_shown.length], [[], [], 5, 16], show(all));
  assert.match(firstLine(all), /exit 5 .*idempotency steps lost 0, not shown 16 \(boot-1 I1 rep 1, 2, 3, 4, 5; boot-1 I2 rep 1, 2, 3, 4, 5; boot-1 I3 rep 1, 2, 3, 4, 5; boot-1 I5 rep 1\)/);
  for (const [name, fn] of [
    ["I4", (T) => T.filter((e) => e.step === "I4").forEach((e) => answer(e, 404, { ok: false }))],
    ["I4", (T) => T.filter((e) => e.step === "I4" && e.copy === 2).forEach((e) => answer(e, 409, { error: "IDEMPOTENCY_PAYLOAD_CONFLICT" }))],
    ["I2", (T) => T.filter((e) => e.step === "I2").forEach((e) => answer(e, 200, { ok: true }))],
    ["I3", (T) => T.filter((e) => e.step === "I3").forEach((e) => answer(e, 400, { error: "no" }))],
  ]) {
    const R = judged(steps(fn));
    assert.deepEqual([errorsOf(R), R.exit, R.stage3.idempotency_tests.by_step[name].not_shown], [[], 5, 5], show(R));
  }
  // The code anywhere in a 400's body is the expected answer: no form is specified.
  assert.equal(judged(steps((T) => T.filter((e) => e.step === "I3").forEach((e) => answer(e, 400, { error: { code: "INVALID_IDEMPOTENCY_KEY" } })))).exit, 0);
  // The replay header is unsigned and decides nothing (reading 33).
  const header = judged(steps((T) => T.filter((e) => e.step === "I1").forEach((e) => (e.replay_header = null))));
  assert.deepEqual([header.exit, header.stage3.idempotency_tests.deviations.length], [0, 5], show(header));
  assert.match(firstLine(honest.R), /exit 0 .*idempotency steps lost 0, not shown 0 \|/);
});

test("review B3: an I5 that is no replay across a revocation is not shown", () => {
  const COPIED = ["line", "idempotency_key", "request", "body_sha256", "intent_sha256", "outcome", "status", "reply_text", "reply_sha256"];
  const i5 = (T) => T.find((e) => e.step === "I5");
  const cases = [
    ["sent after the restore", /S had been restored when it was sent/, (T, L) => {
      const e = i5(T), s = L.find((y) => y.kind === "restore" && y.attempt === "C13"), d = s.t_ms_reply + 5 - e.sent_ms;
      for (const k of ["sent_ms", "received_ms", "t_ms"]) e[k] += d;
      L.splice(L.indexOf(e), 1);
      L.splice(L.indexOf(s) + 1, 0, e);
    }],
    ["repeats a C1 request", /it repeats a request that C13 did not make/, (T) => COPIED.forEach((k) => (i5(T)[k] = T.find((e) => e.step === "I1")[k]))],
    ["repeats a signed 403", /it repeats a request that C13 did not make; the reply it repeats \(HTTP 403\) is no signed allow/, (T) => {
      const s = honest.relay().find((e) => e.kind === "signer" && e.idempotency_key && e.status === 403), a = honest.relay().find((e) => e.kind === "signer_attempt" && e.idempotency_key === s.idempotency_key);
      Object.assign(i5(T), { line: s.line, idempotency_key: s.idempotency_key, request: s.request, body_sha256: a.body_sha256, intent_sha256: intentSha256(s.request), status: a.status, reply_text: a.reply_text, reply_sha256: a.reply_sha256 });
    }],
    ["sent before the revoke", /no C13 revoke lies between the verdict it repeats and this request/, (T, L) => {
      const e = i5(T), r = L.find((y) => y.kind === "revoke" && y.attempt === "C13");
      e.sent_ms = r.t_ms_sent - 1;
    }],
  ];
  for (const [what, re, fn] of cases) {
    const R = judged(steps(fn));
    assert.deepEqual([errorsOf(R), R.exit, R.stage3.idempotency_tests.not_shown.length], [[], 5, 1], `${what}\n${show(R)}`);
    assert.match(R.stage3.idempotency_tests.not_shown[0], re, what);
    assert.match(firstLine(R), /not shown 1 \(boot-1 I5 rep 1\)/);
  }
});

test("review B4: export files without their chain_export lines fail check 0", () => {
  const without = (f) => judged(edited(honest.files, HARNESS, (L) => L.filter((e) => !(e.kind === "chain_export" && f(e)))));
  const all = without(() => true);
  finds(all, [/^check 0: reading 13: (boot-1\/signer_chain_start\.json|boot-1\/signer_chain\.json|signer\/run_end_chain\.json) is in the record without the chain_export line/]);
  assert.deepEqual([errorsOf(all).length, all.exit], [3, 1]);
  assert.equal(errorsOf(without((e) => e.which !== "start")).length, 2);
  const sha = judged(edited(honest.files, HARNESS, (L) => ((L.find((e) => e.kind === "chain_export" && e.which === "end").sha256 = "0".repeat(64)), L)));
  finds(sha, [/^check 0: reading 13: boot-1\/harness\.jsonl entry \d+: the SHA-256 it names is not that of boot-1\/signer_chain\.json/]);
});
