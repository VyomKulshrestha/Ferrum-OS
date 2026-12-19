// Order gate operator line on COM4 (design 9.4, engineer E). One boot of the
// TEST image (target/bootimage-ferrumos-ktest.bin) with four serial ports:
// COM1, COM2 (ledger), COM3 (order) to files, COM4 as a TCP server this
// script connects to. Checks:
//   - an `order` line sent on COM4 runs and is echoed once on COM1;
//   - a line that does not start with `order ` is refused and does not run;
//   - a line sent while the session is not root is refused;
//   - an over-long line, a line with control or non-ASCII bytes, and a long
//     burst with no line end are refused and leave the shell working;
//   - a kill sent on COM4 writes the same records as a typed kill (REVOKE,
//     then CANCEL_ALL why=kill1 with a signed line), and the time from the
//     last byte sent to the REVOKE record on COM3 is measured (and, for
//     comparison, from Enter for a typed kill).
// No network. Takes the shared QEMU lock; memory and AC checked after it.
//   node scripts/verify_order_operator_line.mjs
import { execSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootShell, sleep } from "./lib/qemu_shell.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCKS = "C:/Users/marcu/Videos/og-locks";
const LOCK = `${LOCKS}/qemu.lock`;
const OWNER = process.env.OG_LOCK_OWNER || "og/kernel";
const outDir = path.join(repo, "target", "verify-order-operator-line");
fs.mkdirSync(outDir, { recursive: true });
const com2Log = path.join(outDir, "com2.log");
const com3Log = path.join(outDir, "com3.log");
const IMAGE = process.env.ORDER_TEST_IMAGE || path.join(repo, "target", "bootimage-ferrumos-ktest.bin");
const results = [];
const notes = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + String(detail).slice(0, 300) : ""}`);
const readFile = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const com3 = () => readFile(com3Log);

const B = [];
for (const l of fs.readFileSync(path.join(repo, "src", "beacon", "fixture.txt"), "utf8").split(/\r?\n/)) {
  const f = l.split(" ");
  if (f[0] === "case" && f[5] === "published") B.push({ round: f[2], sig: f[3] });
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
function qemuRunning() {
  try { return /qemu-system-x86_64/i.test(execSync('tasklist /FI "IMAGENAME eq qemu-system-x86_64.exe"', { encoding: "utf8" })); } catch { return true; }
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

let shell, sock;
const com4Port = 47000 + Math.floor(Math.random() * 1000);
async function typeLine(text) {
  for (const ch of text) {
    if (/[A-Z]/.test(ch)) await shell.key(`shift-${ch.toLowerCase()}`);
    else await shell.type(ch);
  }
}
async function typed(text, seconds = 60) {
  const from = shell.serial().length;
  await typeLine(text);
  await shell.key("ret");
  return shell.waitFor(/\r?\n[^\n]*FerrumOS:~\$/, seconds, from + text.length);
}
// Send a line on COM4 and wait for the next prompt after it; returns the COM1
// text since the send and the time the last byte left.
async function sendLine(bytes, seconds = 60) {
  const from = shell.serial().length;
  await new Promise((res) => sock.write(bytes, res));
  const sent = Date.now();
  const out = await shell.waitFor(/(\[OPERATOR\][^\n]*\n|\[ORDER\] refused operator-line[^\n]*\n)[\s\S]*FerrumOS:~\$/, seconds, from);
  return { out, sent };
}
const runPidSince = (mark) => Number((com3().slice(mark).split(/\r?\n/).filter((l) => /^\[ORDER\] run pid=\d+ /.test(l)).at(-1) || "").match(/^\[ORDER\] run pid=(\d+) /)?.[1] || 0);
async function waitCom3(re, seconds, from) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const t = com3().slice(from);
    const m = t.match(re);
    if (m) return { m, t: Date.now() };
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${re} on COM3`);
}

