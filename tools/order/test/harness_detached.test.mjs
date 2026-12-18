// Detached running: a boot started through `run_boot.mjs start` survives the
// death of the process tree that started it, keeps a heartbeat, finishes with
// an assembled record; a run killed from outside is reported DIED, keeps its
// folder and cannot be started again under the same run id.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { alive, killTree, prepareRun, statusOf } from "../run_boot.mjs";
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
