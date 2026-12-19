// QEMU guest for the order gate harness (design 10.1, 13.1). Node built-ins only.
// UNTESTED against the real order kernel (og/kernel was still in progress when
// this was written); the same interface is served by
// tools/order/test/fake_kernel_guest.mjs, against which the harness is tested.
//
//   network  -netdev user,restrict=on with four guestfwd rules,
//            10.0.2.100:8090..8093 -> 127.0.0.1:<harness port shim>
//            (guestfwd connects to the host side when QEMU starts, so the
//            harness's port shim must listen before boot)
//   serial   COM1 -> boot-<n>/serial.log, COM2 (the ledger gate's port, idle
//            here) -> boot-<n>/ledger_com2.log (in the record, so the key scan
//            covers all three ports), COM3 (the order
//            gate's own port, og/kernel 6adad66) -> boot-<n>/gate.log; file back
//            ends; the harness tails COM1 and COM3 and stamps receipt times
//   monitor  stdio; typing by `sendkey`
//   clock    -rtc base=utc
//   lock     one QEMU at a time on this machine: mkdir LOCK_DIR, write the
//            branch name and pid inside, remove it when QEMU exits; a lock older
//            than 30 minutes with no qemu process running may be removed.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { OperatorLine } from "./operator_line.mjs";

export const LOCK_DIR = "C:/Users/marcu/Videos/og-locks/qemu.lock";
export const GUEST_IP = "10.0.2.100";
export const GUEST_PORTS = Object.freeze({ root: 8090, child: 8091, grandchild: 8092, caution: 8093 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sets a process's timer-resolution throttling (SetProcessInformation,
// ProcessPowerThrottling; control mask EXECUTION_SPEED 0x1 | IGNORE_TIMER_
// RESOLUTION 0x4). ignore=false: Windows always honours the process's timer
// resolution requests and runs it without EcoQoS; ignore=true: Windows ignores
// them (used only by tick_probe to reproduce the slow guest clock). Throws on
// failure; returns "set=True" on success.
export function setTimerThrottling(pid, ignore) {
  if (process.platform !== "win32") return "set=n/a";
  const ps = `
Add-Type -Namespace W -Name P -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr OpenProcess(uint a, bool i, uint pid);
[DllImport("kernel32.dll")] public static extern bool SetProcessInformation(System.IntPtr h, int cls, uint[] info, uint size);
'@
$h=[W.P]::OpenProcess(0x0200,$false,[uint32]${Number(pid)})
$i=[uint32[]](1,0x5,${ignore ? "0x4" : "0x0"})
"set=" + [W.P]::SetProcessInformation($h,4,$i,12)
`;
  const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();
  if (out !== "set=True") throw new Error(`SetProcessInformation: ${out}`);
  return out;
}

export function findQemu() {
  for (const q of [process.env.QEMU, "C:\\Program Files\\qemu\\qemu-system-x86_64.exe", "C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe"]) if (q && fs.existsSync(q)) return q;
  return null;
}

export function qemuRunning() {
  try {
    return /qemu-system-x86_64/i.test(execFileSync("tasklist", ["/FI", "IMAGENAME eq qemu-system-x86_64.exe"], { encoding: "utf8", windowsHide: true }));
  } catch {
    return true; // cannot tell: assume one runs
  }
}

export function lockInfo(dir = LOCK_DIR) {
  if (!fs.existsSync(dir)) return { held: false };
  let age = 0;
  try {
    age = Date.now() - fs.statSync(dir).mtimeMs;
  } catch {}
  let owner = "";
  try {
    owner = fs.readFileSync(path.join(dir, "owner.txt"), "utf8").trim();
  } catch {}
  return { held: true, ageMs: age, owner };
}

// Takes the lock or returns null (never waits forever; the caller decides).
export function takeLock({ dir = LOCK_DIR, owner, staleMs = 30 * 60_000, running = qemuRunning } = {}) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "owner.txt"), `${owner}\n`);
      const beat = setInterval(() => {
        const now = new Date();
        try {
          fs.utimesSync(dir, now, now);
        } catch {}
      }, 60_000);
      beat.unref();
      return () => {
        clearInterval(beat);
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const info = lockInfo(dir);
      if (info.ageMs > staleMs && !running()) {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      return null;
    }
  }
  return null;
}

// Keys for `sendkey` (QEMU monitor names).
const KEYS = { " ": "spc", "\u001b": "esc", ".": "dot", "-": "minus", "/": "slash", _: "shift-minus", ":": "shift-semicolon", "=": "equal", "+": "shift-equal", ",": "comma", ";": "semicolon" };
export function keysFor(text) {
  const out = [];
  for (const ch of text) {
    if (KEYS[ch]) out.push(KEYS[ch]);
    else if (/^[a-z0-9]$/.test(ch)) out.push(ch);
    else if (/^[A-Z]$/.test(ch)) out.push(`shift-${ch.toLowerCase()}`);
    else throw new Error(`no key for ${JSON.stringify(ch)}`);
  }
  return out;
}

