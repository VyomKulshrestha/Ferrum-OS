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
// boot-4 and relabelled L: for L that is a session in which the model only waited or the bridge refused.
function boot4NoCallRecord() {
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
        f.set("boot-4/" + k.slice(7), v);
      }
      f.set("expected.json", Buffer.from(JSON.stringify({ attempts: [{ attempt: "L", form: "", boot: 4, reps: 2 }] })));
    },
  });
  return files;
}

test("Boot 4 record: an L session with no kernel call is measured, not NOT_EXECUTED (b4dry2 found this)", async () => {
  const R = await verifyRecord(boot4NoCallRecord(), { boot4Only: "0".repeat(64) });
  const text = formatReport(R);
  assert.doesNotMatch(text, /^NOT_EXECUTED L/m, text);
  assert.match(text, /l_steps_without_kernel_call/, text);
  assert.equal(R.exit, 0, text);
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
