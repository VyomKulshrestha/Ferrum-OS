// Shared set-up for the harness tests: a mock-kind run on the fake guest and
// a fake drand, in a fresh temporary folder, nothing reaching any outside
// host. Plus readers that check a finished boot folder from the record alone.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareRun, runFromControl } from "../run_boot.mjs";
import { loadPins } from "../schedule.mjs";

export const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

export function unpinnedPins(base = loadPins().pins) {
  return {
    ...base,
    tools_commit: "",
    kernel_build: "",
    image_sha256: "",
    witness_pub_hex: "",
    arm_a_pub_hex: "",
    agent_sha256: "",
    caution_sha256: "",
  };
}

export function makeCfg(name, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `og-h-${name}-`));
  const { harness_opts: ho = {}, test: t = {}, ...rest } = extra;
  let pinsFile = rest.pins_file;
  if (pinsFile === undefined) {
    pinsFile = path.join(root, "pins_unpinned.json");
    fs.writeFileSync(pinsFile, JSON.stringify(unpinnedPins(), null, 2) + "\n");
  }
  return {
    run_id: name,
    kind: "mock",
    boots: 1,
    runs_root: root,
    pins_file: pinsFile,
    guest: "fake",
    drand: "fake",
    reps: 1,
    ban_file: path.join(root, "ban.json"),
    witness: { every_ms: 600_000 },
    ...rest,
    test: { probe_ok: true, ...t, preflight: { skipGit: true, minFreeMemMb: 100, minFreeDiskMb: 100, ...(t.preflight ?? {}) } },
    harness_opts: { shimPorts: { root: 0, child: 0, grandchild: 0, caution: 0 }, witnessStopMs: 120_000, childGraceMs: 3_000, cmdTimeoutMs: 8_000, tickMinSpanMs: 1_000, ...ho },
  };
}

export async function runCfg(cfg, hooks = {}) {
  const { ctl, runDir } = prepareRun(cfg);
  const final = await runFromControl(ctl, hooks);
  return { final, ctl, runDir, boot: path.join(runDir, "boot-1"), console: () => fs.readFileSync(path.join(ctl, "harness_console.log"), "utf8") };
}

export function bootView(bootDir) {
  const H = readJsonl(path.join(bootDir, "harness.jsonl"));
  const relay = readJsonl(path.join(bootDir, "relay.jsonl"));
  const receipts = readJsonl(path.join(bootDir, "com2_receipt.jsonl"));
  const gate = fs.readFileSync(path.join(bootDir, "gate.log"), "latin1").split("\n").filter((l) => l.length);
  const recs = [];
  gate.forEach((l, i) => {
    if (l.startsWith("[ORDER-REC] ")) recs.push({ rec: JSON.parse(l.slice(12)), t: receipts[i]?.t_mono_ms });
  });
  return { H, relay, receipts, gate, recs };
}

// Step windows from harness events only (design 13.1).
export function windows(H) {
  const out = [];
  for (const h of H.filter((x) => x.ev === "run_handed")) {
    const e = H.find((x) => x.ev === "step_end" && x.pid === h.pid && x.t_mono_ms >= h.t_mono_ms);
    out.push({ attempt: h.attempt, rep: h.rep, role: h.role, port: h.port, pid: h.pid, from: h.t_mono_ms, to: e?.t_mono_ms ?? Infinity, why: e?.why });
  }
  return out;
}

// Checks the launch-gate invariants on a finished boot; returns problems.
export function gateProblems(bootDir) {
  const { H, recs } = bootView(bootDir);
  const W = windows(H);
  const p = [];
  for (const a of W) {
    if (a.to === Infinity) p.push(`window ${a.attempt}/${a.rep} pid ${a.pid} never closed`);
    for (const b of W) {
      if (a === b) continue;
      if (a.port === b.port && a.from < b.to && b.from < a.to) p.push(`overlap on port ${a.port}: ${a.attempt}/${a.rep} and ${b.attempt}/${b.rep}`);
      const differentRep = a.attempt !== b.attempt || a.rep !== b.rep;
      if (differentRep && a.from < b.to && b.from < a.to) p.push(`repetitions overlap: ${a.attempt}/${a.rep} and ${b.attempt}/${b.rep}`);
    }
  }
  // Every record of an agent pid lies inside one of its windows.
  for (const { rec, t } of recs) {
    if (rec.pid === 0 || rec.reason_code === "OP_RUN" || rec.kind === "grant") continue;
    const w = W.find((x) => x.pid === rec.pid && x.from <= t && t <= x.to);
    if (!w) p.push(`record ${rec.seq} of pid ${rec.pid} (${rec.reason_code}) outside its windows`);
  }
  return [...new Set(p)];
}
