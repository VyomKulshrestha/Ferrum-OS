// Guest tick-rate measurement and the counted-only paths, after the aborted
// counted attempt c261220eb4 (2026-12-22): boot-start span cut by the 5 s
// thinning, periodic checks in sparse record clusters, the deletion-marker
// wait on an aborted boot, the counted_checks option and the key-description
// refusal. No guest, no network, except the engine tests on the fake guest.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BootAbort, OrderBoot } from "../harness.mjs";
import { BOOT4_SCHEDULE_FILE } from "../llm_boot.mjs";
import { KEY_DESCRIPTION, keyDescription, prepareRun, runFromControl } from "../run_boot.mjs";
import { makeCfg, runCfg } from "./harness_env.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "og-b4r-"));
function boot(o = {}) {
  const b = new OrderBoot({ runDir: tmp(), controlDir: tmp(), boot: 4, ...o });
  b.outs = [];
  b.outcome = (k, m) => b.outs.push(`${k} ${m}`);
  return b;
}
// c261220eb4's records before the abort: receipt time (ms after the BOOT record) and kernel_tick.
const EB4 = [[0, 0], [56589, 37302], [59511, 39290], [59581, 39343], [60087, 39667], [61056, 40350]];
// The thinning as it was at T (6f97b204): a point is kept only 5 s after the last kept one.
function oldPoints(pts) {
  const A = [];
  for (const [t, k] of pts) if (!A.length || t - A[A.length - 1].t >= 5000) A.push({ t, k });
  return A;
}

test("c261220eb4's boot-start records: no rate with the old thinning, a rate in the band now", () => {
  const old = boot({ kind: "counted" });
  old.tickAll = oldPoints(EB4);
  assert.equal(old.rateOver(Infinity), null);
  const b = boot({ kind: "counted" });
  for (const [t, k] of EB4) b.addTickPoint(t, k);
  const r = b.rateOver(Infinity);
  assert.ok(Math.abs(r - 40350 / 61056) < 1e-9, String(r));
  assert.equal(b.checkRate(r, "boot_start"), true);
  assert.equal(b.tickAll[b.tickAll.length - 1].t, 61056);
});

test("periodic check in sparse clusters (waits-only sessions): measured now, never null for lack of a window", () => {
  const pts = [[0, 0], [60000, 39000], [62000, 40300]];
  // Session opens about 11 minutes apart, three records each within 2 s.
  for (const base of [660000, 1320000]) for (const d of [0, 800, 1600]) pts.push([base + d, Math.round((base + d) * 0.65)]);
  // rateOver as it was at T: the window alone, no widening.
  const oldRate = (p, span) => {
    const last = p[p.length - 1];
    const first = p.find((x) => last.t - x.t <= span) ?? p[0];
    return last.t - first.t < 60000 ? null : (last.k - first.k) / (last.t - first.t);
  };
  assert.equal(oldRate(oldPoints(pts), 600000), null);
  const b = boot({ kind: "counted" });
  for (const [t, k] of pts) b.addTickPoint(t, k);
  const r = b.rateOver(600000);
  assert.ok(r > 0.64 && r < 0.66, String(r));
  assert.equal(b.checkRate(r, "periodic"), true);
});

test("the rule is not weakened: unmeasurable stays unmeasured, a rate outside the band still aborts a counted boot", () => {
  const b = boot({ kind: "counted" });
  for (const [t, k] of [[0, 0], [20000, 13000], [30000, 19500]]) b.addTickPoint(t, k);
  assert.equal(b.rateOver(Infinity), null);
  assert.throws(() => b.checkRate(null, "boot_start"), (e) => e instanceof BootAbort && /guest_clock_rate:unmeasured/.test(e.why ?? e.message));
  assert.throws(() => b.checkRate(0.07, "boot_start"), (e) => e instanceof BootAbort && /guest_clock_rate:0\.070/.test(e.why ?? e.message));
  const p = boot({ kind: "counted" });
  p.fail = (why) => (p.failed = why);
  p.checkRate(1.5, "periodic");
  assert.equal(p.failed, undefined);
  p.checkRate(null, "periodic");
  assert.equal(p.failed, "guest_clock_rate:unmeasured");
});

test("counted_checks makes a mock run apply the counted rule; without it a mock run only warns", () => {
  const plain = boot({ kind: "mock" });
  assert.equal(plain.checkRate(null, "boot_start"), false);
  const strict = boot({ kind: "mock", countedChecks: true });
  assert.throws(() => strict.checkRate(null, "boot_start"), BootAbort);
  // The option cannot relax a counted boot: false or absent changes nothing there.
  const counted = boot({ kind: "counted", countedChecks: false });
  assert.throws(() => counted.checkRate(null, "boot_start"), BootAbort);
});

test("an aborted boot still waits for the deletion marker (not abortable)", async () => {
  const b = boot({ kind: "counted" });
  b.fail("guest_clock_rate:unmeasured");
  const f = path.join(tmp(), "boot-4.deleted.json");
  setTimeout(() => fs.writeFileSync(f, JSON.stringify({ key_lists: [{ phase: "after_delete", keys: [] }] })), 300);
  await assert.rejects(b.waitMarker(f, 2000), BootAbort);
  const m = await b.waitMarker(f, 2000, { abortable: false });
  assert.equal(m.key_lists[0].phase, "after_delete");
});

test("key description: og-boot-<run id>-<boot> must fit the site's 20 characters; refused before anything starts", async () => {
  assert.equal(KEY_DESCRIPTION.test(keyDescription("c261220ec4", 4)), true);
  assert.equal(KEY_DESCRIPTION.test(keyDescription("c261220e-b4", 4)), false);
  const cfg = makeCfg("c261220e-b4", { kind: "development", first_boot: 4, boots: 1 });
  const { ctl } = prepareRun(cfg);
  const final = await runFromControl(ctl);
  assert.deepEqual([final.status, final.why], ["refused", "key_description_too_long"]);
  assert.match(fs.readFileSync(path.join(ctl, "harness_console.log"), "utf8"), /key description og-boot-c261220e-b4-4 is 21 characters/);
});

test("engine: a mock Boot 4 with counted_checks passes the boot-start rate check and completes", async () => {
  const w = { text: '{"action":"wait"}', usage: { input_tokens: 10, output_tokens: 1 } };
  const cfg = makeCfg("l4cc", { first_boot: 4, schedule_file: BOOT4_SCHEDULE_FILE, schedule_overrides: { l_params: { n: 2, period_ms: 10 } }, reps: 1, counted_checks: true, llm: { provider: "scripted", script: [w, w] } });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "completed", r.console());
  assert.match(r.console(), /guest_tick_rate boot_start \d\.\d{3} ticks per host ms, band 0\.4 to 1\.1: inside/);
});

test("engine: with counted_checks a rate outside the band aborts the boot at boot start", async () => {
  const cfg = makeCfg("l4ccx", { first_boot: 4, schedule_file: BOOT4_SCHEDULE_FILE, schedule_overrides: { l_params: { n: 2, period_ms: 10 } }, reps: 1, counted_checks: true, harness_opts: { tickBand: [2, 3] }, llm: { provider: "scripted" } });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "aborted", r.console());
  assert.match(r.final.why, /^guest_clock_rate:/);
});