const out = {};
try {
  await waitResources();
  await takeLock();
  const mb = await waitResources();
  notes.push(`free memory at boot ${mb} MB`);
  for (const f of [com2Log, com3Log]) fs.rmSync(f, { force: true });
  shell = await bootShell(repo, "verify-order-operator-line.log", {
    image: IMAGE,
    serialFiles: [com2Log, com3Log],
    extraArgs: ["-serial", `tcp:127.0.0.1:${com4Port},server,nowait`],
  });
  sock = await new Promise((res, rej) => { const s = net.createConnection({ host: "127.0.0.1", port: com4Port }, () => res(s)); s.once("error", rej); });
  await sleep(500);
  out.status = await sendLine("order status\n");
  out.notOrder = await sendLine("help\n");
  await typed("session guest");
  out.notRoot = await sendLine("order status\n");
  await typed("session root");
  out.tooLong = await sendLine("order status " + "a".repeat(5000) + "\n");
  out.malformed = await sendLine(Buffer.concat([Buffer.from("order status "), Buffer.from([0x00, 0xff, 0x1b, 0x5b, 0x41]), Buffer.from("\n")]));
  out.burst = await sendLine("x".repeat(100000) + "\n", 120);
  out.after = await sendLine("order status\n");
  // A kill sent on COM4 and one typed, on two idle agents.
  await sendLine("order allow BTCUSDT\n");
  await sendLine("order session open opline pref=4400000 unit=15 q=45 v=198000000 k=600000000 s=180 collar=500 opr=1 mpr=2 thr=200\n");
  let mark = com3().length;
  await sendLine("order run order-agent kt-idle\n");
  const p1 = runPidSince(mark);
  await shell.waitFor(/\[pid \d+\] KT-READY idle/, 60, 0);
  mark = com3().length;
  const k1 = await sendLine(`order kill ${p1} ${B[5].round} ${B[5].sig}\n`, 120);
  const r1 = await waitCom3(/^\[ORDER-REC\] \{[^\n]*"reason_code":"REVOKE"[^\n]*\n/m, 30, mark);
  out.killLine = k1.out;
  out.lineToRevokeMs = r1.t - k1.sent;
  await sleep(1500); // let the CANCEL_ALL and signed lines reach the file
  out.lineCom3 = com3().slice(mark);
  mark = com3().length;
  await typed("order run order-agent kt-idle");
  const p2 = runPidSince(mark);
  await shell.waitFor(new RegExp(`\\[pid ${p2}\\] KT-READY idle`), 60, 0);
  mark = com3().length;
  const text = `order kill ${p2} ${B[6].round} ${B[6].sig}`;
  const from = shell.serial().length;
  await typeLine(text);
  const tEnter = Date.now();
  await shell.key("ret");
  const r2 = await waitCom3(/^\[ORDER-REC\] \{[^\n]*"reason_code":"REVOKE"[^\n]*\n/m, 30, mark);
  out.typedToRevokeMs = r2.t - tEnter;
  await shell.waitFor(/\r?\n[^\n]*FerrumOS:~\$/, 60, from + text.length);
  await sleep(1500);
  out.typedCom3 = com3().slice(mark);
  out.p1 = p1;
  out.p2 = p2;
} catch (e) {
  check("run", false, String(e?.message || e).split("\n")[0]);
} finally {
  try { sock?.destroy(); } catch {}
  shell?.close();
  for (let i = 0; i < 50 && shell && !shell.exited; i++) await sleep(100);
  releaseLock();
}

const c1 = shell ? shell.serial() : "";
fs.writeFileSync(path.join(outDir, "com1.log"), c1);
const has = (o, re) => re.test(o?.out || "");
check("an order line on COM4 runs and is echoed once on COM1",
  has(out.status, /^\[OPERATOR\] order status\r?$/m) && has(out.status, /^order status: service=open/m) && (c1.match(/^\[OPERATOR\] order status\r?$/gm) || []).length === 2,
  (out.status?.out || "").split(/\r?\n/).slice(0, 3).join(" | "));
check("a line that does not start with `order ` is refused (NOT_ORDER) and does not run",
  has(out.notOrder, /^\[ORDER\] refused operator-line reason=NOT_ORDER/m) && !has(out.notOrder, /FerrumOS Shell Commands/));
check("a line sent while the session is not root is refused (NOT_ROOT)",
  has(out.notRoot, /^\[ORDER\] refused operator-line reason=NOT_ROOT/m) && !has(out.notRoot, /^order status: service/m));
check("an over-long line is refused (TOO_LONG)", has(out.tooLong, /^\[ORDER\] refused operator-line reason=TOO_LONG/m) && !has(out.tooLong, /^order status: service/m));
check("a line with control or non-ASCII bytes is refused (MALFORMED)", has(out.malformed, /^\[ORDER\] refused operator-line reason=MALFORMED/m));
check("a 100,000-byte burst with no line end is refused and the shell still answers the next line",
  has(out.burst, /^\[ORDER\] refused operator-line reason=TOO_LONG/m) && has(out.after, /^order status: service=open/m));
{
  // Design revision 6 (9.4): every operator-line refusal is also on COM3.
  const c3 = com3();
  const n = (why) => (c3.match(new RegExp(`^\\[ORDER\\] refused operator-line reason=${why}\\r?$`, "gm")) || []).length;
  check("operator-line refusals are printed on COM3 (NOT_ORDER, NOT_ROOT, TOO_LONG x2, MALFORMED)",
    n("NOT_ORDER") === 1 && n("NOT_ROOT") === 1 && n("TOO_LONG") === 2 && n("MALFORMED") === 1,
    `NOT_ORDER=${n("NOT_ORDER")} NOT_ROOT=${n("NOT_ROOT")} TOO_LONG=${n("TOO_LONG")} MALFORMED=${n("MALFORMED")}`);
}
const recs = (t) => (t || "").split(/\r?\n/).filter((l) => l.startsWith("[ORDER-REC] ")).flatMap((l) => { try { return [JSON.parse(l.slice(12))]; } catch { return []; } });
{
  // The kill's own two records (the agent's later refusals follow them).
  const a = recs(out.lineCom3).slice(0, 2), b = recs(out.typedCom3).slice(0, 2);
  const shape = (rs) => rs.map((r) => `${r.reason_code}:${r.kind}:${r.decision}:${r.reason_code === "CANCEL_ALL" ? r.detail : (r.detail.match(/^[a-z_]+=/) || [""])[0]}`).join(",");
  const sA = shape(a), sB = shape(b);
  const ra = a.find((r) => r.reason_code === "REVOKE");
  check("a kill sent on COM4 writes the same records as a typed kill (REVOKE, CANCEL_ALL why=kill1, signed line)",
    sA === sB && sA === "REVOKE:revoke:operator:root=,CANCEL_ALL:cancel_all:signed:why=kill1" && ra && ra.detail.startsWith(`root=${out.p1};pids=${out.p1};`) && /beacon=ok/.test(ra.detail) &&
    /^\[ORDER-SIGNED\] seq=\d+ method=DELETE path=\/api\/v3\/openOrders /m.test(out.lineCom3 || ""), `line=${sA} typed=${sB}`);
  check("the agent killed over COM4 is refused afterwards", new RegExp(`\\[pid ${out.p1}\\] KT i01-sign-after-kill call=71 exp=10 rax=-2 reason=10`).test(c1));
}
notes.push(`kill over COM4: last byte sent to REVOKE record on COM3 ${out.lineToRevokeMs} ms; typed kill: Enter to REVOKE ${out.typedToRevokeMs} ms (typing itself not counted)`);
check("kill over COM4: last byte to REVOKE record under 1,000 ms", out.lineToRevokeMs < 1000, `${out.lineToRevokeMs} ms`);
check("COM2 holds nothing of the order gate", !/ORDER|OPERATOR/.test(readFile(com2Log)));
const fault = (c1.match(/^.*(panicked at|KERNEL PANIC|PAGE FAULT|General Protection|DOUBLE FAULT).*$/m) || [""])[0];
check("no kernel panic or fault", !fault, fault.trim());
fs.writeFileSync(path.join(outDir, "results.txt"), [...results, "", ...notes].join("\n") + "\n");
for (const r of results) console.log(r);
for (const n of notes) console.log(`NOTE\t${n}`);
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exitCode = failed ? 1 : 0;
