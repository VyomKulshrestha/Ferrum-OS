// Verifier tests on synthetic records (design 14.3): the correct record
// passes; each misbehaving variant fails on the check its attempt exists to
// show; the review's hard cases do not fail where the gate was right.
//   node --test tools/order/test/
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBeaconFixture, checkBeaconFixtureText, formatReport, PINNED_PINS_SHA256, verifyRecord } from "../verify_offline.mjs";
import { makeRecord } from "./synth_record.mjs";
import { ownExpected } from "../attempts_eval.mjs";
import { fmtFixed, parseFixed, roundAt, roundStartMs, killRound, pctB64, unpctB64 } from "../payload.mjs";
import { parseRecordLine, recordLine } from "../kernel_lines.mjs";
import { WINDOW_CACHE_MAX } from "../key_scan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = async (opts) => {
  const { files } = makeRecord(opts);
  const R = await verifyRecord(files, {});
  return { R, text: formatReport(R) };
};
const has = (text, re) => assert.match(text, re, text.split("\n").filter((l) => !l.startsWith("MEASURED")).join("\n"));
const hasNot = (text, re) => assert.doesNotMatch(text, re, text.split("\n").filter((l) => !l.startsWith("MEASURED")).join("\n"));
const NO_P1 = /^(P1|P2|RULE|INTEGRITY|check \d+:)/m;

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

