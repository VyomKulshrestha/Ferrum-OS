// ============================================================================
// FerrumOS - shell `syscalls` listing and version check
// ============================================================================
// Boots the kernel in QEMU, types `syscalls` and `uname` at the shell, and
// checks the serial log against the source:
//   1. `syscalls` reports the range 0..N-1, where N is the number of variants
//      of `SyscallNumber` in src/syscall/mod.rs;
//   2. every syscall number appears exactly once, with its name;
//   3. `uname` reports the version in Cargo.toml.
// The shell listing stopped at 60 for a month after calls 61 to 67 were added;
// this check reads the enum itself, so the listing cannot fall behind again.
// ============================================================================
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(scriptDir, "..");
const image = path.join(repo, "target", "x86_64-unknown-none", "debug", "bootimage-ferrumos.bin");
let qemu = process.env.QEMU || "C:\\Program Files\\qemu\\qemu-system-x86_64.exe";
if (!fs.existsSync(qemu) && fs.existsSync("C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe")) {
  qemu = "C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe";
}
const port = Number(process.env.FERRUMOS_MONITOR_PORT || 45471);
const serialLog = path.join(repo, "target", "shell-syscalls-verify-serial.log");
// QEMU's `-serial file:X` appends, so a stale log could satisfy a wait early.
fs.rmSync(serialLog, { force: true });
const visible = process.argv.includes("--visible");

// Expected table, read from the source.
const source = fs.readFileSync(path.join(repo, "src", "syscall", "mod.rs"), "utf8");
const body = source.match(/pub enum SyscallNumber \{([\s\S]*?)\n\}/)?.[1];
if (!body) throw new Error("SyscallNumber enum not found in src/syscall/mod.rs");
const variants = [...body.matchAll(/^\s*([A-Za-z0-9_]+)\s*=\s*(\d+),/gm)].map((m) => ({ variant: m[1], number: Number(m[2]) }));
const count = variants.length;
const numbers = new Set(variants.map((v) => v.number));
if (numbers.size !== count || Math.max(...numbers) !== count - 1) {
  throw new Error("SyscallNumber values are not a contiguous 0..N-1 range");
}
// The shell names are the variant names in snake_case, with one name kept
// from before the variant was renamed.
const legacyNames = { ReadFramebufferInfo: "framebuffer_info" };
const snake = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const expectedName = new Map(variants.map((v) => [v.number, legacyNames[v.variant] || snake(v.variant)]));
const cargoVersion = fs.readFileSync(path.join(repo, "Cargo.toml"), "utf8").match(/^version = "([^"]+)"/m)?.[1];
if (!cargoVersion) throw new Error("package version not found in Cargo.toml");

