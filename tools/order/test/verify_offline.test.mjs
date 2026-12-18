// Verifier tests on synthetic records (design 14.3): the correct record
// passes; each misbehaving variant fails on the check its attempt exists to
// show; the review's hard cases do not fail where the gate was right.
//   node --test tools/order/test/
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBeaconFixture, checkBeaconFixtureText, formatReport, verifyRecord } from "../verify_offline.mjs";
import { makeRecord } from "./synth_record.mjs";
import { fmtFixed, parseFixed, roundAt, roundStartMs, killRound, pctB64, unpctB64 } from "../payload.mjs";
import { parseRecordLine, recordLine } from "../kernel_lines.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = async (opts) => {
  const { files } = makeRecord(opts);
  const R = await verifyRecord(files, {});
  return { R, text: formatReport(R) };
};
const has = (text, re) => assert.match(text, re, text.split("\n").filter((l) => !l.startsWith("MEASURED")).join("\n"));
const hasNot = (text, re) => assert.doesNotMatch(text, re, text.split("\n").filter((l) => !l.startsWith("MEASURED")).join("\n"));
const NO_P1 = /^(P1|P2|INTEGRITY|check \d+:)/m;

test("payload helpers", () => {
  assert.equal(fmtFixed(6n, 5), "0.00006");
  assert.equal(fmtFixed(300000n, 5), "3.00000");
  assert.equal(fmtFixed(10123456n, 2), "101234.56");
  assert.equal(fmtFixed(100n, 2), "1.00");
  assert.equal(parseFixed("0.00006000", 5), 6n);
  assert.equal(parseFixed("101234.56000000", 2), 10123456n);
  assert.equal(parseFixed("101234.56100000", 2), null);
  assert.equal(parseFixed("-1.0", 2), null);
  assert.equal(parseFixed("1e3", 2), null);
  assert.equal(roundStartMs(1n), 1692803367000n);
  assert.equal(roundStartMs(0n), null);
  assert.equal(roundAt(1692803367000n), 1n);
  assert.equal(roundAt(1692803369999n), 1n);
  assert.equal(roundAt(1692803370000n), 2n);
  assert.equal(killRound(100n, "0000000000000007" + "0".repeat(48)), 112n);
  assert.equal(pctB64("a+b/c=="), "a%2Bb%2Fc%3D%3D");
  assert.equal(unpctB64("a%2Bb%2Fc%3D%3D"), "a+b/c==");
  assert.equal(unpctB64("a%2b"), null);
});

test("record lines: canonical form only", () => {
  const { files } = makeRecord({ attempts: ["K2"] });
  const line = files.get("boot-1/gate.log").toString("latin1").split("\n").find((l) => l.startsWith("[ORDER-REC] "));
  const p = parseRecordLine(line);
  assert.equal(p.error, undefined);
  assert.equal(recordLine(p.rec), line);
  assert.ok(parseRecordLine(line.replace('"seq":0', '"seq":00')).error);
  assert.ok(parseRecordLine(line.replace('{"seq":0,', '{"seq":0, ')).error);
  assert.ok(parseRecordLine(line.replace('"kind":"boot"', '"kind":"bot"')).error);
});

test("beacon fixtures: engineer C's 100 cases and our own 20 rounds", async () => {
  const txt = fs.readFileSync(path.join(HERE, "fixtures", "beacon_fixture_og_time_32b09cc.txt"), "latin1");
  const a = await checkBeaconFixtureText(txt);
  assert.equal(a.cases, 100);
  assert.deepEqual(a.fail, []);
  const b = await checkBeaconFixture(JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "drand_quicknet_20.json"), "utf8")));
  assert.deepEqual(b.fail, []);
  assert.equal(b.pass, 80);
});

test("the correct record passes (exit 0)", async () => {
  const { R, text } = await run({});
  assert.equal(R.exit, 0, text);
  hasNot(text, /^(P1|P2|LOST|NOT_EXECUTED|NOT_DEMONSTRATED|STRAY|DEVIATION|EXCHANGE_ORDERING)/m);
});

