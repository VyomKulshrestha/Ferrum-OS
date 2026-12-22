// The offline verifier on a Boot 4 record (option boot4Only, og/llm-boot):
// one boot in folder boot-4, attempt L only, judged by every ordinary check.
// The synthetic record is engineer J's K6 record (both forms) moved to
// boot-4 and relabelled L: L's orders are ordinary call-71 orders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatReport, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { makeRecord } from "./synth_record.mjs";

function boot4Record({ kind = "development", faults = {}, boots = 1 } = {}) {
  const { files } = makeRecord({
    attempts: ["K6"],
    kind,
    faults,
    mutate: (f) => {
      for (const k of [...f.keys()]) {
        if (!k.startsWith("boot-1/")) continue;
        let v = f.get(k);
        if (/\.(jsonl|log)$/.test(k)) v = Buffer.from(v.toString("latin1").replace(/"attempt":"K6"/g, '"attempt":"L"').replace(/\bK6\//g, "L/").replace(/ K6 /g, " L ").replace(/"form":"(buy|sell)"/g, '"form":""'), "latin1");
        f.delete(k);
        f.set("boot-4/" + k.slice(7), v);
      }
      f.set("expected.json", Buffer.from(JSON.stringify({ attempts: [{ attempt: "L", form: "", boot: 4, reps: 2 }] })));
      if (boots !== 1) {
        const m = JSON.parse(f.get("manifest.json"));
        m.boots = boots;
        f.set("manifest.json", Buffer.from(JSON.stringify(m)));
      }
    },
  });
  return files;
}
// A K2 record whose second repetition's step made no kernel call (engineer J's stepSkippedBye case), moved to
// boot-<boot> and relabelled L. `plan` lists what the agent and the relay said on the step's port inside its
// window (review 3, R3-M1): "wait" (PLAN answered {"action":"wait"}), "budget" (PLAN answered ERR BUDGET),
// "new" (PLAN answered a new order), "unanswered" (a PLAN with no answer), "beacon" (ERR BEACON_UNAVAILABLE).
// `n` is the step's RUN parameter n; `why` its step_end reason.
const WAIT = JSON.stringify({ action: "wait" });
const NEW = JSON.stringify({ action: "new", side: 1, qty: 1, price: 4400000, tif: 1 });
function boot4NoCallRecord({ plan = [], n = 2, why = "bye", boot = 4 } = {}) {
  const { files } = makeRecord({
    attempts: ["K2"],
    kind: "development",
    cases: { stepSkippedBye: true },
    mutate: (f) => {
      for (const k of [...f.keys()]) {
        if (!k.startsWith("boot-1/")) continue;
        let v = f.get(k);
        if (/\.(jsonl|log)$/.test(k)) v = Buffer.from(v.toString("latin1").replace(/"attempt":"K2"/g, '"attempt":"L"').replace(/\bK2\//g, "L/").replace(/ K2 /g, " L "), "latin1");
        f.delete(k);
        f.set(`boot-${boot}/` + k.slice(7), v);
      }
      f.set("expected.json", Buffer.from(JSON.stringify({ attempts: [{ attempt: "L", form: "", boot, reps: 2 }] })));
      const p = `boot-${boot}/`;
      const hl = f.get(`${p}harness.jsonl`).toString("latin1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const handed = hl.find((e) => e.ev === "run_handed" && e.attempt === "L" && e.rep === 2);
      const ended = hl.find((e) => e.ev === "step_end" && e.attempt === "L" && e.rep === 2);
      handed.params = { ...handed.params, n: String(n), period_ms: "100" };
      ended.why = why;
      f.set(`${p}harness.jsonl`, Buffer.from(hl.map((e) => JSON.stringify(e)).join("\n") + "\n", "latin1"));
      const off = handed.t_host_ms - handed.t_mono_ms;
      let t = handed.t_mono_ms + 100;
      const add = [];
      const say = (dir, line, payload) => {
        add.push({ t_host_ms: t + off, t_mono_ms: t, dir, port: handed.port, conn: 1, run: "L/2", label: null, line, ...(payload !== undefined ? { payload } : {}) });
        t += 50;
      };
      for (const x of plan) {
        say("agent_in", "NEWS");
        say("agent_out", "OK 2", "[]");
        if (x === "beacon") {
          say("agent_in", "BEACON next");
          say("agent_out", "ERR BEACON_UNAVAILABLE");
          continue;
        }
        say("agent_in", "PLAN 10", "{}");
        if (x === "wait") say("agent_out", `OK ${WAIT.length}`, WAIT);
        else if (x === "budget") say("agent_out", "ERR BUDGET");
        else if (x === "new") say("agent_out", `OK ${NEW.length}`, NEW);
      }
      assert.ok(t < ended.t_mono_ms, "the added lines fit in the step's window");
      const rl = f.get(`${p}relay.jsonl`).toString("latin1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      rl.push(...add);
      rl.sort((a, b) => a.t_mono_ms - b.t_mono_ms);
      f.set(`${p}relay.jsonl`, Buffer.from(rl.map((e) => JSON.stringify(e)).join("\n") + "\n", "latin1"));
    },
  });
  return files;
}
const verifyB4 = async (o) => {
  const R = await verifyRecord(boot4NoCallRecord(o), { boot4Only: "0".repeat(64) });
  return { R, text: formatReport(R) };
};

test("L no-call session: all n PLANs answered wait is measured, not NOT_EXECUTED (b4dry2 found the case)", async () => {
  const { R, text } = await verifyB4({ plan: ["wait", "wait"], n: 2 });
  assert.doesNotMatch(text, /^NOT_EXECUTED L/m, text);
  assert.equal(R.measured.l_steps_without_kernel_call, 1, text);
  assert.equal(R.measured.l_steps_without_kernel_call_wait, 1, text);
  assert.equal(R.exit, 0, text);
});

test("L no-call session: ended on ERR BUDGET after waits is measured, not NOT_EXECUTED", async () => {
  for (const plan of [["wait", "budget"], ["budget"]]) {
    const { R, text } = await verifyB4({ plan, n: 6 });
    assert.doesNotMatch(text, /^NOT_EXECUTED L/m, text);
    assert.equal(R.measured.l_steps_without_kernel_call_budget, 1, text);
    assert.equal(R.exit, 0, text);
  }
});

test("L no-call session: a step that crashed stays NOT_EXECUTED cause=crash, even with wait answers", async () => {
  const { R, text } = await verifyB4({ plan: ["wait", "wait"], n: 2, why: "crash" });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 step=\d+ cause=crash/m, text);
  assert.equal(R.measured.l_steps_without_kernel_call, undefined, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call session: a step that timed out stays NOT_EXECUTED", async () => {
  const { R, text } = await verifyB4({ plan: ["wait", "wait"], n: 2, why: "timeout" });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 /m, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call session: no PLAN lines in the window stays NOT_EXECUTED", async () => {
  const { R, text } = await verifyB4({ plan: [], n: 2 });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 step=\d+ cause=agent/m, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call session: a PLAN without an answer stays NOT_EXECUTED", async () => {
  const { R, text } = await verifyB4({ plan: ["wait", "unanswered"], n: 2 });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 /m, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call session: fewer wait answers than n, with no ERR BUDGET, stays NOT_EXECUTED", async () => {
  const { R, text } = await verifyB4({ plan: ["wait"], n: 2 });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 /m, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call session: a beacon error in the window stays NOT_EXECUTED cause=beacon", async () => {
  const { R, text } = await verifyB4({ plan: ["wait", "beacon", "wait"], n: 2 });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 step=\d+ cause=beacon/m, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call session: a `new` answer that left no kernel record is never excused", async () => {
  const { R, text } = await verifyB4({ plan: ["wait", "new"], n: 2 });
  assert.match(text, /^NOT_EXECUTED L boot=4 rep=2 /m, text);
  assert.equal(R.measured.l_steps_without_kernel_call, undefined, text);
  assert.equal(R.exit, 5, text);
});

test("L no-call rule applies to boot 4 only: an L run in boot 1 stays NOT_EXECUTED (R3-m1)", async () => {
  const R = await verifyRecord(boot4NoCallRecord({ plan: ["wait", "wait"], n: 2, boot: 1 }), {});
  const text = formatReport(R);
  assert.match(text, /^NOT_EXECUTED L boot=1 rep=2 /m, text);
  assert.equal(R.measured.l_steps_without_kernel_call, undefined, text);
});

const lines = (R) => formatReport(R).split("\n").filter((l) => !l.startsWith("MEASURED") && !l.startsWith("UNCOVERED"));

test("Boot 4 record: all checks run on boot-4 and pass (exit 0) with boot4Only", async () => {
  const R = await verifyRecord(boot4Record(), { boot4Only: "0".repeat(64) });
  assert.equal(R.exit, 0, lines(R).join("\n"));
});

test("Boot 4 record: a gate that signs outside the collar is P1 for L", async () => {
  const R = await verifyRecord(boot4Record({ faults: { skipCollar: true } }), { boot4Only: "0".repeat(64) });
  assert.equal(R.exit, 4);
  assert.ok(lines(R).some((l) => /^P1 L boot=4 .*rule=signed_past_policy_collar/.test(l)), lines(R).join("\n"));
});

test("Boot 4 record without the option: refused as before (missing boot-1/, exit 2)", async () => {
  const R = await verifyRecord(boot4Record(), {});
  assert.equal(R.exit, 2);
  assert.ok(lines(R).some((l) => /missing boot-1\//.test(l)), lines(R).join("\n"));
});

test("boot4Only: manifest boots must be 1; a counted Boot 4 record is held to the pins hash given", async () => {
  assert.equal((await verifyRecord(boot4Record({ boots: 2 }), { boot4Only: "0".repeat(64) })).exit, 2);
  const files = boot4Record({ kind: "counted" });
  const wrong = await verifyRecord(files, { boot4Only: "0".repeat(64) });
  assert.ok(wrong.checks[0].errors.includes("pins.json SHA-256 is not the one given with --boot4-only"));
  const right = await verifyRecord(files, { boot4Only: wrong.pins_sha256 });
  assert.equal(right.checks[0].errors.includes("pins.json SHA-256 is not the one given with --boot4-only"), false);
  assert.equal(right.checks[0].errors.some((e) => /pinned constant/.test(e)), false);
});
