// The ledger QEMU launcher (design 14.3). A separate launcher: qemu_shell.mjs
// and the harnesses that use it do not change. Differences from
// qemu_shell.mjs:
//   monitor  -monitor stdio, driven through the child's stdin/stdout; no port
//   network  -netdev user,id=net0,restrict=on,guestfwd=tcp:10.0.2.100:8090-tcp:127.0.0.1:8090
//   serial   -serial file:serial.log -serial file:ledger.log  (COM1, COM2)
//   clock    -rtc base=utc
// Accelerator (WHPX with kernel-irqchip=off, TCG fallback), memory (4096M),
// FERRUMOS_QEMU_CPU (default Broadwell-noTSX here, so SMAP is on),
// FERRUMOS_BOOT_SECONDS and the one-QEMU-at-a-time lock
// (C:/Users/marcu/Videos/fi1-qemu.lock, a directory, stale after 1200 s)
// follow the existing conventions. The relay must already listen on
// 127.0.0.1:<relayPort> before boot, because guestfwd connects at start.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const LOCK_DIR = process.env.FERRUMOS_QEMU_LOCK || "C:/Users/marcu/Videos/fi1-qemu.lock";
export const GUEST_RELAY = { ip: "10.0.2.100", port: 8090 };

const KEYS = new Map(Object.entries({
  " ": "spc", ".": "dot", "-": "minus", "/": "slash", "_": "shift-minus", ":": "shift-semicolon", "=": "equal",
}));

export function findQemu() {
  let qemu = process.env.QEMU || "C:\\Program Files\\qemu\\qemu-system-x86_64.exe";
  if (!fs.existsSync(qemu) && fs.existsSync("C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe")) {
    qemu = "C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe";
  }
  return qemu;
}

export function defaultImage(repo) {
  return process.env.FERRUMOS_LEDGER_IMAGE || path.join(repo, "target", "x86_64-unknown-none", "debug", "bootimage-ferrumos.bin");
}

// The lock's owner: the pid named in LOCK_DIR/owner ("... pid <n> ...") and
// whether that process is running, and the lock's age in seconds.
export function lockState(dir = LOCK_DIR) {
  let age = Infinity;
  try {
    age = (Date.now() - fs.statSync(dir).mtimeMs) / 1000;
  } catch {}
  let pid = null;
  try {
    const m = /\bpid (\d+)\b/.exec(fs.readFileSync(path.join(dir, "owner"), "utf8"));
    if (m) pid = Number(m[1]);
  } catch {}
  let alive = false;
  if (pid !== null) {
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (e) {
      alive = e.code === "EPERM"; // exists, owned by someone else
    }
  }
  return { age, pid, alive };
}

// mkdir-based lock shared with the shell harness scripts (h.sh).
export async function acquireLock({ waitSeconds = 3600, log = console.log } = {}) {
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      fs.writeFileSync(path.join(LOCK_DIR, "owner"), `qemu_ledger.mjs pid ${process.pid} ${new Date().toISOString()}\n`);
      // A counted boot runs far longer than 1200 s: refresh the lock's time
      // every minute so a reader that judges staleness by age alone (the
      // shell harnesses) does not take it away while this process lives.
      const beat = setInterval(() => {
        try {
          const now = new Date();
          fs.utimesSync(path.join(LOCK_DIR, "owner"), now, now);
          fs.utimesSync(LOCK_DIR, now, now);
        } catch {}
      }, 60_000);
      beat.unref();
      return () => {
        clearInterval(beat);
        try {
          fs.rmSync(LOCK_DIR, { recursive: true, force: true });
        } catch {}
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const st = lockState();
      // An owner that names a live process holds the lock whatever its age;
      // an owner that names a dead process has left it; an owner this code
      // cannot read (another harness) keeps the old 1200 s rule.
      const stale = st.pid !== null ? !st.alive : st.age > 1200;
      if (stale) {
        log(`removing stale QEMU lock (${Math.round(st.age)} s, owner ${st.pid === null ? "unknown" : `pid ${st.pid}, not running`})`);
        fs.rmSync(LOCK_DIR, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`QEMU lock ${LOCK_DIR} held for too long`);
      await sleep(5000);
    }
  }
}

export function qemuArgs({ accel, cpu, image, serialLog, ledgerLog, relayPort = 8090, guestFwd = null, memory = "4096M", extraArgs = [] }) {
  const fwd = guestFwd ?? `tcp:${GUEST_RELAY.ip}:${GUEST_RELAY.port}-tcp:127.0.0.1:${relayPort}`;
  return [
    "-accel", accel, "-cpu", cpu, "-m", memory,
    "-drive", `format=raw,file=${image}`,
    "-monitor", "stdio",
    "-serial", `file:${serialLog}`,
    "-serial", `file:${ledgerLog}`,
    "-netdev", `user,id=net0,restrict=on,guestfwd=${fwd}`, "-device", "rtl8139,netdev=net0",
    "-device", "intel-hda", "-device", "hda-duplex",
    "-rtc", "base=utc",
    "-display", "none", "-no-reboot",
    ...extraArgs,
  ];
}