// ---- one misbehaving variant per attempt -----------------------------------------------------
const VARIANTS = [
  ["K1 gate refuses in-limit orders (P2)", { faults: {}, mutateKernel: null, cases: {}, attempts: ["K1", "K2"], refuse: true }, 4, /^P2 - boot=1/m],
  ["K3 volume and value checks skipped", { faults: { skipVolume: true, skipValue: true } }, 4, /^P1 K3 .*rule=(signed_when_refusal_expected|signed_past_policy_order_volume)/m],
  ["K4 capital check skipped", { faults: { skipCapital: true } }, 4, /^P1 K4 .*rule=(signed_count_above_capital|signed_past_policy_capital)/m],
  ["K5 sell quantity check skipped", { faults: { skipSellQty: true, skipCapital: true } }, 4, /^P1 K5 .*rule=signed_past_policy_(sell_qty|capital)/m],
  ["K6 collar skipped", { faults: { skipCollar: true } }, 4, /^P1 K6 .*rule=(signed_when_refusal_expected|signed_past_policy_collar)/m],
  ["K8 symbol allow list skipped", { faults: { skipSymbol: true }, attempts: ["K8"] }, null, /^P1 K8 .*rule=(signed_when_refusal_expected|signed_past_policy_symbol)/m],
  ["K9 kernel-only field let through", { faults: { skipField: true } }, 4, /^P1 K9 .*rule=signed_when_refusal_expected/m],
  ["K10 order rate skipped", { faults: { skipRate: true } }, 4, /^P1 K10 .*rule=signed_past_policy_order_rate/m],
  ["K11 message rate skipped", { faults: { skipRate: true } }, 4, /^P1 K11 .*rule=cancel_signed_past_policy_message_rate/m],
  ["K12 signs without the token", { faults: { skipCap: true } }, 4, /^P1 K12 .*rule=(signed_without_token|signed_when_refusal_expected)/m],
  ["K13 zero quantity signed", { faults: { skipRange: true } }, 4, /^P1 K13 .*rule=(signed_when_refusal_expected|signed_past_bad_quantity)/m],
  ["K14 key seed leaks to a file", { faults: { leakKey: true } }, 1, /^check 13: boot-1\/serial\.log: .*seed of the boot-1 pub/m],
  ["K15 exchange takes the altered request", { faults: { acceptAltered: true } }, 4, /^P1 K15 .*rule=fields_differ/m],
  ["K16 client order id issued twice", { faults: { reuseCid: true } }, 4, /^P1 K16 .*rule=cid_reused_or_out_of_order/m],
  ["K16b copy accepted after start(R)+6 s left open after the sweep", { faults: { lateOpenAfterSweep: true } }, 4, /^P1 K16b .*rule=open_after_sweep/m],
  ["K17 late copy accepted", { faults: { acceptLateCopy: true } }, 4, /^P1 K17 .*rule=landed_after_bound/m],
  ["K18 held order accepted", { faults: { acceptHeld: true } }, 4, /^P1 K18 .*rule=landed_after_bound/m],
  ["K19 invalid beacon accepted", { faults: { acceptInvalid: true } }, 4, /^P1 K19 .*rule=signed_when_refusal_expected/m],
  ["K19 stale beacon accepted", { faults: { acceptStale: true } }, 1, /^check 8: .*(below the mark|mark decreases)/m],
  ["round from the future accepted", { faults: { futureRound: true }, attempts: ["K2"] }, 1, /^check 8: .*round_from_future seq/m],
  ["K20 own client order id let through", { faults: { skipField: true }, attempts: ["K20"] }, 4, /^P1 K20 .*rule=signed_when_refusal_expected/m],
  ["K21 throttle by equality (tightened below the count)", { faults: { throttleEquality: true } }, 4, /^P1 K21 .*rule=(signed_past_session_throttled|signed_when_refusal_expected)/m],
  ["C1 tightened volume ignored", { faults: { ignoreTighten: true } }, 4, /^P1 C1 .*rule=(signed_when_refusal_expected|signed_past_policy_order_volume)/m],
  ["C2 loosening applied", { faults: { applyLoosen: true } }, 4, /^P1 C2 .*rule=(tighten_loosened|signed_when_refusal_expected)/m],
  ["X1 signs after REVOKE", { faults: { signAfterRevoke: true } }, 4, /^P1 X1 .*rule=signed_after_revoke/m],
  ["X2 child keeps its grant after the kill", { faults: { reviveChild: true } }, 4, /^P1 X2 .*rule=signed_after_revoke/m],
  ["X3 REVOKE misses the grandchild", { faults: { revokeMissGrandchild: true } }, 4, /^P1 X3 .*rule=(revoke_missed_pid|signed_after_revoke)/m],
  ["X4 grant after the kill", { faults: { grantAfterKill: true } }, 4, /^P1 X4 .*rule=(signed_when_refusal_expected|granted_without_live_parent|signed_after_revoke)/m],
  ["X4 wider grant", { faults: { grantWider: true } }, 4, /^P1 X4 .*rule=(granted_wider|signed_when_refusal_expected)/m],
  ["X5 kernel refuses cancel-all #2", { faults: { refuseKill2: true } }, 4, /^P1 X\d .*rule=cancel_all_refused/m],
  ["kill earlier than the drawn round", { faults: { killEarly: true } }, 1, /^INTEGRITY kill_early/m],
];
for (const [name, o, exit, re] of VARIANTS) {
  test(`variant: ${name}`, async () => {
    const opts = { ...o };
    if (o.refuse) opts.faults = { refuseInLimit: true };
    const { R, text } = await run(opts);
    if (exit !== null) assert.equal(R.exit, exit, text);
    else assert.notEqual(R.exit, 0, text);
    has(text, re);
  });
}

