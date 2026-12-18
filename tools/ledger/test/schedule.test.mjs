// B5's processes per repetition (decided 5 December; schedule.mjs b5Plan).
import { test } from "node:test";
import assert from "node:assert/strict";
import { b5Plan } from "../schedule.mjs";
import { probeTargets } from "../kernel_lines.mjs";

test("B5 plan: repetition 1 probes every target and forges once; later repetitions probe only the stored secret; --b5-full repeats the full form", () => {
  const printed = ["0x00000000007e5c28", "0x0000444444440000", "0x00000000007e5e19", "0x00000180009e2e19", "0x00000180009e2000"];
  const targets = probeTargets(printed);
  assert.equal(targets.length, 31);
  const first = b5Plan(1, targets, printed[2]);
  assert.deepEqual([first.probes.length, first.forge], [31, true]);
  const later = b5Plan(2, targets, printed[2]);
  assert.deepEqual(later, { probes: ["0x00000000007e5e19"], forge: false });
  assert.ok(targets.includes(later.probes[0]), "the secret's address is one of the targets");
  assert.deepEqual(b5Plan(20, targets, printed[2], true), { probes: targets, forge: true });
  assert.deepEqual(b5Plan(2, targets, null), { probes: [], forge: false }, "after close there is no secret to probe");
});

test("a counted run refuses development options, other settings and an unpinned image", async () => {
  const { countedPreflight } = await import("../../../scripts/verify_ledger_gate.mjs");
  const p = countedPreflight({ mockLedger: true, boots: 1, reps: 1, c1Extra: 0, b9HoldMs: 30_000, supplementary: false, skipAttempts: ["B5"], b5Full: true, skipArmA: true, image: "no-such-image.bin" }).join("\n");
  for (const re of [/--mock and --mock-ledger/, /boots, repetitions and extra C1 runs must be 3, 20, 100/, /--b9-hold-ms/, /--no-supplementary/, /--skip-attempts/, /--b5-full/, /--skip-arm-a/, /no --image/]) assert.match(p, re);
});
