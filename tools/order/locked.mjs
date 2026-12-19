// Runs one command under the machine's QEMU lock (og-locks/qemu.lock), for
// kernel builds and other heavy steps: takes the lock (waiting up to
// --wait-s), then checks free memory AFTER taking it and refuses below
// --min-mb (2,000 by default), runs the command, releases the lock.
//   node tools/order/locked.mjs [--wait-s 3600] [--min-mb 2000] -- <command> [args...]
import { spawnSync } from "node:child_process";
import os from "node:os";
import { takeLock } from "./qemu_order.mjs";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && i < sep ? Number(argv[i + 1]) : d;
};
const cmd = argv.slice(sep + 1);
const deadline = Date.now() + opt("--wait-s", 3600) * 1000;
let release = null;
while (!(release = takeLock({ owner: `og/harness locked.mjs pid ${process.pid}: ${cmd.join(" ").slice(0, 80)}` }))) {
  if (Date.now() > deadline) {
    console.error("locked: QEMU lock not free in time");
    process.exit(3);
  }
  await new Promise((r) => setTimeout(r, 10_000));
}
const mb = Math.round(os.freemem() / 1048576);
if (mb < opt("--min-mb", 2000)) {
  release();
  console.error(`locked: refused, ${mb} MB free after taking the lock`);
  process.exit(4);
}
console.error(`locked: lock taken, ${mb} MB free`);
const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit", shell: process.platform === "win32" });
release();
process.exit(r.status ?? 1);