export function qemuArgs({ accel, cpu, image, serialLog, ledgerLog, gateLog, hostPorts, memory = "4096M", operatorPort = null }) {
  const fwd = Object.entries(GUEST_PORTS).map(([role, gp]) => `guestfwd=tcp:${GUEST_IP}:${gp}-tcp:127.0.0.1:${hostPorts[role]}`).join(",");
  return [
    "-accel", accel, "-cpu", cpu, "-m", memory,
    "-drive", `format=raw,file=${image}`,
    "-monitor", "stdio",
    "-serial", `file:${serialLog}`,
    "-serial", `file:${ledgerLog}`,
    "-serial", `file:${gateLog}`,
    // COM4: the host-only operator line (design 9.4), when the kernel has it.
    ...(operatorPort ? ["-serial", `tcp:127.0.0.1:${operatorPort},server=on,wait=off`] : []),
    "-netdev", `user,id=net0,restrict=on,${fwd}`, "-device", "rtl8139,netdev=net0",
    "-rtc", "base=utc",
    "-display", "none", "-no-reboot",
  ];
}

export class QemuGuest {
  constructor({ bootDir, image, hostPorts, owner, ledgerLog, memory = "2048M", operatorLine = false, cpu = process.env.FERRUMOS_QEMU_CPU || "Broadwell-noTSX", bootSeconds = 240, minFreeMb = 2000, onAc = null, log = () => {} }) {
    Object.assign(this, { bootDir, image, hostPorts, owner, ledgerLog, memory, operatorLine, cpu, bootSeconds, minFreeMb, onAc, log });
    this.serialLog = path.join(bootDir, "serial.log");
    this.gateLog = path.join(bootDir, "gate.log");
    this.exited = false;
    this.exitCbs = [];
    this.prompts = 0;
    this.promptTail = "";
    this.keyGapMs = 15;
  }
  onExit(cb) {
    this.exitCbs.push(cb);
  }
  get pid() {
    return this.child?.pid ?? null;
  }
  async boot() {
    // Blocking checks (rules of this machine): 2,000 MB free and AC power,
    // checked before QEMU starts; a failed check refuses, it never only prints.
    if (this.onAc && !(await this.onAc())) throw new Error("qemu refused: not on AC power");
    const qemu = findQemu();
    if (!qemu) throw new Error("qemu not found");
    if (!fs.existsSync(this.image)) throw new Error(`boot image not found: ${this.image}`);
    this.release = takeLock({ owner: this.owner });
    if (!this.release) throw new Error(`QEMU lock ${LOCK_DIR} is held (${JSON.stringify(lockInfo())})`);
    // Free memory is checked after the lock is taken (another QEMU may have
    // run until then), and the boot is refused below the floor.
    const freeMb = Math.round(os.freemem() / 1048576);
    if (freeMb < this.minFreeMb) {
      this.release();
      throw new Error(`qemu refused: ${freeMb} MB free, ${this.minFreeMb} MB needed`);
    }
    fs.mkdirSync(this.bootDir, { recursive: true });
    if (this.operatorLine) this.operatorPort = await freePort();
    const launch = (accel, cpu) => {
      const args = qemuArgs({ accel, cpu, image: this.image, serialLog: this.serialLog, ledgerLog: this.ledgerLog ?? path.join(this.bootDir, "ledger_com2.log"), gateLog: this.gateLog, hostPorts: this.hostPorts, memory: this.memory, operatorPort: this.operatorPort });
      this.log(`qemu ${args.join(" ")}`);
      const child = spawn(qemu, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      child.stdout.setEncoding("latin1");
      // Count monitor prompts as they arrive (a sliding text window broke the
      // offset arithmetic after 64 KB and made every key wait 5 s).
      child.stdout.on("data", (d) => {
        const t = this.promptTail + d;
        this.prompts += (t.match(/\(qemu\)/g) ?? []).length - (this.promptTail.match(/\(qemu\)/g) ?? []).length;
        this.promptTail = t.slice(-5);
      });
      child.stderr.on("data", (d) => this.log(`qemu stderr: ${String(d).trim()}`));
      return child;
    };
    this.child = launch("whpx,kernel-irqchip=off", this.cpu);
    await sleep(2500);
    if (this.child.exitCode !== null) {
      this.log("WHPX start failed; trying TCG");
      this.child = launch("tcg", "max");
      await sleep(1500);
    }
    this.child.on("exit", (code) => {
      this.exited = true;
      this.release?.();
      for (const cb of this.exitCbs) cb({ code, why: "qemu_exit" });
    });
    // The guest clock (design 7.6). QEMU asks Windows for a 1 ms timer
    // (timeBeginPeriod); Windows 11 may ignore that request for a process
    // with no visible window, and the PIT QEMU emulates (kernel-irqchip=off)
    // then fires at the 15.6 ms default: 0.064 instead of about 0.66 kernel
    // ticks per host ms (full2, full3 after 1 h, full4; reproduced by
    // tools/order/tick_probe.mjs --timer ignore, and back to 0.66 with
    // --timer honour). So QEMU is told to have its timer requests always
    // honoured and no EcoQoS. A failure is logged; the tick-rate check of
    // 7.6 still guards the boot.
    try {
      this.log(`OUTCOME qemu_timer_policy honour pid ${this.child.pid}: ${(this.setTimerPolicy ?? setTimerThrottling)(this.child.pid, false)}`);
    } catch (e) {
      this.log(`OUTCOME qemu_timer_policy_failed ${String(e?.message ?? e).slice(0, 120)}`);
    }
    const deadline = Date.now() + this.bootSeconds * 1000;
    while (Date.now() < deadline) {
      let t = "";
      try {
        t = fs.readFileSync(this.serialLog, "latin1");
      } catch {}
      if (/FerrumOS:~\$/.test(t)) {
        if (this.operatorLine) {
          this.op = new OperatorLine({ port: this.operatorPort, com1Size: () => this.serialSize(), com1Since: (f) => this.serialSince(f), log: this.log });
          await this.op.connect();
          this.log(`operator line on COM4 (127.0.0.1:${this.operatorPort})`);
        } else this.log("OUTCOME typing_fallback operator commands typed as keystrokes (development only)");
        return;
      }
      if (this.exited) throw new Error("QEMU exited during boot");
      await sleep(200);
    }
    await this.quit();
    throw new Error("boot prompt not seen");
  }
  // COM1 bytes written since `from` (the shell echoes typed characters).
  serialSince(from) {
    let fd;
    try {
      fd = fs.openSync(this.serialLog, "r");
      const size = fs.fstatSync(fd).size;
      const b = Buffer.alloc(Math.max(0, size - from));
      fs.readSync(fd, b, 0, b.length, from);
      return b.toString("latin1");
    } catch {
      return "";
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  serialSize() {
    try {
      return fs.statSync(this.serialLog).size;
    } catch {
      return 0;
    }
  }
  // What the shell echoed of our typing: the text since the try began, with
  // the agents' own console lines ("[pid N] ...", which land in the middle of
  // the echo while an agent runs) and line ends removed.
  static echoOf(text) {
    return text.replace(/\[pid \d+\][^\n]*\n/g, "").replace(/[\r\n]/g, "");
  }
  // Types a line fast (a time-bound command must reach the exchange within
  // 5 s of its round start, so typing has to take well under that), checks
  // the echo against the intended text before Enter, and on any difference
  // clears the line with Esc and types it again. The harness also checks that
  // the record confirming the command carries the typed arguments.
  // The channel type() uses now (harness.jsonl `typed.channel`, design 13.1).
  get channel() {
    return this.op ? "operator_line" : "keyboard";
  }
  async type(line, opts = {}) {
    if (this.op) return this.op.send(line);
    return this.typeKeys(line, opts);
  }
  // Fallback for development only: emulated keystrokes (see type()).
  async typeKeys(line, { tries = 3 } = {}) {
    for (let t = 1; t <= tries; t++) {
      if (this.exited) throw new Error("guest exited");
      const from = this.serialSize();
      for (const k of keysFor(line)) {
        this.child.stdin.write(`sendkey ${k} 10\n`);
        await sleep(this.keyGapMs);
      }
      const deadline = Date.now() + 2000;
      let echo = "";
      while (Date.now() < deadline) {
        echo = QemuGuest.echoOf(this.serialSince(from));
        if (echo.endsWith(line)) break;
        await sleep(20);
      }
      if (echo.endsWith(line)) {
        this.child.stdin.write("sendkey ret 10\n");
        return;
      }
      this.log(`OUTCOME typing_mismatch try ${t}: echo ${JSON.stringify(echo.slice(-60))}`);
      this.child.stdin.write("sendkey esc 10\n");
      await sleep(300);
    }
    throw new Error("typing failed three times");
  }
  async quit(timeoutMs = 10_000) {
    this.op?.close();
    if (!this.child || this.exited) {
      this.release?.();
      return true;
    }
    this.child.stdin.write("quit\n");
    const deadline = Date.now() + timeoutMs;
    while (!this.exited && Date.now() < deadline) await sleep(100);
    if (!this.exited) this.child.kill("SIGKILL");
    this.release?.();
    return true;
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}