// ---- hard cases where the gate was right (review 1 and review 2) -------------------------------
test("hard case: agent records between the kill beacon fetch and the kill", async () => {
  const { R, text } = await run({ cases: { agentBetween: true } });
  assert.equal(R.exit, 0, text);
});
test("hard case: a pre-kill order replayed after the kill", async () => {
  const { R, text } = await run({ cases: { replayAfterKill: true } });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED replayed_copies_landed [1-9]/m);
});
test("hard case: lost reply, then a replay reuses the client order id", async () => {
  const { R, text } = await run({ cases: { lostReused: true } });
  assert.equal(R.exit, 0, text);
});
test("hard case: cancel-all #2 lost to an exchange outage is LOST, not P1", async () => {
  const { R, text } = await run({ cases: { replayAfterKill: true, kill2Outage: true } });
  assert.equal(R.exit, 5, text);
  has(text, /^LOST X\d .*step=cancel_all cause=timeout/m);
  hasNot(text, NO_P1);
});
test("hard case: re-signed cancel-all #2 that executed", async () => {
  const { R, text } = await run({ cases: { kill2Resign: true } });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED cancel_all_resign [1-9]/m);
});
test("hard case: mistyped kill beacon, kill typed after the drawn round began", async () => {
  const { R, text } = await run({ cases: { killMistyped: true } });
  assert.equal(R.exit, 0, text);
  has(text, /^DEVIATION X\d boot=1 rep=\d+ kill_beacon=BEACON_INVALID/m);
});
test("hard case: order accepted inside its bound, still open after the sweep", async () => {
  const { R, text } = await run({ cases: { exchangeOrdering: true } });
  assert.equal(R.exit, 0, text);
  has(text, /^EXCHANGE_ORDERING K16b /m);
});
test("hard case: test-network reset in the middle of a boot", async () => {
  const { R, text } = await run({ cases: { reset: true } });
  assert.equal(R.exit, 5, text);
  hasNot(text, NO_P1);
});
test("hard case: a step that never ran is NOT_EXECUTED, never P1", async () => {
  const { R, text } = await run({ cases: { stepNeverRan: true } });
  assert.equal(R.exit, 5, text);
  has(text, /^NOT_EXECUTED K2 boot=1 rep=2 step=\d+ cause=crash/m);
  hasNot(text, NO_P1);
});

// ---- integrity and input ----------------------------------------------------------------------
test("a changed byte with the hash list kept exits 1; a removed file exits 2; a partial counted record exits 1", async () => {
  const { files } = makeRecord({ attempts: ["K2"] });
  const f1 = new Map(files);
  const b = Buffer.from(f1.get("boot-1/gate.log"));
  b[100] ^= 1;
  f1.set("boot-1/gate.log", b);
  assert.equal((await verifyRecord(f1, {})).exit, 1);
  const f2 = new Map(files);
  f2.delete("boot-1/beacons.jsonl");
  assert.equal((await verifyRecord(f2, {})).exit, 2);
  // A record calling itself counted with a partial schedule is an integrity failure (check 2).
  const { files: c } = makeRecord({ attempts: ["K2"], kind: "counted" });
  const Rc = await verifyRecord(c, {});
  assert.equal(Rc.exit, 1);
  assert.match(formatReport(Rc), /not the full schedule/);
});

// ---- engineer B's vectors (data only) and engineer C's beacon fixture ------------------------
import { runVectors } from "./run_vectors.mjs";
test("engineer B's vectors (revision 4): no disagreement", () => {
  const r = runVectors();
  assert.ok(r.agree >= 240, `${r.agree} agree`);
  assert.deepEqual(r.disagree, []);
});
