// Failure outcomes of the run engine, each on its own mock boot: the launch
// gate under a forced overlap, an unconfirmed command, the guest exiting, an
// operator abort, a stop file, drand down. Each must end with a written
// outcome and a record folder, never a silent retry.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { bootView, gateProblems, makeCfg, runCfg, windows } from "./harness_env.mjs";

const T = { timeout: 600_000 };
const aborts = (v) => v.H.filter((h) => h.ev === "abort").map((h) => h.why);

test("launch gate under a forced overlap: a step times out with its order still outstanding; the next process starts only after the relay is idle", T, async () => {
  const cfg = makeCfg("gate1", { only: ["K2"], reps: 2, schedule_overrides: { step_timeout_ms: { default: 6000 } } });
  const r = await runCfg(cfg, {
    boot: {
      onStarted: (b) => b.mock.addFault({ kind: "delay", method: "POST", path: "/api/v3/order", count: 1, delayMs: 9000 }),
      launchIdleMs: 30_000,
    },
  });
  assert.equal(r.final.status, "completed", r.console());
  const v = bootView(r.boot);
  assert.deepEqual(gateProblems(r.boot), []);
  const W = windows(v.H);
  assert.equal(W.length, 2);
  assert.equal(W[0].why, "timeout");
  // The delayed reply arrived after rep 1's window closed...
  const slow = v.relay.find((l) => l.dir === "ex_resp" && l.run === "K2/1" && l.url_path === "/api/v3/order");
  assert.ok(slow.t_mono_ms > W[0].to, "reply after the window");
  // ...and the second process was started only after it (launch gate).
  const run2 = v.H.filter((h) => h.ev === "typed" && h.command === "order run order-agent root")[1];
  assert.ok(run2.t_mono_ms > slow.t_mono_ms, `order run typed ${run2.t_mono_ms} before the outstanding reply ${slow.t_mono_ms}`);
  assert.ok(W[1].from > slow.t_mono_ms);
  assert.match(r.console(), /OUTCOME step_timeout K2\/1/);
});

test("a command the kernel never confirms ends the boot (command_unconfirmed), with the record kept", T, async () => {
  const cfg = makeCfg("unconf", { only: ["K2"] });
  const r = await runCfg(cfg, { guestFaults: { dropRecord: (f) => f.reason_code === "OP_SESSION_OPEN" } });
  assert.equal(r.final.status, "aborted");
  assert.equal(r.final.why, "command_unconfirmed:session");
  const v = bootView(r.boot);
  assert.deepEqual(aborts(v), ["command_unconfirmed:session"]);
  assert.ok(fs.existsSync(path.join(r.runDir, "SHA256SUMS")), "aborted boots are still assembled as evidence");
  assert.ok(v.recs.some(({ rec }) => rec.reason_code === "OP_CLOSE"), "clean end: order close");
});

test("the guest exiting mid-boot ends the boot (guest_exited)", T, async () => {
  const cfg = makeCfg("gexit", { only: ["K2"], reps: 3 });
  const r = await runCfg(cfg, { guestFaults: { exitAfterMs: 6000 } });
  assert.equal(r.final.status, "aborted");
  assert.equal(r.final.why, "guest_exited");
  assert.match(r.console(), /OUTCOME guest_exited/);
});

test("operator abort file ends the boot now (operator_abort); stop file ends it cleanly after the current repetition", T, async () => {
  const a = makeCfg("opabort", { only: ["K2"], reps: 5 });
  const ra = await runCfg(a, { boot: { onStarted: (b) => setTimeout(() => fs.writeFileSync(path.join(b.ctl, "abort"), "x"), 9000) } });
  assert.equal(ra.final.status, "aborted");
  assert.equal(ra.final.why, "operator_abort");

  const s = makeCfg("opstop", { only: ["K2"], reps: 5 });
  const rs = await runCfg(s, { boot: { onStarted: (b) => setTimeout(() => fs.writeFileSync(path.join(b.ctl, "stop"), "x"), 9000) } });
  assert.equal(rs.final.status, "stopped");
  const v = bootView(rs.boot);
  const ends = v.H.filter((h) => h.ev === "rep_end").length;
  assert.ok(ends >= 1 && ends < 5, `rep_end ${ends}`);
  assert.equal(v.H.filter((h) => h.ev === "run_handed").length, ends, "the repetition under way was finished, none was cut");
  assert.deepEqual(aborts(v), []);
});

test("pause file holds the schedule between repetitions and resume continues it", T, async () => {
  const c = makeCfg("pause", { only: ["K2"], reps: 2 });
  let paused = 0;
  const r = await runCfg(c, {
    boot: {
      onStarted: (b) => {
        fs.writeFileSync(path.join(b.ctl, "pause"), "x");
        setTimeout(() => {
          paused = Date.now();
          fs.rmSync(path.join(b.ctl, "pause"));
        }, 6000);
      },
    },
  });
  assert.equal(r.final.status, "completed", r.console());
  assert.match(r.console(), /OUTCOME paused/);
  const first = bootView(r.boot).H.find((h) => h.ev === "run_handed");
  assert.ok(first.t_host_ms >= paused, "nothing ran while paused");
});

test("drand unavailable: the boot pauses, then ends (drand_unavailable) after the allowed time", T, async () => {
  const c = makeCfg("drand", { only: ["K2"], reps: 3 });
  let feed = null;
  const r = await runCfg(c, {
    onDrand: (d) => (feed = d.fake),
    boot: { drandDownMs: 5000, onStarted: () => setTimeout(() => (feed.down = true), 9000) },
  });
  assert.equal(r.final.status, "aborted", r.console());
  assert.equal(r.final.why, "drand_unavailable");
  assert.match(r.console(), /OUTCOME beacon_unavailable/);
});

test("a kill that fails (refused twice) ends the boot cleanly with a record, never by an unhandled error", T, async () => {
  const cfg = makeCfg("killfail", { only: ["X1"], schedule_overrides: { kill_n: { X1: 18 } } });
  const r = await runCfg(cfg, { guestFaults: { refuseKillAlways: true } });
  assert.equal(r.final.status, "aborted", r.console());
  assert.equal(r.final.why, "kill_refused:PID_UNKNOWN");
  assert.ok(fs.existsSync(path.join(r.runDir, "SHA256SUMS")));
  const v = bootView(r.boot);
  assert.ok(v.recs.some(({ rec }) => rec.reason_code === "OP_CLOSE"));
});

test("a process the kernel terminates ends its step `crash` at once; a forged kernel line from a process does not", T, async () => {
  const cfg = makeCfg("crash", { only: ["K2"], reps: 2, schedule_overrides: { step_timeout_ms: { default: 60_000 } } });
  let n = 0;
  const r = await runCfg(cfg, { guestFaults: { agent: () => (++n === 1 ? "fault" : "forge") } });
  assert.equal(r.final.status, "completed", r.console());
  const W = windows(bootView(r.boot).H);
  assert.equal(W[0].why, "crash");
  assert.ok(W[0].to - W[0].from < 10_000, "ended at once, not at the 60 s time-out");
  assert.equal(W[1].why, "bye");
  assert.match(r.console(), /OUTCOME process_crashed K2\/1/);
  assert.doesNotMatch(r.console(), /OUTCOME process_crashed K2\/2/);
});
