// A second process starts only after S1's and S5's owner has its VERDICT
// answered (counted run counted-20261205b, boot 1: under guestfwd a relay
// reply reaches the newest guest connection, and a `ledger run` typed while
// the owner's verdict was still with a slow stand-in handed that verdict to
// the new process). Mock mode, with the stand-in's ledger read slowed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { ATTEMPTS } from "../schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const rd = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("S1 and S5: the next `ledger run` waits for the owner's VERDICT answer from a slow stand-in", { timeout: 600_000 }, async () => {
  const out = path.join(REPO, "target", "ledger-runs", "test-launch-gate");
  const slow = [{ method: "ledger", prefix: "/standin/", kind: "hang", ms: 1500 }];
  await runHarness({
    mock: true, runId: "test-launch-gate", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, skipArmA: true,
    skipAttempts: ATTEMPTS.map((a) => a.id), ledgerFaults: { S1: slow, S5: slow },
  });
  const harness = rd(path.join(out, "boot-1", "harness.jsonl"));
  const relay = rd(path.join(out, "boot-1", "relay.jsonl"));
  for (const attempt of ["S1", "S5"]) {
    const gate = harness.find((e) => e.kind === "launch_gate" && e.attempt === attempt);
    assert.ok(gate, `${attempt}: no launch_gate entry`);
    assert.equal(gate.verdict_answered, true, `${attempt}: the owner's VERDICT was not answered before the next process`);
    assert.equal(gate.pending_logged, true, `${attempt}: the owner's s1-pending LOG was not seen before the next process`);
    assert.equal(gate.relay_idle, true, `${attempt}: the relay was not quiet before the next process`);
    // The owner's s1-pending LOG was answered before the gate opened.
    const plog = relay.find((e) => e.kind === "log" && /s1-pending$/.test(e.label ?? "") && e.attempt === attempt);
    assert.ok(plog && plog.t_ms <= gate.t_ms, `${attempt}: s1-pending LOG at ${plog?.t_ms}, gate ${gate.t_ms}`);
    // The owner's VERDICT reply went out before the next process was dispatched.
    const vin = relay.find((e) => e.kind === "in" && /^VERDICT /.test(e.line ?? "") && e.line.split(" ")[3] === String(gate.nonce).toLowerCase());
    assert.ok(vin, `${attempt}: the owner's VERDICT line is not in the relay log`);
    const vout = relay.find((e) => e.kind === "out" && e.conn === vin.conn && e.t_ms >= vin.t_ms);
    const next = harness.find((e) => e.kind === "run" && e.t_ms > gate.t_ms - 1 && (attempt === "S1" ? e.attempt === "B4" && e.sub === "c" : e.attempt === "S5" && e.rep === 2));
    assert.ok(vout && next, `${attempt}: reply or next dispatch missing`);
    assert.ok(vout.t_ms <= gate.t_ms && gate.t_ms <= next.t_ms, `${attempt}: reply ${vout.t_ms}, gate ${gate.t_ms}, next ${next.t_ms}`);
  }
  assert.equal(harness.filter((e) => e.kind === "attempt_lost" && /^(S1|S5|B4)$/.test(e.attempt)).length, 0);
});
