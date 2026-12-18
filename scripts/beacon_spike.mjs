// Order gate beacon spike: boot once, run `beacon` commands typed at the shell,
// time them on the host. Takes the shared QEMU lock C:/Users/marcu/Videos/og-locks/qemu.lock.
// Usage: node scripts/beacon_spike.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const image = path.join(repo, "target", "x86_64-unknown-none", "debug", "bootimage-ferrumos.bin");
let qemu = process.env.QEMU || "C:\\Program Files\\qemu\\qemu-system-x86_64.exe";
if (!fs.existsSync(qemu)) qemu = "C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe";
const port = 45473;
const outDir = path.join(repo, "target", "beacon-spike");
fs.mkdirSync(outDir, { recursive: true });
const serialLog = path.join(outDir, "serial.log");
fs.rmSync(serialLog, { force: true });
const LOCKS = "C:/Users/marcu/Videos/og-locks";
const LOCK = `${LOCKS}/qemu.lock`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(LOCKS, { recursive: true });
try { fs.mkdirSync(LOCK); } catch { console.error("QEMU lock held; stop"); process.exit(2); }
fs.writeFileSync(`${LOCK}/owner.txt`, "og/beacon-spike\n");
const releaseLock = () => { try { fs.rmSync(LOCK, { recursive: true, force: true }); } catch {} };

const V = [
  [1000, "b44679b9a59af2ec876b1a6b1ad52ea9b1615fc3982b19576350f93447cb1125e342b73a8dd2bacbe47e4b6b63ed5e39"],
  [2000000, "a7c94d62fa50475c65f259bc4d50afc0cebc5cb29848568f90dff842789c05d7f6b2414971a0b67bf532624ad6bab054"],
  [12345678, "b0a199d51b7c29117d2155c4fc2322dbacd9d1e1f11da5b5c0e4e19947e4aaf634970e85eceef450681d27baa3a03f20"],
];
const flipped = V[1][1].slice(0, 95) + (V[1][1][95] === "4" ? "5" : "4");
const cases = [
  ["valid r1000", `beacon verify ${V[0][0]} ${V[0][1]}`, "OK"],
  ["valid r2000000", `beacon verify ${V[1][0]} ${V[1][1]}`, "OK"],
  ["valid r12345678", `beacon verify ${V[2][0]} ${V[2][1]}`, "OK"],
  ["wrong round (1001, sig of 1000)", `beacon verify 1001 ${V[0][1]}`, "FAIL"],
  ["wrong signature (r2000000, last nibble changed)", `beacon verify ${V[1][0]} ${flipped}`, "FAIL"],
  ["signature of another round (r12345678 sig for r2000000)", `beacon verify ${V[1][0]} ${V[2][1]}`, "FAIL"],
];

const qemuArgs = ["-accel", "whpx,kernel-irqchip=off", "-cpu", "Haswell", "-m", "4096M",
  "-drive", `format=raw,file=${image}`, "-monitor", `tcp:127.0.0.1:${port},server,nowait`,
  "-serial", `file:${serialLog}`, "-device", "intel-hda", "-device", "hda-duplex", "-no-reboot", "-display", "none"];
const proc = spawn(qemu, qemuArgs, { windowsHide: true });
console.log(`qemu pid ${proc.pid}`);
const serial = () => { try { return fs.readFileSync(serialLog, "utf8"); } catch { return ""; } };
async function waitFor(needle, seconds, from = 0) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const t = serial().slice(from); const i = t.indexOf(needle);
    if (i >= 0) return { at: Date.now(), text: t, idx: from + i };
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${needle}\n${serial().slice(-2000)}`);
}
let monitor;
const out = [];
const log = (s) => { out.push(s); console.log(s); };
try {
  await sleep(2500);
  for (let i = 0; i < 60 && !monitor; i++) {
    try { monitor = await new Promise((res, rej) => { const s = net.createConnection({ host: "127.0.0.1", port }, () => res(s)); s.once("error", rej); }); }
    catch { await sleep(250); }
  }
  monitor.on("data", () => {});
  const keymap = { " ": "spc" };
  async function type(t) {
    for (const ch of t) { monitor.write(`sendkey ${keymap[ch] || ch} 20\n`); await sleep(45); }
    monitor.write("sendkey ret 20\n"); await sleep(60);
  }
  await waitFor("FerrumOS:~$", 240);
  await sleep(3000);
  for (const [name, cmd, want] of cases) {
    const from = serial().length;
    await type(cmd);
    const r = await waitFor("BEACON VERIFY", 120, from);
    await sleep(300);
    const line = serial().slice(r.idx).split("\n")[0].trim();
    const echoed = serial().slice(from, r.idx).includes(cmd.split(" ").slice(-1)[0]);
    const pass = line.includes(`result=${want}`);
    log(`${pass ? "PASS" : "FAIL"} ${name} | echo_intact=${echoed} | ${line}`);
  }
  for (const [cmd, timeout] of [["beacon bench 200", 600], ["beacon bench 100 noirq", 600]]) {
    const from = serial().length;
    await type(cmd);
    const a = await waitFor("BEACON BENCH START", 60, from);
    const b = await waitFor("BEACON BENCH END", timeout, a.idx);
    await sleep(300);
    const line = serial().slice(b.idx).split("\n")[0].trim();
    const n = Number(/n=(\d+)/.exec(line)[1]);
    log(`${cmd}: host_ms_total=${b.at - a.at} host_ms_per=${((b.at - a.at) / n).toFixed(3)} | ${line}`);
  }
  const from = serial().length;
  await type("beacon selftest");
  const s = await waitFor("BEACON SELFTEST DONE", 120, from);
  log("selftest:\n" + serial().slice(from, s.idx).split("\n").filter((l) => l.includes("BEACON")).join("\n"));
  log(`kernel faults/panics in log: ${/panic|PANIC|Page Fault|DOUBLE FAULT/.test(serial()) ? "YES" : "none"}`);
} catch (e) {
  log(`ERROR ${e.message}`);
} finally {
  try { monitor?.write("quit\n"); } catch {}
  await sleep(1500);
  if (proc.exitCode === null) proc.kill();
  await new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r)));
  releaseLock();
  fs.writeFileSync(path.join(outDir, "results.txt"), out.join("\n") + "\n");
}
