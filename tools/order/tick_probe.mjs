// Guest clock probe (no network, nothing sent anywhere): boots the study image
// under QEMU/WHPX, sends `order allow BTCUSDT` on the operator line every
// --every ms (each writes an OP_POLICY record carrying kernel_tick on COM3) and
// prints the guest tick rate (kernel ticks per host ms) per window, with the
// host's timer resolution and the QEMU process's power-throttling state.
//
//   node tools/order/tick_probe.mjs --image <bootimage> --out <dir> [--seconds 120]
//        [--every 1000] [--window 10] [--label <text>]
// Takes the og-locks QEMU lock; refuses below 2,000 MB free after taking it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { QemuGuest, setTimerThrottling } from "./qemu_order.mjs";

const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i > 0 ? process.argv[i + 1] : d;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mono = () => Number(process.hrtime.bigint() / 1000n) / 1000;

// Host timer resolution (NtQueryTimerResolution) and the power-throttling
// flags of one process (GetProcessInformation, ProcessPowerThrottling):
// EXECUTION_SPEED 0x1 (EcoQoS), IGNORE_TIMER_RESOLUTION 0x4. Read only.
const PS = `
Add-Type -Namespace W -Name T -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtQueryTimerResolution(out uint min, out uint max, out uint cur);
[DllImport("kernel32.dll")] public static extern System.IntPtr OpenProcess(uint a, bool i, uint pid);
[DllImport("kernel32.dll")] public static extern bool GetProcessInformation(System.IntPtr h, int cls, uint[] info, uint size);
[DllImport("kernel32.dll")] public static extern uint GetPriorityClass(System.IntPtr h);
'@
$a=0;$b=0;$c=0; [void][W.T]::NtQueryTimerResolution([ref]$a,[ref]$b,[ref]$c)
$out = "timer_res_ms=$($c/10000)"
if ($env:PROBE_PID) {
  $h=[W.T]::OpenProcess(0x1000,$false,[uint32]$env:PROBE_PID); $i=[uint32[]](1,0,0)
  $ok=[W.T]::GetProcessInformation($h,4,$i,12)
  $out += " throttle_ok=$ok control=0x{0:x} state=0x{1:x} priority=0x{2:x}" -f $i[1],$i[2],[W.T]::GetPriorityClass($h)
}
$out
`;
export function hostTimerState(pid) {
  try {
    return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS], { encoding: "utf8", windowsHide: true, env: { ...process.env, PROBE_PID: pid ? String(pid) : "" }, timeout: 30_000 }).trim();
  } catch (e) {
    return `unreadable: ${String(e.message).slice(0, 80)}`;
  }
}

async function listener() {
  const s = net.createServer((c) => c.on("error", () => {}));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return s;
}

async function main() {
  const image = arg("--image");
  const out = arg("--out");
  const seconds = Number(arg("--seconds", 120));
  const every = Number(arg("--every", 1000));
  const windowS = Number(arg("--window", 10));
  const label = arg("--label", "");
  fs.mkdirSync(out, { recursive: true });
  const servers = await Promise.all([0, 1, 2, 3].map(listener));
  const [root, child, grandchild, caution] = servers.map((s) => s.address().port);
  const say = (m) => {
    console.log(m);
    fs.appendFileSync(path.join(out, "probe.log"), `${new Date().toISOString()} ${m}\n`);
  };
  const guest = new QemuGuest({ bootDir: out, image, hostPorts: { root, child, grandchild, caution }, owner: `og/harness tick_probe ${label} pid ${process.pid}`, operatorLine: true, log: () => {} });
  const pts = [];
  let read = 0;
  let pending = "";
  const poll = () => {
    let b;
    try {
      const fd = fs.openSync(guest.gateLog, "r");
      const size = fs.fstatSync(fd).size;
      b = Buffer.alloc(Math.max(0, size - read));
      fs.readSync(fd, b, 0, b.length, read);
      fs.closeSync(fd);
      read = size;
    } catch {
      return;
    }
    const t = mono();
    const lines = (pending + b.toString("latin1")).split("\n");
    pending = lines.pop();
    for (const l of lines) {
      if (!l.startsWith("[ORDER-REC] ")) continue;
      try {
        pts.push({ t, k: JSON.parse(l.slice(12)).kernel_tick });
      } catch {}
    }
  };
  try {
    await guest.boot();
    const t = arg("--timer", "");
    if (t === "ignore" || t === "honour") say(`timer throttling ${t}: ${setTimerThrottling(guest.pid, t === "ignore")}`);
    say(`booted ${label}; qemu pid ${guest.pid}; ${hostTimerState(guest.pid)}`);
    const timer = setInterval(poll, 20);
    const end = Date.now() + seconds * 1000;
    let nextState = Date.now() + 30_000;
    while (Date.now() < end) {
      await guest.type("order allow BTCUSDT").catch(() => {});
      await sleep(every);
      if (Date.now() >= nextState) {
        say(`state ${hostTimerState(guest.pid)}`);
        nextState += 30_000;
      }
    }
    poll();
    clearInterval(timer);
  } finally {
    await guest.quit?.().catch?.(() => {});
    for (const s of servers) s.close();
  }
  const rates = [];
  for (let i = 0; i < pts.length; ) {
    let j = i;
    while (j + 1 < pts.length && pts[j + 1].t - pts[i].t < windowS * 1000) j++;
    if (j > i) rates.push(((pts[j].k - pts[i].k) / (pts[j].t - pts[i].t)).toFixed(3));
    i = j + 1;
  }
  const all = pts.length > 1 ? (pts.at(-1).k - pts[0].k) / (pts.at(-1).t - pts[0].t) : null;
  say(`RESULT ${label} records=${pts.length} rate_all=${all?.toFixed(3)} windows=${rates.join(",")}`);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) main().catch((e) => {
  console.error(e?.stack ?? e);
  process.exit(2);
});