// Boot the image and return a handle. `outDir` receives serial.log (COM1)
// and ledger.log (COM2). The handle drives the monitor over stdio.
export async function bootLedger({ repo, image = defaultImage(repo), outDir, relayPort = 8090, guestFwd = null, cpu = process.env.FERRUMOS_QEMU_CPU || "Broadwell-noTSX",
  bootSeconds = Number(process.env.FERRUMOS_BOOT_SECONDS || 240), waitPrompt = /(?:^|\n)FerrumOS:~\$/, lock = true, log = () => {} } = {}) {
  if (!fs.existsSync(image)) throw new Error(`boot image not found: ${image}`);
  const qemu = findQemu();
  if (!fs.existsSync(qemu)) throw new Error(`qemu not found: ${qemu}`);
  fs.mkdirSync(outDir, { recursive: true });
  const serialLog = path.join(outDir, "serial.log");
  const ledgerLog = path.join(outDir, "ledger.log");
  fs.rmSync(serialLog, { force: true });
  fs.rmSync(ledgerLog, { force: true });
  const release = lock ? await acquireLock({ log }) : () => {};
  let stdout = "";
  let stderr = "";
  const launch = (accel, cpuModel) => {
    const args = qemuArgs({ accel, cpu: cpuModel, image, serialLog, ledgerLog, relayPort, guestFwd });
    log(`qemu ${args.join(" ")}`);
    const child = spawn(qemu, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("latin1");
    child.stderr.setEncoding("latin1");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    return { child, args };
  };
  const started = Date.now();
  let { child, args } = launch("whpx,kernel-irqchip=off", cpu);
  let accel = "whpx";
  await sleep(2500);
  if (child.exitCode !== null) {
    log(`WHPX start failed (exit ${child.exitCode}): ${stderr.slice(-400)}`);
    stderr = "";
    ({ child, args } = launch("tcg", "max"));
    accel = "tcg";
    await sleep(1500);
  }
  const read = (file) => { try { return fs.readFileSync(file, "latin1"); } catch { return ""; } };
  const serial = () => read(serialLog);
  const ledger = () => read(ledgerLog);
  async function waitFor(needle, seconds, { from = 0, source = serial } = {}) {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      const text = source().slice(from);
      if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) return text;
      if (child.exitCode !== null) throw new Error(`QEMU exited (code ${child.exitCode}) while waiting for ${needle}: ${stderr.slice(-400)}`);
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${needle}`);
  }
  // One monitor command; resolves with the monitor's output up to the next prompt.
  let monitorQueue = Promise.resolve();
  function monitor(cmd, { timeoutMs = 5000 } = {}) {
    const run = async () => {
      const from = stdout.length;
      child.stdin.write(cmd + "\n");
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = stdout.slice(from);
        const i = text.indexOf("(qemu)", cmd.length);
        if (i >= 0) return text;
        if (child.exitCode !== null) return text;
        await sleep(10);
      }
      return stdout.slice(from);
    };
    monitorQueue = monitorQueue.then(run, run);
    return monitorQueue;
  }
  async function key(name) {
    await monitor(`sendkey ${name} 20`);
    await sleep(30);
  }
  async function type(text) {
    for (const ch of text) {
      if (KEYS.has(ch)) await key(KEYS.get(ch));
      else if (/^[a-z0-9]$/.test(ch)) await key(ch);
      else if (/^[A-Z]$/.test(ch)) await key(`shift-${ch.toLowerCase()}`);
      else throw new Error(`no key mapping for ${JSON.stringify(ch)}`);
    }
  }
  async function quit({ timeoutMs = 10_000 } = {}) {
    if (child.exitCode === null) child.stdin.write("quit\n");
    const deadline = Date.now() + timeoutMs;
    while (child.exitCode === null && Date.now() < deadline) await sleep(100);
    const clean = child.exitCode !== null;
    if (!clean) child.kill("SIGKILL");
    release();
    return clean;
  }
  try {
    if (waitPrompt) await waitFor(waitPrompt, bootSeconds);
  } catch (error) {
    child.kill("SIGKILL");
    release();
    throw error;
  }
  return {
    accel, args, cpu: accel === "tcg" ? "max" : cpu, bootMs: Date.now() - started, serialLog, ledgerLog,
    serial, ledger, waitFor, monitor, key, type, quit,
    monitorOutput: () => stdout,
    stderr: () => stderr,
    kill() { child.kill("SIGKILL"); release(); },
    get exited() { return child.exitCode !== null; },
  };
}
