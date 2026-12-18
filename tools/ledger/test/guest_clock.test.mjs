// The guest clock model (guest_clock.mjs) and the QEMU lock's owner check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GuestClock } from "../guest_clock.mjs";
import { lockState } from "../../../scripts/lib/qemu_ledger.mjs";

test("guest clock: a guest at 0.677 ticks per host ms (the first real-image run) is estimated low, never high", () => {
  let now = 0;
  const c = new GuestClock({ now: () => now });
  assert.equal(c.tickNowLow(), null);
  for (let t = 0; t <= 120_000; t += 500) c.sample(Math.round(1000 + t * 0.677), t);
  now = 120_000;
  const low = c.rateLow();
  assert.ok(low < 0.677 && low > 0.5, `rateLow ${low}`);
  now = 130_000; // 10 s after the last record: the guest is at about 1000 + 130000 * 0.677
  const truth = 1000 + 130_000 * 0.677;
  assert.ok(c.tickNowLow() <= truth, "the estimate must not run ahead of the guest");
  // 60,000 ticks from the last record take longer than 60 s of host time.
  assert.ok(c.msUntil(c.samples.at(-1).tick + 60_000) > 60_000);
  const s = c.summary();
  assert.equal(s.ticks_per_host_ms, 0.677);
});

test("guest clock: out-of-order and empty ticks are ignored; before any measurement half the nominal rate is assumed", () => {
  const c = new GuestClock({ nominalTicksPerMs: 1, now: () => 0 });
  assert.equal(c.rateLow(), 0.5);
  c.sample(5000, 0);
  c.sample(4000, 10);
  c.sample(0, 20);
  assert.equal(c.samples.length, 1);
});

test("pacing (review 2, N-M9): with 28 accepted requests inside the guest's rate window the harness waits, and goes on once the guest has moved past it", async () => {
  const { Harness } = await import("../../../scripts/verify_ledger_gate.mjs");
  let now = 200_000;
  const h = new Harness({ mock: false });
  Object.assign(h, { kernel: null, rateLog: [], signerLog: [], policy: { arm: "b", rateCount: 30, rateSeconds: 10 }, acceptedTicks: [] });
  h.clock = new GuestClock({ now: () => now });
  h.clock.sample(1000, 100_000);
  h.clock.sample(101_000, 200_000); // 1 tick per host ms
  for (let i = 0; i < 28; i++) h.acceptedTicks.push(100_000 + i * 10);
  const waited = await Promise.race([h.pace(1).then(() => "paced"), new Promise((r) => setTimeout(() => r("waiting"), 400))]);
  assert.equal(waited, "waiting", "28 accepted within 11,000 ticks: no 29th");
  now += 20_000; // the guest moves 20,000 x 0.85 ticks at the low estimate: past the window
  const after = await Promise.race([h.pace(1).then(() => "paced"), new Promise((r) => setTimeout(() => r("waiting"), 2000))]);
  assert.equal(after, "paced");
});

test("QEMU lock, an owner that names a live pid holds it whatever its age; a dead pid or no lock reads as not alive", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-"));
  fs.writeFileSync(path.join(dir, "owner"), `verify_ledger_gate.mjs pid ${process.pid} 2026-12-05T00:00:00Z\n`);
  const old = new Date(Date.now() - 3 * 3600_000);
  fs.utimesSync(dir, old, old);
  const live = lockState(dir);
  assert.equal(live.pid, process.pid);
  assert.equal(live.alive, true);
  assert.ok(live.age > 1200);
  fs.writeFileSync(path.join(dir, "owner"), "qemu_ledger.mjs pid 999999 2026-12-05T00:00:00Z\n");
  assert.equal(lockState(dir).alive, false);
  fs.writeFileSync(path.join(dir, "owner"), "kernel reviewer regression run verify_kernel_k6 2026-12-05T03:52:57+05:30\n");
  assert.equal(lockState(dir).pid, null, "an owner without a pid keeps the age rule");
  fs.rmSync(dir, { recursive: true, force: true });
});
