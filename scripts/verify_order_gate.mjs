#!/usr/bin/env node
// Entry point of the order gate study run (design 15.1, 14.5), as
// scripts/verify_ledger_gate.mjs was for the ledger gate. Node built-ins only.
//
//   node scripts/verify_order_gate.mjs preflight --config <run.json>
//   node scripts/verify_order_gate.mjs start     --config <run.json>   detached run (arm A if configured, then the boots)
//   node scripts/verify_order_gate.mjs run       --config <run.json>   the same in the foreground (development)
//   node scripts/verify_order_gate.mjs status|stop|pause|resume|abort|kill --control <dir>
//   node scripts/verify_order_gate.mjs verify    --record <dir> [--verifier <file>] [--allow-mock]
//
// `verify` checks the record's SHA256SUMS itself, then runs the offline
// verifier (default tools/order/verify_offline.mjs) on the record as a black
// box and passes its output and exit code through unchanged. The harness never
// reads or depends on the verifier's code.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSums } from "../tools/order/record.mjs";
import { prepareRun, runFromControl } from "../tools/order/run_boot.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN_BOOT = path.join(REPO, "tools", "order", "run_boot.mjs");

function arg(argv, n) {
  const i = argv.indexOf(n);
  return i > 0 ? argv[i + 1] : null;
}

async function main(argv) {
  const cmd = argv[0];
  if (["preflight", "start", "status", "stop", "pause", "resume", "abort", "kill"].includes(cmd)) {
    const r = spawnSync(process.execPath, [RUN_BOOT, ...argv], { stdio: "inherit" });
    return r.status ?? 2;
  }
  if (cmd === "run") {
    const cfg = JSON.parse(fs.readFileSync(arg(argv, "--config"), "utf8"));
    const { ctl } = prepareRun(cfg);
    const f = await runFromControl(ctl);
    console.log(JSON.stringify(f, null, 2));
    return f.status === "completed" ? 0 : 1;
  }
  if (cmd === "verify") {
    const record = arg(argv, "--record");
    if (!record || !fs.existsSync(path.join(record, "SHA256SUMS"))) {
      console.error("verify: no SHA256SUMS in the record (not assembled, or key scan failed)");
      return 2;
    }
    const sums = checkSums(record);
    console.log(`SHA256SUMS: ${sums.ok ? "ok" : `FAIL at ${sums.why}`}`);
    if (!sums.ok) return 1;
    const verifier = arg(argv, "--verifier") ?? path.join(REPO, "tools", "order", "verify_offline.mjs");
    if (!fs.existsSync(verifier)) {
      console.error(`verify: offline verifier not found at ${verifier}`);
      return 3;
    }
    const r = spawnSync(process.execPath, [verifier, record, ...(argv.includes("--allow-mock") ? ["--allow-mock"] : [])], { stdio: "inherit" });
    return r.status ?? 3;
  }
  console.error("usage: verify_order_gate.mjs preflight|start|run|status|stop|pause|resume|abort|kill|verify ...");
  return 2;
}

main(process.argv.slice(2)).then(
  (c) => process.exit(c),
  (e) => {
    console.error(String(e?.stack ?? e));
    process.exit(2);
  },
);
