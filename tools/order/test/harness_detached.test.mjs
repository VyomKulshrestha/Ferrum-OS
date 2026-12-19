// Detached running: a boot started through `run_boot.mjs start` survives the
// death of the process tree that started it, keeps a heartbeat, finishes with
// an assembled record; a run killed from outside is reported DIED, keeps its
// folder and cannot be started again under the same run id.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { alive, killTree, prepareRun, reportDead, runFromControl, statusOf } from "../run_boot.mjs";
import { checkSums } from "../record.mjs";
import { makeCfg } from "./harness_env.mjs";

const RUN_BOOT = fileURLToPath(new URL("../run_boot.mjs", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = { timeout: 600_000 };

// A "session": a node process that runs `start` and then stays alive, like a
// shell hosting the command. The test kills its whole tree.
function startInSession(cfgFile) {
  const script = `
    const { execFileSync } = require("node:child_process");
    const out = execFileSync(process.execPath, [${JSON.stringify(RUN_BOOT)}, "start", "--config", ${JSON.stringify(cfgFile)}], { encoding: "utf8" });
    process.stdout.write(out);
    setInterval(() => {}, 1000);
  `;
  const session = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve) => {
    let buf = "";
    session.stdout.on("data", (d) => {
      buf += d;
      const m = /\{.*\}/.exec(buf);
      if (m) resolve({ session, started: JSON.parse(m[0]) });
    });
  });
}

test("a detached boot survives the killing of the process tree that started it, and completes", T, async () => {
  const cfg = makeCfg("det1", { only: ["K2"], reps: 2, heartbeat_ms: 1000 });
  const cfgFile = path.join(cfg.runs_root, "det1.json");
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const { session, started } = await startInSession(cfgFile);
  const ctl = started.control;
  try {
    assert.ok(started.pid > 0);
    await sleep(2000);
    assert.ok(alive(started.pid), "run process is up");
    killTree(session.pid); // the hosting session dies, tree and all
    await sleep(1500);
    assert.equal(session.exitCode !== null || session.signalCode !== null, true);
    assert.ok(alive(started.pid), "run process survived the session's tree kill");
    const hb1 = statusOf(ctl).heartbeat.t_host_ms;
    await sleep(2500);
    const st = statusOf(ctl);
    assert.ok(st.heartbeat.t_host_ms > hb1, "heartbeat goes on after the session died");
    let s;
    for (let i = 0; i < 300; i++) {
      s = statusOf(ctl);
      if (s.final) break;
      await sleep(1000);
    }
    assert.equal(s.state, "completed", fs.readFileSync(path.join(ctl, "harness_console.log"), "utf8"));
    assert.ok(checkSums(path.join(cfg.runs_root, "det1")).ok);
  } finally {
    if (alive(started.pid)) killTree(started.pid);
  }
});

test("a run killed from outside is reported DIED, keeps its folder and is never started again under its run id", T, async () => {
  const cfg = makeCfg("det2", { only: ["K2"], reps: 6, heartbeat_ms: 1000 });
  const cfgFile = path.join(cfg.runs_root, "det2.json");
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const out = execFileSync(process.execPath, [RUN_BOOT, "start", "--config", cfgFile], { encoding: "utf8" });
  const { pid, control } = JSON.parse(out);
  try {
    for (let i = 0; i < 60 && !fs.existsSync(path.join(cfg.runs_root, "det2", "boot-1", "harness.jsonl")); i++) await sleep(500);
    await sleep(4000);
    assert.equal(statusOf(control).state, "running");
    execFileSync(process.execPath, [RUN_BOOT, "kill", "--control", control]);
    await sleep(1500);
    const st = statusOf(control);
    assert.equal(st.state, "DIED");
    assert.ok(fs.existsSync(path.join(cfg.runs_root, "det2", "boot-1", "harness.jsonl")), "folder kept as evidence");
    assert.throws(() => prepareRun(cfg), /never resumed/);
  } finally {
    if (alive(pid)) killTree(pid);
  }
});

test("a run started before the machine's last restart is DIED even when its pid now belongs to a live process (full1)", () => {
  const cfg = makeCfg("det3");
  const { ctl } = prepareRun(cfg);
  // This test process stands in for an unrelated process that got the pid.
  fs.writeFileSync(path.join(ctl, "pid.json"), JSON.stringify({ pid: process.pid, started_t_host_ms: Date.now() - os.uptime() * 1000 - 3_600_000 }));
  fs.writeFileSync(path.join(ctl, "heartbeat.json"), JSON.stringify({ pid: process.pid, t_host_ms: Date.now() - os.uptime() * 1000 - 60_000 }));
  const st = statusOf(ctl);
  assert.equal(st.state, "DIED");
  assert.equal(st.alive, false);
  assert.ok(st.machine_restarted_since_start);
  // The same pid started after the restart is alive.
  fs.writeFileSync(path.join(ctl, "pid.json"), JSON.stringify({ pid: process.pid, started_t_host_ms: Date.now() - 1000 }));
  fs.writeFileSync(path.join(ctl, "heartbeat.json"), JSON.stringify({ pid: process.pid, t_host_ms: Date.now() }));
  assert.equal(statusOf(ctl).state, "running");
});