if (!fs.existsSync(image)) throw new Error(`boot image not found: ${image}`);
if (!fs.existsSync(qemu)) throw new Error(`qemu not found: ${qemu}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const qemuArgs = [
  "-m", "4096M",
  "-drive", `format=raw,file=${image}`,
  "-monitor", `tcp:127.0.0.1:${port},server,nowait`,
  "-serial", `file:${serialLog}`,
  "-device", "intel-hda",
  "-device", "hda-duplex",
  "-no-reboot",
];
const whpxArgs = ["-accel", "whpx,kernel-irqchip=off", "-cpu", (process.env.FERRUMOS_QEMU_CPU || "Haswell"), ...qemuArgs];
if (!visible) whpxArgs.push("-display", "none");

let qemuProcess = spawn(qemu, whpxArgs, { windowsHide: !visible });
await sleep(2500);
if (qemuProcess.exitCode !== null && qemuProcess.exitCode !== 0) {
  console.log("WHPX unsupported or failed, falling back to TCG...");
  const tcgArgs = ["-accel", "tcg", "-cpu", "max", ...qemuArgs];
  if (!visible) tcgArgs.push("-display", "none");
  qemuProcess = spawn(qemu, tcgArgs, { windowsHide: !visible });
  await sleep(1500);
}

async function connectMonitor() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port }, () => resolve(socket));
        socket.once("error", reject);
      });
    } catch { await sleep(200); }
  }
  throw new Error("could not connect to QEMU monitor");
}

const monitor = await connectMonitor();
monitor.setEncoding("ascii");
monitor.on("data", () => {});
await sleep(500);

async function mon(cmd, waitMs = 60) {
  monitor.write(`${cmd}\n`);
  await sleep(waitMs);
}
async function sendKey(k) { await mon(`sendkey ${k} 20`, 45); }
async function sendText(t) {
  for (const ch of t) {
    if (/^[a-z0-9]$/.test(ch)) await sendKey(ch);
    else throw new Error(`no key mapping for ${JSON.stringify(ch)}`);
  }
}
const serialText = () => { try { return fs.readFileSync(serialLog, "utf8"); } catch { return ""; } };

async function waitForSerial(needle, seconds, from = 0) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const text = serialText().slice(from);
    if (text.includes(needle)) return text;
    await sleep(120);
  }
  throw new Error(`timed out waiting for "${needle}"\nRecent serial:\n${serialText().slice(-3000)}`);
}

const results = [];
function check(name, ok, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + detail : ""}`);
  return ok;
}

try {
  await waitForSerial("FerrumOS:~$", Number(process.env.FERRUMOS_BOOT_SECONDS || 90));
  check("boot reaches shell prompt", true);

  const start = serialText().length;
  await sendText("syscalls");
  await sendKey("ret");
  const out = await waitForSerial("Capability resources:", 15, start);
  const listing = out.slice(out.indexOf("Syscall ABI:"), out.indexOf("Capability resources:"));

  check(`syscalls reports range 0-${count - 1} (${count} calls)`,
    listing.includes(`range: 0-${count - 1} (${count} calls)`),
    (listing.match(/range: [^\r\n]*/) || ["no range line"])[0]);

  const seen = new Map();
  for (const m of listing.matchAll(/(?:^|\s)(\d+)  ([a-z_]+)/gm)) {
    const n = Number(m[1]);
    seen.set(n, [...(seen.get(n) || []), m[2]]);
  }
  const missing = [...expectedName.keys()].filter((n) => !seen.has(n));
  const extra = [...seen.keys()].filter((n) => !expectedName.has(n));
  const repeated = [...seen.entries()].filter(([, names]) => names.length !== 1).map(([n]) => n);
  check(`syscalls lists every number 0-${count - 1} exactly once`,
    missing.length === 0 && extra.length === 0 && repeated.length === 0,
    `missing [${missing.join(",")}] extra [${extra.join(",")}] repeated [${repeated.join(",")}]`);
  const wrong = [...expectedName.entries()]
    .filter(([n, name]) => seen.has(n) && seen.get(n)[0] !== name)
    .map(([n, name]) => `${n}: ${seen.get(n)[0]} != ${name}`);
  check("syscalls names match the SyscallNumber variants", wrong.length === 0, wrong.join("; "));
  await waitForSerial("FerrumOS:~$", 8, start + 1);

  const unameStart = serialText().length;
  await sendText("uname");
  await sendKey("ret");
  const uname = await waitForSerial("x86_64 (Rust nightly)", 10, unameStart);
  check(`uname reports v${cargoVersion} from Cargo.toml`,
    uname.includes(`FerrumOS v${cargoVersion} x86_64`),
    (uname.match(/FerrumOS v[^\r\n]*/) || ["no uname line"])[0]);

  check("no kernel fault during the run",
    !/panicked|General Protection|Page Fault|terminating/.test(serialText().slice(start)));
} catch (err) {
  check("verification", false, err && err.message ? err.message.split("\n")[0] : String(err));
} finally {
  monitor.destroy();
  qemuProcess.kill("SIGKILL");
}

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL"));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