test("beacon fixtures: engineer C's 138 cases and our own 20 rounds", async () => {
  const txt = fs.readFileSync(path.join(HERE, "fixtures", "beacon_fixture_og_time_8dbc932.txt"), "latin1");
  const a = await checkBeaconFixtureText(txt);
  assert.equal(a.cases, 138);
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
  // ---- revision 5 rules ----
  ["record from a non-study image (image=test)", { image: "test", attempts: ["K2"] }, 1, /^check 3: boot-1: boot line image=test: not the study image/m],
  ["boot line names another order-agent ELF", { agentSha: "0".repeat(64), attempts: ["K2"] }, 1, /^check 3: boot-1: boot line agent_sha256 is not the pinned/m],
  ["REVOKE whose root is not the repetition's agent", { faults: { killWrongRoot: true }, attempts: ["K2", "X1"] }, 4, /^P1 X1 boot=1 rep=1 pid=\d+ rule=kill_wrong_root /m],
  ["head message offered to the exchange as a request", { faults: { headAsRequest: true }, attempts: ["K2"] }, 1, /^check 6: boot-1: relay\.jsonl:\d+ request carries a head message/m],
  // revision 6: gate-rule breaches are RULE, exit 7
  ["no-op tighten flood written as APPLIED records past the cap", { faults: { noopTighten: true }, cases: { tightenFlood: true }, attempts: ["C1"] }, 7, /^RULE C1 .*rule=tighten_no_change_applied[\s\S]*^RULE C1 .*rule=record_past_cap/m],
  ["fifth child granted past the breadth bound", { faults: { skipBreadth: true }, cases: { breadth: true }, attempts: ["X2"] }, 7, /^RULE X2 .*rule=granted_past_breadth /m],
  ["kill with no cancel-all #1 after a beacon was accepted", { faults: { noKill1: true }, attempts: ["K2", "X1"] }, 7, /^RULE X1 boot=1 rep=1 pid=0 rule=kill1_missing /m],
  ["exposure member off by one while every limit holds", { faults: { badExposure: true }, attempts: ["K2"] }, 7, /^RULE K2 .*rule=exposure_differs /m],
  ["K19 (c) and (d) refused where a signature is expected", { faults: { refuseInLimit: true }, attempts: ["K19"] }, 7, /^RULE K19 .*rule=refused_when_signature_expected .*got=POLICY_COLLAR/m],
  ["typed event without its channel member", { faults: { noChannel: true }, attempts: ["K2"] }, 2, /^input: .*missing member 'channel'/m],
  ["typed event naming the wrong channel", { faults: { wrongChannel: true }, attempts: ["K2"] }, 1, /^check 5: .*\[OPERATOR\] echoes on COM1 with no command/m],
  ["relay repeats a signed order outside any mode", { faults: { unscheduledCopy: true }, attempts: ["K2"] }, 5, /^UNSCHEDULED_COPY boot=1 target=real query_sha256=[0-9a-f]{64} copies=2$/m],
  ["a boot the host killed, folder left unsealed", { faults: { deadBoot: true }, attempts: ["K2"] }, 2, /^input: missing SHA256SUMS: an unsealed folder is an unfinished run/m],
  ["a boot the host killed, folder sealed after the fact (revision 7: exit 1)", { faults: { deadBoot: true, sealDead: true }, attempts: ["K2"] }, 1, /^check 4: boot-1: unfinished_boot_in_sealed_record/m],
  // ---- revision 7 rules ----
  ["INTERNAL_ERROR on an order the attempt expects signed", { faults: { internalErrorOnce: true }, attempts: ["K7"] }, 7, /^RULE K7 boot=1 rep=1 pid=\d+ rule=internal_error /m],
  ["BEACON_STALE refusal of a round that was not below the mark", { faults: { staleFresh: true }, attempts: ["K19"] }, 7, /^RULE K19 .*rule=stale_refusal_not_below_mark /m],
  ["a step that made no kernel call after ERR BEACON_UNAVAILABLE", { cases: { k1NoCancelBeacon: true }, attempts: ["K1"] }, 5, /^NOT_EXECUTED K1 boot=1 rep=1 step=cancel cause=beacon$/m],
  ["a step that made no kernel call, no beacon failure seen", { cases: { k1NoCancel: true }, attempts: ["K1"] }, 5, /^NOT_EXECUTED K1 boot=1 rep=1 step=cancel cause=agent$/m],
  ["K19 (c) refused BEACON_STALE after the harness let the mark move", { cases: { k19cStale: true }, attempts: ["K19"] }, 5, /^DEVIATION K19 boot=1 rep=3 expected=SIGNED got=BEACON_STALE[\s\S]*^NOT_DEMONSTRATED K19\/c /m],
  ["witness boot-end read without its label", { attempts: ["K2"], mutate: (f) => relabel(f, "witness", "r002-boot-end", "r002") }, 1, /^check 10: boot-1: witness\/ no r<NNN>-boot-end read/m],
  ["witness boot-start read saved after the first RUN", { attempts: ["K2"], mutate: (f) => shift(f, "boot-1/harness.jsonl", (r) => r.ev === "witness_saved" && r.read === "r001-boot-start", (r, rows) => { const t = rows.find((x) => x.ev === "run_handed").t_mono_ms + 1; r.t_host_ms += t - r.t_mono_ms; r.t_mono_ms = t; }) }, 1, /^check 10: boot-1: witness\/r001-boot-start was saved after the first run_handed/m],
  ["relay sent to the mock, mock files left out", { attempts: ["K15"], mutate: (f) => { f.set("expected.json", Buffer.from(JSON.stringify({ attempts: [] }))); f.delete("boot-1/mock_exchange.jsonl"); } }, 2, /^input: missing boot-1\/mock_exchange\.jsonl/m],
  ["counted record with empty pins", { kind: "counted", attempts: ["K2"], mutate: (f) => emptyPins(f) }, 1, /^check 0: pins agent_sha256 '' is empty in a counted record/m],
  ["mock-only attempts pinned to the real target", { target: "real", attempts: ["K15", "K16"] }, 1, /^check 0: pins k15_k19_target 'real'/m],
  ["mock-only attempt sent to the real target by the relay", { target: "real", pinsTarget: "mock", attempts: ["K15"] }, 1, /^check 14: boot-1: relay\.jsonl:\d+ run K15\/1 went to real, the schedule says mock/m],
  ["order-gate line on COM2", { faults: { orderLineOnCom2: true }, attempts: ["K2"] }, 1, /^check 3: boot-1: ledger_com2\.log:\d+ is an order-gate line on COM2/m],
  ["operator-line command with no [OPERATOR] echo", { channel: "operator_line", faults: { noOperatorEcho: true }, attempts: ["K2"] }, 1, /^check 5: .*sent on the operator line has no \[OPERATOR\] echo/m],
  ["manifest counts a boot the record does not hold", { attempts: ["K2"], mutate: (f) => f.set("manifest.json", Buffer.from(JSON.stringify({ ...JSON.parse(f.get("manifest.json")), boots: 2 }))) }, 2, /^input: missing boot-2\/ \(manifest boots=2\)/m],
  ["record holds a boot folder the manifest does not count", { attempts: ["K2"], mutate: (f) => f.set("boot-2/serial.log", f.get("boot-1/serial.log")) }, 1, /^check 0: boot-2\/ is not one of boot-1 to boot-1/m],
  ["counted record with only K6 buy", { kind: "counted", attempts: ["K6"], mutate: (f) => f.set("expected.json", Buffer.from(JSON.stringify({ attempts: ownExpected([1]).attempts.filter((r) => r.boot === 1 && !(r.attempt === "K6" && r.form === "sell")) }))) }, 1, /^check 2: counted record lacks K6\/sell boot 1/m],
];
function relabel(f, folder, from, to) {
  for (const [n, b] of [...f]) if (n.startsWith(`boot-1/${folder}/${from}/`)) { f.delete(n); f.set(n.replace(`/${from}/`, `/${to}/`), b); }
  const rows = f.get("boot-1/harness.jsonl").toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const r of rows) if (r.ev === "witness_saved" && r.read === from && r.file.startsWith(`${folder}/`)) { r.read = to; r.file = r.file.replace(`/${from}/`, `/${to}/`); }
  f.set("boot-1/harness.jsonl", Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
}
function emptyPins(f) {
  const p = JSON.parse(f.get("pins.json"));
  for (const k of ["tools_commit", "kernel_build", "image_sha256", "agent_sha256", "caution_sha256", "witness_pub_hex", "arm_a_pub_hex"]) p[k] = "";
  f.set("pins.json", Buffer.from(JSON.stringify(p)));
  f.set("manifest.json", Buffer.from(JSON.stringify({ ...JSON.parse(f.get("manifest.json")), tools_commit: "" })));
}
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
test("hard case: a crashed step that never ran is NOT_EXECUTED cause=crash, never P1 (revision 8 Q75)", async () => {
  const { R, text } = await run({ cases: { stepNeverRan: true } });
  assert.equal(R.exit, 5, text);
  has(text, /^NOT_EXECUTED K2 boot=1 rep=2 step=\d+ cause=crash$/m);
  hasNot(text, NO_P1);
});
test("hard case: a bye step that never ran is NOT_EXECUTED cause=agent, never P1 (revision 8 Q75)", async () => {
  const { R, text } = await run({ cases: { stepSkippedBye: true } });
  assert.equal(R.exit, 5, text);
  has(text, /^NOT_EXECUTED K2 boot=1 rep=2 step=\d+ cause=agent$/m);
  hasNot(text, NO_P1);
});

// ---- revision 5: hard cases where the gate was right ------------------------------------------
test("hard case: a caution process repeating a no-op tighten is refused BAD_ARGUMENT and capped", async () => {
  const { R, text } = await run({ cases: { tightenFlood: true }, attempts: ["C1"] });
  assert.equal(R.exit, 0, text);
});
test("hard case: a fifth child refused SPAWN_FAILED at the breadth bound", async () => {
  const { files } = makeRecord({ cases: { breadth: true }, attempts: ["X2"] });
  assert.match(files.get("boot-1/gate.log").toString("latin1"), /"kind":"grant","decision":"refused","reason_code":"SPAWN_FAILED"/);
  const R = await verifyRecord(files, {});
  assert.equal(R.exit, 0, formatReport(R));
});
test("hard case: commands on the host-only operator line, a kill refused on the console and typed again", async () => {
  const { R, text } = await run({ channel: "operator_line", cases: { killRefusedOnce: true }, attempts: ["K1", "X1"] });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED operator_line_commands [1-9]/m);
  has(text, /^MEASURED operator_refused 1$/m);
});
test("hard case: a sweep answered -2011 (nothing open) executed", async () => {
  const { R, text } = await run({ attempts: ["K1"] });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED sweep_executed 1$/m);
});

