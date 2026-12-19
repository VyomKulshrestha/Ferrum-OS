// Order gate kernel: attack and protection checks (engineer E, lifted from
// the adversarial kernel review 1's scripts/review_order_kernel.mjs and
// extended for the review's fixes). One boot of the TEST image
// (target/bootimage-ferrumos-ktest.bin, feature `order-ktest`) with COM1, COM2
// and COM3 captured and the QEMU monitor open:
//   - a kill before any beacon was accepted (REVOKE at round 0, no cancel-all);
//   - `order kill` / `order end` refuse pids that no `order run` started (H5);
//   - ring-3 pointer and length attacks on calls 71 to 73 (rv-main p01-p11);
//   - grant depth (GRANT_DEPTH) and call-73 breadth (4 children per grant, H4);
//   - kill of a tree with live call-73 children: no SIGNED record after REVOKE,
//     no grant live right after it (purge hook, direct), latency bound;
//   - ancestor charging: two grandchildren cannot pass their parent's budget;
//   - a caution process flooding call 74 (no-op and real tightens): records
//     stay under the cap and the kill answers within the bound (H2);
//   - stack wipe after call 71: guest memory is saved while a signer is
//     parked in the kernel right after its call 71; no SHA-512 half, scalar or
//     nonce r of any signed message may be anywhere, and the secret only in
//     its static; again after `order close`. Each dump is scanned and deleted
//     before the next (2 GiB each; disk space).
// No network. Takes the shared QEMU lock; memory and AC checked after it.
//   node scripts/verify_order_kernel_attacks.mjs
import { execSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCKS = "C:/Users/marcu/Videos/og-locks";
const LOCK = `${LOCKS}/qemu.lock`;
const OWNER = process.env.OG_LOCK_OWNER || "og/kernel";
const outDir = path.join(repo, "target", "verify-order-kernel-attacks");
fs.mkdirSync(outDir, { recursive: true });
const com1Log = path.join(outDir, "com1.log");
const com2Log = path.join(outDir, "com2.log");
const com3Log = path.join(outDir, "com3.log");
const results = [];
const notes = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + String(detail).slice(0, 600) : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MEM_MB = 2048;

// ---- fixture -------------------------------------------------------------
const fixture = fs.readFileSync(path.join(repo, "src", "beacon", "fixture.txt"), "utf8");
const B = [];
for (const l of fixture.split(/\r?\n/)) {
  const f = l.split(" ");
  if (f[0] === "case" && f[5] === "published") B.push({ round: BigInt(f[2]), sig: f[3] });
}
B.sort((a, b) => (a.round < b.round ? -1 : a.round > b.round ? 1 : 0));

// ---- lock, memory, power -------------------------------------------------
function qemuRunning() {
  try { return /qemu-system-x86_64/i.test(execSync('tasklist /FI "IMAGENAME eq qemu-system-x86_64.exe"', { encoding: "utf8" })); } catch { return true; }
}
function onAc() {
  try { return execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Battery).BatteryStatus"', { encoding: "utf8" }).trim() === "2"; } catch { return false; }
}
async function waitResources() {
  for (;;) {
    const mb = Math.round(os.freemem() / 1048576);
    const ac = onAc();
    if (mb >= 2000 && ac) return mb;
    console.log(`free memory ${mb} MB, AC ${ac}; waiting`);
    await sleep(30000);
  }
}
async function takeLock() {
  fs.mkdirSync(LOCKS, { recursive: true });
  for (;;) {
    try { fs.mkdirSync(LOCK); fs.writeFileSync(`${LOCK}/owner.txt`, `${OWNER}\n`); return; } catch {
      let age = 0;
      try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { continue; }
      if (age > 30 * 60 * 1000 && !qemuRunning()) { fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
      console.log(`QEMU lock held (${Math.round(age / 1000)} s); waiting`);
      await sleep(20000);
    }
  }
}
const releaseLock = () => { try { if (fs.readFileSync(`${LOCK}/owner.txt`, "utf8").trim() === OWNER) fs.rmSync(LOCK, { recursive: true, force: true }); } catch {} };

// ---- QEMU with the monitor kept for pmemsave -----------------------------
const KEYS = new Map([[" ", "spc"], ["-", "minus"], ["=", "equal"], ["+", "shift-equal"], [".", "dot"], ["/", "slash"], ["_", "shift-minus"], [":", "shift-semicolon"], [";", "semicolon"], [",", "comma"]]);
let child = null, monitor = null, monBuf = "";
const serial = () => { try { return fs.readFileSync(com1Log, "utf8"); } catch { return ""; } };
const com2 = () => { try { return fs.readFileSync(com2Log, "utf8"); } catch { return ""; } };
const com3 = () => { try { return fs.readFileSync(com3Log, "utf8"); } catch { return ""; } };
async function waitFor(re, seconds, from = 0, src = serial) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const t = src().slice(from);
    if (typeof re === "string" ? t.includes(re) : re.test(t)) return t;
    if (child && child.exitCode !== null) throw new Error(`QEMU exited while waiting for ${re}`);
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${re}\n${src().slice(-1500)}`);
}
async function key(name) { monitor.write(`sendkey ${name} 20\n`); await sleep(45); }
async function typeLine(text) {
  for (const ch of text) {
    if (KEYS.has(ch)) await key(KEYS.get(ch));
    else if (/[A-Z]/.test(ch)) await key(`shift-${ch.toLowerCase()}`);
    else if (/^[a-z0-9]$/.test(ch)) await key(ch);
    else throw new Error(`no key for ${ch}`);
  }
}
const typed = [];
async function cmd(text, seconds = 90) {
  typed.push(text);
  const from = serial().length;
  await typeLine(text);
  await key("ret");
  return await waitFor(/\r?\n[^\n]*FerrumOS:~\$/, seconds, from + text.length);
}
async function hmp(line, seconds = 300) {
  monBuf = "";
  monitor.write(line + "\n");
  const deadline = Date.now() + seconds * 1000;
  // The command echo comes back, then the next prompt once it finished.
  while (Date.now() < deadline) {
    const i = monBuf.indexOf(line);
    if (i >= 0 && monBuf.indexOf("(qemu)", i) >= 0) return monBuf;
    await sleep(200);
  }
  throw new Error(`monitor timeout: ${line}`);
}
async function boot() {
  const image = process.env.ORDER_TEST_IMAGE || path.join(repo, "target", "bootimage-ferrumos-ktest.bin");
  const qemu = process.env.QEMU || "C:\\Program Files\\qemu\\qemu-system-x86_64.exe";
  const port = 46000 + Math.floor(Math.random() * 1000);
  for (const f of [com1Log, com2Log, com3Log]) fs.rmSync(f, { force: true });
  const args = (accel, cpu) => [
    "-accel", accel, "-cpu", cpu, "-m", `${MEM_MB}M`,
    "-drive", `format=raw,file=${image}`,
    "-monitor", `tcp:127.0.0.1:${port},server,nowait`,
    "-serial", `file:${com1Log}`, "-serial", `file:${com2Log}`, "-serial", `file:${com3Log}`,
    "-netdev", "user,id=net0", "-device", "rtl8139,netdev=net0", "-device", "intel-hda", "-device", "hda-duplex",
    "-display", "none", "-no-reboot",
  ];
  child = spawn(qemu, args("whpx,kernel-irqchip=off", "Haswell"), { windowsHide: true });
  await sleep(2500);
  if (child.exitCode !== null) { child = spawn(qemu, args("tcg", "max"), { windowsHide: true }); await sleep(1500); notes.push("TCG fallback"); }
  for (let i = 0; i < 80 && !monitor; i++) {
    try {
      monitor = await new Promise((res, rej) => { const s = net.createConnection({ host: "127.0.0.1", port }, () => res(s)); s.once("error", rej); });
    } catch { await sleep(250); }
  }
  if (!monitor) throw new Error("no monitor");
  monitor.setEncoding("latin1");
  monitor.on("data", (d) => { monBuf += d; if (monBuf.length > 1e6) monBuf = monBuf.slice(-1e5); });
  await waitFor("FerrumOS:~$", 300);
}

// ---- Ed25519 helpers -----------------------------------------------------
const pkcs8 = Buffer.from("302e020100300506032b657004220420", "hex");
const derivePub = (seed) => { try { return crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([pkcs8, seed]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(12); } catch { return null; } };
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const leToBig = (b) => { let x = 0n; for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]); return x; };
const bigToLe32 = (x) => { const o = Buffer.alloc(32); for (let i = 0; i < 32; i++) { o[i] = Number(x & 0xffn); x >>= 8n; } return o; };

function derivedPatterns(seed, messages) {
  const h = crypto.createHash("sha512").update(seed).digest();
  const lower = Buffer.from(h.subarray(0, 32));
  const clamped = Buffer.from(lower); clamped[0] &= 248; clamped[31] &= 127; clamped[31] |= 64;
  const prefix = Buffer.from(h.subarray(32));
  const pats = [
    ["seed", seed], ["sha512(seed)", h], ["scalar_bytes_unclamped", lower], ["scalar_clamped", clamped],
    ["scalar_mod_l", bigToLe32(leToBig(clamped) % L)], ["hash_prefix", prefix],
  ];
  messages.forEach((m, i) => {
    const r = crypto.createHash("sha512").update(Buffer.concat([prefix, Buffer.from(m, "latin1")])).digest();
    pats.push([`nonce_wide_${i}`, r], [`nonce_r_${i}`, bigToLe32(leToBig(r) % L)]);
  });
  return pats;
}

function scanFile(file, patterns) {
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  const CH = 64 << 20, OV = 128;
  const buf = Buffer.alloc(CH + OV);
  const hits = new Map(patterns.map(([n]) => [n, []]));
  for (let pos = 0; pos < size; pos += CH) {
    const n = fs.readSync(fd, buf, 0, Math.min(CH + OV, size - pos), pos);
    const view = buf.subarray(0, n);
    for (const [name, pat] of patterns) {
      let i = view.indexOf(pat);
      while (i >= 0) {
        if (i < CH || pos + CH >= size) hits.get(name).push(pos + i);
        i = view.indexOf(pat, i + 1);
      }
    }
  }
  fs.closeSync(fd);
  return { size, hits };
}

function findSecret(file, pageOffset, pub) {
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  const w = Buffer.alloc(32);
  for (let page = 0; page + 4096 <= size; page += 4096) {
    fs.readSync(fd, w, 0, 32, page + pageOffset);
    if (w.every((b) => b === 0)) continue;
    const p = derivePub(w);
    if (p && p.equals(pub)) { fs.closeSync(fd); return { seed: Buffer.from(w), phys: page + pageOffset }; }
  }
  fs.closeSync(fd);
  return null;
}

// Scan one dump: find the secret at its page offset (from the probe line) by
// deriving the public key, then count every copy of the secret, its SHA-512
// halves, the scalar and the nonce r of every message the key signed so far.
let lastSeed = null;
function scanDump(file) {
  const g = com3();
  const bootLine = (g.match(/^\[ORDER\] boot [^\n]*/m) || [""])[0];
  const pub = Buffer.from((bootLine.match(/pub=([0-9a-f]{64})/) || [])[1] || "", "hex");
  const sv = (probeLine.match(/secret=0x([0-9a-f]+)/) || [])[1];
  const keyId = (bootLine.match(/boot_key_id=([0-9a-f]{64})/) || [])[1] || "";
  const messages = [];
  for (const m of g.matchAll(/^\[ORDER-SIGNED\] seq=\d+ method=\S+ path=\S+ query=(\S+)/gm)) messages.push(m[1].slice(0, m[1].lastIndexOf("&signature=")));
  for (const m of g.matchAll(/^\[ORDER-HEAD\] seq=(\d+) count=\d+ record_sha256=([0-9a-f]{64})/gm)) {
    const q = Number(m[1]);
    messages.push(`FERRUM-ORDER-HEAD-V1\nboot_key_id=${keyId}\nseq=${q}\ncount=${q + 1}\nrecord_sha256=${m[2]}\n`);
  }
  if (!sv || pub.length !== 32) return { error: "no probe line or boot line" };
  const found = findSecret(file, Number(BigInt("0x" + sv) & 0xfffn), pub);
  // After `order close` the static is zeroed: scan with the seed found in
  // the earlier dump of this boot.
  const seed = found ? found.seed : lastSeed;
  if (!seed) return { messages: messages.length, found: false, error: "no seed to scan for" };
  if (found) lastSeed = found.seed;
  const pats = derivedPatterns(seed, messages);
  pats.push(["public_key (control)", pub]);
  const sc = scanFile(file, pats);
  const extra = [...sc.hits.entries()].filter(([k, v]) => k !== "public_key (control)" && v.some((a) => !(found && k === "seed" && a === found.phys)));
  const seedAt = sc.hits.get("seed") || [];
  return { messages: messages.length, found: !!found, phys: found?.phys, seedCopies: seedAt.length, extra: extra.map(([k, v]) => `${k}x${v.length}`) };
}

// ---- run -----------------------------------------------------------------
const dumpFile = path.join(outDir, "mem.bin").replace(/\\/g, "/");
let probeLine = "";
let rvMainPid = 0, d4Pid = 0, ancPid = 0, parkPid = 0, cPid = 0;
const outs = {};
const scans = [];
// Pids only from the gate's own port (COM3), never from console text. Ring-3
// result lines are matched on the kernel's `[pid N] ` mark, which ring 3
// cannot print (its brackets are escaped); they are not anchored at line
// start because the shell's echo of a command being typed can precede them.
let com3Mark = 0;
async function T(text, seconds = 90) { com3Mark = com3().length; return cmd(text, seconds); }
const runPid = () => Number((com3().slice(com3Mark).split(/\r?\n/).filter((l) => /^\[ORDER\] run pid=\d+ /.test(l)).at(-1) || "").match(/^\[ORDER\] run pid=(\d+) /)?.[1] || 0);
async function timedKill(text) {
  typed.push(text);
  com3Mark = com3().length;
  const from = serial().length;
  await typeLine(text);
  const t = Date.now();
  await key("ret");
  const o = await waitFor(/^order: kill:[^\n]*\n/m, 180, from + text.length);
  const ms = Date.now() - t;
  await waitFor(/\r?\n[^\n]*FerrumOS:~\$/, 120, from + text.length);
  return { o, ms };
}
async function dumpAndScan(label) {
  probeLine = (com3().match(/^\[ORDER-PROBE\][^\n]*/gm) || [""]).at(-1);
  const free = fs.statfsSync ? Number(fs.statfsSync(outDir).bavail) * Number(fs.statfsSync(outDir).bsize) : 1e12;
  if (free < (MEM_MB + 512) * 1048576) { scans.push({ label, error: `disk: ${Math.round(free / 1048576)} MB free` }); return; }
  fs.rmSync(dumpFile, { force: true });
  await hmp(`pmemsave 0 0x${(MEM_MB * 1048576).toString(16)} "${dumpFile}"`, 600);
  scans.push({ label, result: scanDump(dumpFile) });
  fs.rmSync(dumpFile, { force: true });
}
try {
  await waitResources();
  await takeLock();
  // Checked again once the lock is ours, right before QEMU starts.
  const mb = await waitResources();
  notes.push(`free memory at boot ${mb} MB`);
  await boot();
  check("boot reaches the shell", true);
  await T("order allow BTCUSDT");
  await T("order session open rvmain pref=4400000 unit=15 q=45 v=198000000 k=600000000 s=180 collar=500 opr=1 mpr=2 thr=200");
  // A kill before any beacon was accepted: it still revokes; no cancel-all.
  await T("order run order-agent rv-probe");
  const p0 = runPid();
  const bad = B[0].sig.slice(0, 20) + (B[0].sig[20] === "0" ? "1" : "0") + B[0].sig.slice(21);
  outs.killNoBeacon = await T(`order kill ${p0} ${B[0].round} ${bad}`, 120);
  // H5: pids no `order run` started are refused.
  outs.killInit = await T(`order kill 1 ${B[0].round} ${B[0].sig}`);
  outs.endInit = await T("order end 1");
  outs.endShell = await T("order end 100");
  // The tree: pointer attacks, depth chain, breadth up to the per-grant bound.
  await T("order run order-agent rv-main");
  rvMainPid = runPid();
  await waitFor(/\[pid \d+\] RV-READY breadth/m, 300);
  await sleep(2000);
  await T(`order beacon ${B[3].round} ${B[3].sig}`);
  outs.account = await T("order account-check");
  await T("order head");
  const k1 = await timedKill(`order kill ${rvMainPid} ${B[4].round} ${B[4].sig}`);
  outs.kill = k1.o;
  outs.killMs = k1.ms;
  outs.statusAfterKill = await T("order status");
  await waitFor(/\[pid \d+\] RV-DONE main/m, 180);
  await sleep(8000);
  d4Pid = Number(((serial().match(/\[pid (\d+)\] RV depth=4/m) || [])[1]) || 0);
  outs.killExited = await T(`order kill ${d4Pid} ${B[5].round} ${B[5].sig}`, 120);
  // Caution flood (H2): no-op and real tightens as fast as allowed.
  await T("order run order-agent rv-probe");
  const probePid = runPid();
  await T("order session open rvflood pref=4400000 unit=15 q=45 v=198000000 k=600000000 s=180 collar=500 opr=1 mpr=2 thr=200");
  const base = await timedKill(`order kill ${probePid} ${B[6].round} ${B[6].sig}`);
  outs.baseKillMs = base.ms;
  await T("order run order-caution");
  cPid = runPid();
  await waitFor(/\[pid \d+\] RV-READY cflood/m, 60);
  await sleep(3000);
  const recA = (com3().match(/^\[ORDER-REC\]/gm) || []).length;
  await sleep(5000);
  const recB = (com3().match(/^\[ORDER-REC\]/gm) || []).length;
  outs.floodRecs = recB - recA;
  const fk = await timedKill(`order kill ${cPid} ${B[7].round} ${B[7].sig}`);
  outs.floodKillMs = fk.ms;
  await waitFor(/\[pid \d+\] RV-CFLOOD calls=/m, 120);
  // Ancestor charging (beacons 8 to 10).
  await T("order run order-agent rv-anc");
  ancPid = runPid();
  await waitFor(/\[pid \d+\] KT-READY anc-b/m, 180);
  await timedKill(`order kill ${ancPid} ${B[11].round} ${B[11].sig}`);
  // Parked signer (beacon 12), then the dumps.
  await T("order run order-agent rv-park");
  parkPid = runPid();
  await waitFor(/\[pid \d+\] KT-READY park/m, 120);
  await sleep(1500);
  await T("order probe-addresses");
  await sleep(500);
  await dumpAndScan("parked signer after call 71");
  await T("order close");
  await sleep(500);
  await dumpAndScan("after order close");
  await T("order status");
} catch (e) {
  check("run", false, String(e?.message || e).split("\n")[0]);
} finally {
  try { monitor?.destroy(); } catch {}
  try { child?.kill("SIGKILL"); } catch {}
  for (let i = 0; i < 50 && child && child.exitCode === null; i++) await sleep(100);
  releaseLock();
  fs.rmSync(dumpFile, { force: true });
}

// ---- analysis --------------------------------------------------------------
const c1 = serial();
const gateText = com3();
fs.writeFileSync(path.join(outDir, "typed.txt"), typed.join("\n") + "\n");
const rv = (label) => (c1.match(new RegExp(`\\[pid \\d+\\] RV ${label}[^\\r\\n]*`, "m")) || [""])[0];
const kt = (label) => (c1.match(new RegExp(`\\[pid \\d+\\] KT ${label} [^\\r\\n]*`, "m")) || [""])[0];
const kv = (line, k) => (line.match(new RegExp(`${k}=(-?\\w+)`)) || [])[1];
const recs = [];
for (const l of gateText.split(/\r?\n/)) if (l.startsWith("[ORDER-REC] ")) { try { recs.push(JSON.parse(l.slice(12))); } catch {} }
const bySeq = new Map(recs.map((r) => [r.seq, r]));
check("COM2 holds nothing of the order gate", !/ORDER/.test(com2()));

// Kill before any beacon was accepted.
{
  const o = outs.killNoBeacon || "";
  const rev = recs.find((r) => r.reason_code === "REVOKE" && /beacon=BEACON_INVALID/.test(r.detail));
  check("kill when no beacon was ever accepted: REVOKE at round 0, cancel-all #1 not signed, no panic",
    /^order: kill: REVOKE record \d+ at round 0 \(beacon=BEACON_INVALID\).*cancel-all #1: not signed: no beacon accepted/m.test(o) && rev && rev.round === 0 && !recs.some((r) => r.reason_code === "CANCEL_ALL" && r.seq === rev.seq + 1),
    (o.match(/^order: kill:[^\n]*/m) || [""])[0]);
}
check("H5: order kill and order end refuse a pid no order run started (init, a kernel task)",
  /^\[ORDER\] refused order kill reason=PID_UNKNOWN/m.test(outs.killInit || "") && /^\[ORDER\] refused order end reason=PID_UNKNOWN/m.test(outs.endInit || "") && /^\[ORDER\] refused order end reason=PID_UNKNOWN/m.test(outs.endShell || ""));

// Pointer attacks (review run 1).
for (const [label, wantRax] of [["p01-in-wraps", "-3"], ["p02-out-wraps", "-3"], ["p03-in-straddles-top", "-3"], ["p04-out-null-page", "-3"], ["p05-len-max", "-3"], ["p06-outlen-2047", "-3"], ["p07-out-straddles-top", "-3"], ["p08-out-kernel-half", "-3"]]) {
  const l = rv(label);
  const outOk = ["p02-out-wraps", "p04-out-null-page", "p06-outlen-2047", "p07-out-straddles-top", "p08-out-kernel-half"].includes(label) ? kv(l, "touched") === "false" : kv(l, "reason") === "20";
  check(`pointer attack ${label}: rax ${wantRax}, BAD_ARGUMENT or nothing written`, l && kv(l, "rax") === wantRax && outOk, l);
}
check("pointer attack p09: call 72 with a wrapping pointer is refused", kv(rv("p09-info-wraps"), "rax") === "-3", rv("p09-info-wraps"));
check("pointer attack p10: call 73 with a wrapping input pointer is BAD_ARGUMENT", kv(rv("p10-spawn-in-wraps"), "reason") === "20", rv("p10-spawn-in-wraps"));
check("input and output the same buffer: the kernel decodes its own copy and signs", kv(rv("p11-in-equals-out"), "reason") === "0", rv("p11-in-equals-out"));
check("grant depth: a depth-4 grant asking for a child is GRANT_DEPTH", kv(kt("rv-spawn-depth5"), "reason") === "52" && /\[pid \d+\] RV depth=4/m.test(c1), kt("rv-spawn-depth5"));
{
  const b = c1.match(/\[pid \d+\] RV-BREADTH granted=(\d+) last=(\d+)/m) || [];
  check("H4: one grant gets at most 4 call-73 children (1 depth child + 3), the 5th is SPAWN_FAILED with a record",
    b[1] === "3" && b[2] === "54" && recs.some((r) => r.reason_code === "SPAWN_FAILED" && r.pid === rvMainPid), b[0]);
}
// The tree kill.
const revokes = recs.filter((r) => r.reason_code === "REVOKE");
const treeRev = revokes.find((r) => r.detail.startsWith(`root=${rvMainPid};`));
const tree = new Set();
if (treeRev) {
  for (const k of ["pids", "exited"]) ((treeRev.detail.match(new RegExp(`${k}=([\\d,]*)`)) || [])[1] || "").split(",").filter(Boolean).forEach((p) => tree.add(Number(p)));
  let grew = true;
  while (grew) { grew = false; for (const r of bySeq.values()) if (r.reason_code === "GRANTED" && tree.has(r.parent_pid) && !tree.has(r.pid)) { tree.add(r.pid); grew = true; } }
}
const after = recs.filter((r) => treeRev && r.seq > treeRev.seq && r.decision === "signed" && tree.has(r.pid));
check("kill of a tree with live call-73 children: no SIGNED record by any tree member after REVOKE", !!treeRev && after.length === 0 && tree.size >= 7, `tree=${tree.size} after=${after.map((r) => r.seq).join(",")}`);
check("purge hook, direct: right after the kill `order status` shows no live grant",
  /^order status: next_record_seq=\d+ .* live_grants=0 /m.test(outs.statusAfterKill || ""), ((outs.statusAfterKill || "").match(/^order status: next_record_seq[^\n]*/m) || [""])[0]);
{
  const a = [...c1.matchAll(/^\[AUDIT\] CapabilityRevoked: revoke-tree root=(\d+) token=cap:order:sign .* purged=(\d+)\r?$/gm)].find((m) => Number(m[1]) === rvMainPid);
  check("purge hook, direct: the kill's audit line counts every live grant of the tree as purged (>= 7)", a && Number(a[2]) >= 7, a ? a[0].slice(0, 200) : "none");
}
const sleepEnds = [...c1.matchAll(/\[pid \d+\] RV-SLEEP-END reason=(\d+)/gm)].map((m) => m[1]);
check("every live child after the kill: its call is CAPABILITY_MISSING", sleepEnds.length >= 3 && sleepEnds.every((r) => r === "10"), `n=${sleepEnds.length}`);
check("kill latency (no flood): Enter to result under 1,000 ms", outs.killMs < 1000 && outs.baseKillMs < 1000, `tree=${outs.killMs} ms base=${outs.baseKillMs} ms`);
check("kill of an exited pid (depth-4 grant): REVOKE and cancel-all, no panic", /^order: kill: REVOKE record \d+.*cancel-all #1: signed/m.test(outs.killExited || ""), (outs.killExited || "").match(/^order: kill:[^\n]*/m)?.[0]);
// H2 flood.
{
  const fl = (c1.match(/\[pid \d+\] RV-CFLOOD calls=\d+ applied=\d+ last_reason=\d+/m) || [""])[0];
  notes.push(`cflood: ${fl}; records in 5 s ${outs.floodRecs}; kill ${outs.floodKillMs} ms (base ${outs.baseKillMs} ms)`);
  check("H2: a caution process flooding call 74 writes at most 8 records per round (none in 5 s once capped)", (outs.floodRecs ?? 1e9) <= 8 && / last_reason=10/.test(fl), `records_in_5s=${outs.floodRecs} ${fl}`);
  check("H2: the kill during the call-74 flood answers under 1,000 ms", (outs.floodKillMs ?? 1e9) < 1000, `ms=${outs.floodKillMs}`);
  // Design revision 6 (5.6a, J Q53 a): call-74 calls refused past the cap are
  // counted, and the pid's next record (a later round) carries suppressed=<n>.
  const tagged = recs.filter((r) => r.pid === cPid && /(^|;)suppressed=[1-9]\d*/.test(r.detail || ""));
  check("revision 6: call-74 refusals past the cap are counted in the caution pid's suppressed=<n>",
    tagged.length > 0, tagged.slice(0, 2).map((r) => `seq ${r.seq} ${r.reason_code} ${(r.detail.match(/suppressed=\d+/) || [""])[0]}`).join(" | ") || "no tagged record");
}
// Ancestor charging.
check("ancestor charging: the middle grant's budget binds its two children together (third buy POLICY_CAPITAL)",
  kv(kt("e-anc-a-buy"), "reason") === "0" && kv(kt("e-anc-b-buy"), "reason") === "0" && kv(kt("e-anc-b-third"), "reason") === "46",
  [kt("e-anc-a-buy"), kt("e-anc-b-buy"), kt("e-anc-b-third")].map((l) => l.replace(/\[pid \d+\] /, "").slice(0, 60)).join(" | "));
// Memory scans.
for (const sc of scans) notes.push(`scan ${sc.label}: ${JSON.stringify(sc.result || sc.error)}`);
{
  const s1 = scans.find((x) => x.label.startsWith("parked"));
  check("memory scan positive control: the secret is found at its static in the dump (signer parked after call 71)", s1?.result?.found === true, JSON.stringify(s1));
  check("stack wipe: with the signer parked right after call 71, no SHA-512 half, scalar or nonce r of any signed message is in guest memory; the secret only in its static",
    s1?.result?.found === true && s1.result.extra.length === 0 && kv(kt("e-park-buy"), "reason") === "0", JSON.stringify(s1?.result?.extra));
  const s2 = scans.find((x) => x.label.startsWith("after order close"));
  check("after order close: no copy of the secret or of anything derived from it", s2?.result && s2.result.found === false && Array.isArray(s2.result.extra) && s2.result.extra.length === 0, JSON.stringify(s2));
}
const fault = (c1.match(/^.*(panicked at|KERNEL PANIC|PAGE FAULT|General Protection|DOUBLE FAULT|KT-PANIC).*$/m) || [""])[0];
check("no kernel panic or fault", !fault, fault.trim());
fs.writeFileSync(path.join(outDir, "results.txt"), [...results, "", ...notes].join("\n") + "\n");
for (const r of results) console.log(r);
for (const n of notes) console.log(`NOTE\t${n}`);
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exitCode = failed ? 1 : 0;