test("a dead run is kept as found: never run again, never sealed, reported beside it and in the run journal (revision 6)", async () => {
  const bare = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-bare-")), "journal.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  const cfg = makeCfg("det6", { journal: { remote: bare, branch: "run-journal/order-test" } });
  const { ctl, runDir } = prepareRun(cfg);
  fs.mkdirSync(path.join(runDir, "boot-1"));
  fs.writeFileSync(path.join(runDir, "boot-1", "harness.jsonl"), "{}\n");
  fs.writeFileSync(path.join(ctl, "pid.json"), JSON.stringify({ pid: process.pid, started_t_host_ms: Date.now() - os.uptime() * 1000 - 3_600_000 }));
  fs.writeFileSync(path.join(ctl, "heartbeat.json"), JSON.stringify({ pid: process.pid, t_host_ms: Date.now() - os.uptime() * 1000 - 60_000, boot: 1, phase: "rep", attempt: "X1", rep: 9 }));
  const list = (d) => fs.readdirSync(d, { recursive: true }).sort().join("|");
  const before = [list(ctl), list(runDir)];
  await assert.rejects(runFromControl(ctl), /never resumed into/);
  const r = await reportDead(ctl);
  assert.equal(r.reported, true);
  assert.deepEqual([list(ctl), list(runDir)], before, "both folders untouched");
  assert.ok(!fs.existsSync(path.join(runDir, "SHA256SUMS")));
  const note = JSON.parse(fs.readFileSync(path.join(cfg.runs_root, "det6.unfinished.json"), "utf8"));
  assert.equal(note.state, "unfinished");
  assert.deepEqual(note.boot_folders, ["boot-1"]);
  assert.equal(note.sealed, false);
  assert.equal(note.last_heartbeat.attempt, "X1");
  const pushed = JSON.parse(execFileSync("git", ["--git-dir", bare, "show", "run-journal/order-test:det6/UNFINISHED.json"], { encoding: "utf8" }));
  assert.equal(pushed.run_id, "det6");
  // A run that is not DIED is not reported.
  const cfg2 = makeCfg("det7");
  const p2 = prepareRun(cfg2);
  assert.equal((await reportDead(p2.ctl)).reported, false);
});

test("a heartbeat rename refused by Windows (EPERM) never ends the run (full3)", T, async () => {
  // The first 40 renames are refused (8 heartbeats), later ones succeed.
  let calls = 0;
  const renameSync = (a, b) => {
    if (++calls <= 40) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    fs.renameSync(a, b);
  };
  const cfg = makeCfg("det8", { only: ["K2"], heartbeat_ms: 100 });
  const { ctl } = prepareRun(cfg);
  const final = await runFromControl(ctl, { renameSync });
  assert.ok(calls > 40);
  assert.equal(final.status, "completed", fs.readFileSync(path.join(ctl, "harness_console.log"), "utf8"));
  const log = fs.readFileSync(path.join(ctl, "harness_console.log"), "utf8");
  assert.equal((log.match(/OUTCOME heartbeat_write_retry EPERM/g) || []).length, 1);
  assert.ok(!/uncaught exception/.test(log));
  assert.ok(JSON.parse(fs.readFileSync(path.join(ctl, "heartbeat.json"), "utf8")).pid === process.pid);
});

test("a restart pending before a boot ends the run before that boot (injected probe result)", T, async () => {
  // Pre-flight sees no restart, the check before boot 1 sees one.
  let calls = 0;
  const ok = { pending: false, found: [], pfro: false, pause_until_ms: Date.now() + 86_400_000, pause_readable: true };
  const restartProbe = () => (++calls === 1 ? ok : { ...ok, pending: true, found: ["wu_reboot_required"] });
  const cfg = makeCfg("det4", { only: ["K2"] });
  const { ctl, runDir } = prepareRun(cfg);
  const final = await runFromControl(ctl, { restartProbe });
  assert.equal(final.status, "refused");
  assert.equal(final.why, "restart_pending_before_boot_1");
  const log = fs.readFileSync(path.join(ctl, "harness_console.log"), "utf8");
  assert.match(log, /preflight ok   no_restart_pending: no restart pending/);
  assert.match(log, /OUTCOME restart_pending boot=1 restart pending or not allowed: wu_reboot_required/);
  assert.ok(!fs.existsSync(path.join(runDir, "boot-1")), "no boot started");
  // And refused at pre-flight when the first look already sees it.
  const cfg2 = makeCfg("det5", { only: ["K2"] });
  const p2 = prepareRun(cfg2);
  const f2 = await runFromControl(p2.ctl, { restartProbe: () => ({ pending: true, found: ["cbs_reboot_pending"], pfro: false, pause_until_ms: null, pause_readable: true }) });
  assert.equal(f2.status, "refused");
  assert.equal(f2.why, "no_restart_pending");
  assert.match(fs.readFileSync(path.join(p2.ctl, "harness_console.log"), "utf8"), /preflight FAIL no_restart_pending: restart pending or not allowed: cbs_reboot_pending/);
});