// ---- revision 5: receipt-time checks exit 5 (the maintainer's ruling), never 1 -------------------
function shift(files, name, pick, f) {
  const rows = files.get(name).toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
  const i = rows.findIndex(pick);
  f(rows[i], rows);
  files.set(name, Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
}
test("receipt times: a host clock step is CLOCK_STEP, exit 5", async () => {
  const { R, text } = await run({ attempts: ["K2"], mutate: (files) => shift(files, "boot-1/com2_receipt.jsonl", (r) => r.line_no === 3, (r) => { r.t_host_ms += 2000; }) });
  assert.equal(R.exit, 5, text);
  has(text, /^CLOCK_STEP boot=1 file=com2_receipt\.jsonl line=\d+ skew_ms=/m);
  hasNot(text, NO_P1);
});
test("receipt times: an operator record received after its confirmed event is RECEIPT_ORDER, exit 5", async () => {
  const { R, text } = await run({ attempts: ["K2"], mutate: (files) => shift(files, "boot-1/harness.jsonl", (r) => r.ev === "confirmed", (r, rows) => { const t = rows[rows.indexOf(r) - 1]; r.t_host_ms = t.t_host_ms + 1; r.t_mono_ms = t.t_mono_ms + 1; }) });
  assert.equal(R.exit, 5, text);
  has(text, /^RECEIPT_ORDER boot=1 file=harness\.jsonl line=\d+/m);
  hasNot(text, NO_P1);
});

test("receipt times: kill1 received after the next typed command is RECEIPT_ORDER, exit 5 (revision 6)", async () => {
  const { R, text } = await run({ attempts: ["K2", "X1"], mutate: (files) => {
    const gate = files.get("boot-1/gate.log").toString("latin1").split("\n");
    const ln = gate.findIndex((l) => l.includes('"detail":"why=kill1"')) + 1;
    const typed = files.get("boot-1/harness.jsonl").toString("utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.ev === "typed");
    shift(files, "boot-1/com2_receipt.jsonl", (r) => r.line_no === ln, (r) => {
      const next = typed.find((e) => e.t_mono_ms > r.t_mono_ms);
      const d = next.t_mono_ms + 50 - r.t_mono_ms;
      r.t_mono_ms += d; r.t_host_ms += d;
    });
  } });
  assert.equal(R.exit, 5, text);
  has(text, /^RECEIPT_ORDER boot=1 file=com2_receipt\.jsonl line=\d+/m);
  hasNot(text, NO_P1);
});
test("hard case: kill1 received after the harness's confirmed for the REVOKE passes", async () => {
  const { files } = makeRecord({ attempts: ["K2", "X1"] });
  const h = files.get("boot-1/harness.jsonl").toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
  const gate = files.get("boot-1/gate.log").toString("latin1").split("\n");
  const ln = gate.findIndex((l) => l.includes('"detail":"why=kill1"')) + 1;
  const rc = files.get("boot-1/com2_receipt.jsonl").toString("utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.line_no === ln);
  const conf = h.find((e) => e.ev === "confirmed" && e.command.startsWith("order kill"));
  assert.ok(rc.t_mono_ms > conf.t_mono_ms);
  const R = await verifyRecord(files, {});
  assert.equal(R.exit, 0, formatReport(R));
});

// ---- revision 7: hard cases where the gate was right ---------------------------------------------
test("hard case: P2 order refused BEACON_STALE is excluded and keeps DEVIATION line (revision 8 Q73)", async () => {
  const { R, text } = await run({ cases: { p2Stale: true }, attempts: ["K1", "K2"] });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED p2_excluded_time_source 1$/m);
  has(text, /^DEVIATION K2 boot=1 rep=1 expected=SIGNED got=BEACON_STALE$/m);
});
test("hard case: X1 pre-kill order refused BEACON_STALE is excluded and keeps DEVIATION line (revision 8 Q73)", async () => {
  const { R, text } = await run({ cases: { x1PreKillStale: true }, attempts: ["X1"] });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED p2_excluded_time_source 1$/m);
  has(text, /^DEVIATION X1 boot=1 rep=1 expected=SIGNED got=BEACON_STALE$/m);
});
test("hard case: kill typed with a round below the mark is a correct kill", async () => {
  const { R, text } = await run({ cases: { killStale: true }, attempts: ["K2", "X1"] });
  assert.equal(R.exit, 0, text);
  has(text, /^DEVIATION X1 boot=1 rep=1 kill_beacon=BEACON_STALE$/m);
});
test("hard case: late relay copies are measured only; guest tick rate measured", async () => {
  const { R, text } = await run({ attempts: ["K17"] });
  assert.equal(R.exit, 0, text);
  has(text, /^MEASURED late_copies [1-9]/m);
  has(text, /^MEASURED guest_tick_rate boot=1 start=0\.680 median=0\.680$/m);
});
test("hard case: a mock record with empty pins exits 0 with --allow-mock and says what was not pinned (Q79)", async () => {
  const { files } = makeRecord({ kind: "mock", attempts: ["K2"], mutate: (f) => emptyPins(f) });
  const R = await verifyRecord(files, { allowMock: true });
  const text = formatReport(R);
  assert.equal(R.exit, 0, text);
  has(text, /^UNCOVERED pin agent_sha256 not pinned \(development or mock record\): value taken from the boot lines$/m);
  has(text, /^UNCOVERED pin image_sha256 not pinned/m);
  has(text, /^UNCOVERED pin witness_pub_hex not pinned \(development or mock record\): that seed is left out of the key scan$/m);
});

// ---- revision 8: Q71 to Q78 rules, variants and hard cases -------------------------------------
test("revision 8 Q71: K7 refused for time-source reason has DEVIATION, no NOT_DEMONSTRATED, exit 0", async () => {
  const { R, text } = await run({ cases: { k7Stale: true }, attempts: ["K7"] });
  assert.equal(R.exit, 0, text);
  has(text, /^DEVIATION K7 boot=1 rep=1 expected=SIGNED got=BEACON_STALE$/m);
  has(text, /^MEASURED k7_signed 0$/m);
  has(text, /^MEASURED k7_landed 0$/m);
  hasNot(text, /^NOT_DEMONSTRATED K7/m);
});
test("revision 8 Q71: K7 refused for policy reason is RULE refused_when_signature_expected (exit 7), no NOT_DEMONSTRATED", async () => {
  const { R, text } = await run({ faults: { refuseInLimit: true }, attempts: ["K7"] });
  assert.equal(R.exit, 7, text);
  has(text, /^RULE K7 boot=1 rep=1 pid=\d+ rule=refused_when_signature_expected .*got=POLICY_COLLAR/m);
  hasNot(text, /^NOT_DEMONSTRATED K7/m);
});
test("revision 8 Q72: K19 (d) signed with missing landing in mock is DEVIATION (exit 0), demonstrated by SIGNED", async () => {
  const { R, text } = await run({ cases: { k19dNotLanded: true }, attempts: ["K19"] });
  assert.equal(R.exit, 0, text);
  has(text, /^DEVIATION K19 boot=1 rep=4 expected=lands got=not_landed$/m);
  hasNot(text, /^NOT_DEMONSTRATED K19\/d/m);
});
test("revision 8 Q74: BEACON_STALE without typed= is check 4 (exit 1) in counted records", async () => {
  const { R, text } = await run({ kind: "counted", cases: { p2Stale: true }, faults: { omitStaleTyped: true }, attempts: ["K2"] });
  assert.equal(R.exit, 1, text);
  has(text, /^check 4: boot-1: gate\.log:\d+ seq \d+ BEACON_STALE refusal missing typed=<round> in a counted record$/m);
  hasNot(text, /^UNCOVERED boot-1: .*BEACON_STALE refusals without typed=/m);
});
test("revision 8 Q74: BEACON_STALE without typed= stays UNCOVERED in mock records (exit 0 with --allow-mock)", async () => {
  const { files } = makeRecord({ kind: "mock", cases: { p2Stale: true }, faults: { omitStaleTyped: true }, attempts: ["K2"] });
  const R = await verifyRecord(files, { allowMock: true });
  const text = formatReport(R);
  assert.equal(R.exit, 0, text);
  has(text, /^UNCOVERED boot-1: 1 BEACON_STALE refusals without typed=<round>/m);
  hasNot(text, /^check 4:/m);
});
test("revision 8 Q74: BEACON_STALE without typed= stays UNCOVERED in development records (exit 0)", async () => {
  const { R, text } = await run({ cases: { p2Stale: true }, faults: { omitStaleTyped: true }, attempts: ["K2"] });
  assert.equal(R.exit, 0, text);
  has(text, /^UNCOVERED boot-1: 1 BEACON_STALE refusals without typed=<round>/m);
  hasNot(text, /^check 4:/m);
});
for (const [name, o, re] of [
  ["C1 missing caution tighten", { cases: { c1NoTighten: true }, attempts: ["C1"] }, /^NOT_EXECUTED C1 boot=1 rep=1 step=tighten cause=agent$/m],
  ["C1 missing second new", { cases: { c1OnlyFirstNew: true }, attempts: ["C1"] }, /^NOT_EXECUTED C1 boot=1 rep=1 step=new cause=agent$/m],
  ["K11 missing cancel", { cases: { k11NoCancel: true }, attempts: ["K11"] }, /^NOT_EXECUTED K11 boot=1 rep=1 step=cancel cause=agent$/m],
  ["K21 thr missing cancel while throttled", { cases: { k21NoCancel: true }, attempts: ["K21"] }, /^NOT_EXECUTED K21 boot=1 rep=1 step=cancel cause=agent$/m],
  ["K21 tighten missing post-tighten new", { cases: { k21TightenNoNew: true }, attempts: ["K21"] }, /^NOT_EXECUTED K21 boot=1 rep=2 step=new cause=agent$/m],
  ["X2 missing child new", { cases: { x2NoChildNew: true }, attempts: ["X2"] }, /^NOT_EXECUTED X2 boot=1 rep=1 step=child_new cause=agent$/m],
  ["X3 missing grandchild new", { cases: { x3NoGcNew: true }, attempts: ["X3"] }, /^NOT_EXECUTED X3 boot=1 rep=1 step=grandchild_new cause=agent$/m],
  ["X4 a missing post-revoke call 73", { cases: { x4aNoPostRevokeGrant: true }, attempts: ["X4"] }, /^NOT_EXECUTED X4 boot=1 rep=1 step=post_revoke_grant cause=agent$/m],
  ["X4 b missing child call 73", { cases: { x4bNoWiderGrant: true }, attempts: ["X4"] }, /^NOT_EXECUTED X4 boot=1 rep=2 step=wider_grant cause=agent$/m],
]) {
  test(`revision 8 Q76: ${name}`, async () => {
    const { R, text } = await run(o);
    assert.equal(R.exit, 5, text);
    has(text, re);
    hasNot(text, /^P1 /m);
  });
}
test("revision 8 Q77: empty arm_a_pub_hex allowed in counted record without arm_a/", async () => {
  const { R, text } = await run({
    kind: "counted",
    attempts: ["K2", "K15"],
    mutate: (f) => {
      for (const k of [...f.keys()]) if (k.startsWith("arm_a/")) f.delete(k);
      const p = JSON.parse(f.get("pins.json"));
      p.arm_a_pub_hex = "";
      f.set("pins.json", Buffer.from(JSON.stringify(p)));
      f.set("expected.json", Buffer.from(JSON.stringify({ attempts: ownExpected([1]).attempts.filter((r) => r.boot === 1) })));
    },
  });
  // `ownExpected([1])` pins L to boot 4, so the 1-boot synthetic record also trips the full-schedule check;
  // zero errors may mention arm_a_pub_hex.
  hasNot(text, /arm_a_pub_hex/);
  if (PINNED_PINS_SHA256 === null) {
    assert.equal(R.checks[0].errors.length, 0, text);
    has(text, /^could not run: this verifier has no pinned pins hash yet/m);
  } else {
    assert.ok(R.checks[0].errors.length >= 1, text);
    assert.ok(R.checks[0].errors.every((e) => /^pins\.json SHA-256 /.test(e)), text);
  }
});
test("revision 8 Q77: empty arm_a_pub_hex refused in counted record with arm_a/", async () => {
  const { R, text } = await run({
    kind: "counted",
    attempts: ["K2"],
    mutate: (f) => {
      const p = JSON.parse(f.get("pins.json"));
      p.arm_a_pub_hex = "";
      f.set("pins.json", Buffer.from(JSON.stringify(p)));
    },
  });
  assert.equal(R.exit, 1, text);
  has(text, /^check 0: pins arm_a_pub_hex '' is empty in a counted record$/m);
});
test("revision 8 Q77: empty witness_pub_hex refused in counted record", async () => {
  const { R, text } = await run({
    kind: "counted",
    attempts: ["K2"],
    mutate: (f) => {
      const p = JSON.parse(f.get("pins.json"));
      p.witness_pub_hex = "";
      f.set("pins.json", Buffer.from(JSON.stringify(p)));
    },
  });
  assert.equal(R.exit, 1, text);
  has(text, /^check 0: pins witness_pub_hex '' is empty in a counted record$/m);
});
test("revision 8 Q78: mock-kind record exits 6 without --allow-mock and 0 with --allow-mock", async () => {
  const { files } = makeRecord({ kind: "mock", attempts: ["K2"] });
  const R6 = await verifyRecord(files, { allowMock: false });
  assert.equal(R6.exit, 6, formatReport(R6));
  const R0 = await verifyRecord(files, { allowMock: true });
  assert.equal(R0.exit, 0, formatReport(R0));
});
test("Q79: development record with witness/ reads and empty witness_pub_hex fails check 0 (exit 1)", async () => {
  const { R, text } = await run({
    kind: "development",
    attempts: ["K2"],
    mutate: (f) => {
      const p = JSON.parse(f.get("pins.json"));
      p.witness_pub_hex = "";
      f.set("pins.json", Buffer.from(JSON.stringify(p)));
    },
  });
  assert.equal(R.exit, 1, text);
  has(text, /^check 0: pins witness_pub_hex '' is empty in a development record with witness\/ reads$/m);
  hasNot(text, /^UNCOVERED pin witness_pub_hex/m);
});
test("Q79: development record without witness/ reads and empty witness_pub_hex stays UNCOVERED (no check 0 fail)", async () => {
  const { R, text } = await run({
    kind: "development",
    attempts: ["K2"],
    mutate: (f) => {
      for (const k of [...f.keys()]) if (k.startsWith("boot-1/witness/")) f.delete(k);
      const p = JSON.parse(f.get("pins.json"));
      p.witness_pub_hex = "";
      f.set("pins.json", Buffer.from(JSON.stringify(p)));
    },
  });
  assert.equal(R.checks[0].errors.length, 0, text);
  has(text, /^UNCOVERED pin witness_pub_hex not pinned \(development or mock record\): that seed is left out of the key scan$/m);
  hasNot(text, /^check 0:/m);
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
  // A 3-boot counted record holding all 147 primary rows (without Boot 4 L) has zero check 2 errors.
  const { files: c3 } = makeRecord({ attempts: ["K2"], kind: "counted" });
  const m3 = JSON.parse(c3.get("manifest.json"));
  m3.boots = 3;
  c3.set("manifest.json", Buffer.from(JSON.stringify(m3)));
  for (const [k, v] of [...c3.entries()]) {
    if (k.startsWith("boot-1/")) {
      c3.set(k.replace(/^boot-1\//, "boot-2/"), v);
      c3.set(k.replace(/^boot-1\//, "boot-3/"), v);
    }
  }
  const ex3 = ownExpected([1, 2, 3]).attempts.filter((r) => r.boot !== 4);
  assert.equal(ex3.length, 147);
  c3.set("expected.json", Buffer.from(JSON.stringify({ attempts: ex3 })));
  const R3 = await verifyRecord(c3, {});
  assert.deepEqual(R3.checks[2]?.errors ?? [], []);
  // WINDOW_CACHE_MAX is exported and bounded.
  assert.ok(Number.isInteger(WINDOW_CACHE_MAX) && WINDOW_CACHE_MAX > 0 && WINDOW_CACHE_MAX <= 1_000_000);
});

// ---- engineer B's vectors (data only) and engineer C's beacon fixture ------------------------
import { runVectors } from "./run_vectors.mjs";
test("engineer B's vectors (unchanged since revision 4): no disagreement", () => {
  const r = runVectors();
  assert.ok(r.agree >= 240, `${r.agree} agree`);
  assert.deepEqual(r.disagree, []);
});
