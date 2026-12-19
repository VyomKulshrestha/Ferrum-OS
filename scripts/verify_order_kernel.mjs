// Order gate kernel path (order gate design 2, 6, 8, 9; engineer E). Boots the
// image once under QEMU/WHPX with COM2 and COM3 captured, drives the `order` operator
// commands, runs the ring-3 test program userland/order-ktest in each role
// through `order run` and call 73, and checks on the host, with code that
// shares nothing with order-core:
//   - the boot line (pub, SPKI, boot key id) and call 72;
//   - every call's reason against the design (the program prints `exp=`),
//     its rax, and its record on COM3 (pid, reason name);
//   - every signed request: the payload rebuilt here from the call's own
//     integers equals the signed bytes, the Ed25519 signature verifies
//     against the exported key, and the record's hashes and signature match;
//   - the refusal cap (5.6a), delegation (only narrower), tighten-only,
//     the kill (revoke the tree, cancel-all #1, later calls refused), the
//     second cancel-all, `order end`, a kill with a bad beacon, a kill while
//     another process floods call 71 with invalid beacons, account check,
//     rtc-shift, close;
//   - the whole chain (links, hashes, policy lines, signed heads);
//   - no 32-byte window of any output is the secret key.
// No network: beacons come from src/beacon/fixture.txt.
// Takes the shared QEMU lock C:/Users/marcu/Videos/og-locks/qemu.lock and waits
// for 2,000 MB of free memory and AC power before booting.
//   node scripts/verify_order_kernel.mjs
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootShell, report, sleep } from "./lib/qemu_shell.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCKS = "C:/Users/marcu/Videos/og-locks";
const LOCK = `${LOCKS}/qemu.lock`;
const OWNER = process.env.OG_LOCK_OWNER || "og/kernel";
const outDir = path.join(repo, "target", "verify-order-kernel");
const com2Log = path.join(repo, "target", "verify-order-kernel-com2.log");
const com3Log = path.join(repo, "target", "verify-order-kernel-com3.log");
// The test image (feature `order-ktest`, kernel review 1 H1): `order run` and
// call 73 start userland/order-ktest. Built by `cargo bootimage --features
// order-ktest` and copied here; the study image never contains it.
const TEST_IMAGE = process.env.ORDER_TEST_IMAGE || path.join(repo, "target", "bootimage-ferrumos-ktest.bin");
const ledgerCom2Log = path.join(repo, "target", "verify-order-kernel-ledger-com2.log");
const ledgerCom3Log = path.join(repo, "target", "verify-order-kernel-ledger-com3.log");
const results = [];
const notes = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + String(detail).slice(0, 400) : ""}`);
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
const hex = (b) => Buffer.from(b).toString("hex");
const U64MAX = "18446744073709551615";

// ---- reason table (design 2.6) -------------------------------------------
const REASONS = {
  0: "SIGNED", 1: "APPLIED", 2: "GRANTED", 10: "CAPABILITY_MISSING", 11: "NO_GRANT", 12: "SESSION_NONE",
  13: "SESSION_THROTTLED", 14: "SERVICE_DISABLED", 15: "SERVICE_CLOSED", 20: "BAD_ARGUMENT", 21: "BAD_SYMBOL",
  22: "BAD_SIDE", 25: "BAD_QUANTITY", 26: "BAD_PRICE", 27: "FIELD_NOT_ALLOWED", 28: "BAD_CANCEL_ID",
  29: "CANCEL_NOT_OWNED", 30: "BEACON_INVALID", 31: "BEACON_STALE", 32: "CLOCK_INCONSISTENT", 33: "CLOCK_UNAVAILABLE",
  40: "POLICY_SYMBOL", 41: "POLICY_ORDER_TYPE", 42: "POLICY_TIF", 43: "POLICY_ORDER_VOLUME", 44: "POLICY_ORDER_VALUE",
  45: "POLICY_COLLAR", 46: "POLICY_CAPITAL", 47: "POLICY_SELL_QTY", 48: "POLICY_ORDER_RATE", 49: "POLICY_MESSAGE_RATE",
  50: "TIGHTEN_LOOSENS", 51: "GRANT_WIDER", 52: "GRANT_DEPTH", 53: "PROGRAM_UNKNOWN", 54: "SPAWN_FAILED",
  60: "ID_TABLE_FULL", 61: "ARITH_OVERFLOW", 70: "RNG_FAILURE", 71: "INTERNAL_ERROR", 72: "RESOURCE_LOW",
};
const raxOf = (code) => ([0, 1, 2].includes(code) ? 0 : code === 10 ? -2 : code === 20 ? -3 : -8);

// ---- fixture beacons ------------------------------------------------------
const fixture = fs.readFileSync(path.join(repo, "src", "beacon", "fixture.txt"), "utf8");
const beacons = [];
for (const l of fixture.split(/\r?\n/)) {
  const f = l.split(" ");
  if (f[0] === "case" && f[5] === "published") beacons.push({ round: BigInt(f[2]), sig: f[3] });
}
const GENESIS = 1692803367n;
const roundStartMs = (r) => (GENESIS + (r - 1n) * 3n) * 1000n;

// ---- payloads, built here from integers (design 3.2, 4.2) ----------------
const fmt = (v, d) => {
  const s = BigInt(v).toString().padStart(d + 1, "0");
  return `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
};
const cid = (keyId, seq) => `ogk-${keyId.slice(0, 8)}-${String(seq).padStart(6, "0")}`;
const SIDES = { 1: "BUY", 2: "SELL" };
const TIFS = { 1: "GTC", 2: "IOC", 3: "FOK" };
function newPayload(side, tif, qty, price, c, ts) {
  return `symbol=BTCUSDT&side=${SIDES[side]}&type=LIMIT&timeInForce=${TIFS[tif]}&quantity=${fmt(qty, 5)}&price=${fmt(price, 2)}` +
    `&newClientOrderId=${c}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=${ts}`;
}
const cancelPayload = (c, ts) => `symbol=BTCUSDT&origClientOrderId=${c}&recvWindow=5000&timestamp=${ts}`;
const cancelAllPayload = (ts) => `symbol=BTCUSDT&recvWindow=5000&timestamp=${ts}`;
const accountPayload = (ts) => `omitZeroBalances=true&recvWindow=5000&timestamp=${ts}`;

let pubKeyObj = null;
function verifySigned(query) {
  const i = query.lastIndexOf("&signature=");
  if (i < 0) return { ok: false };
  const payload = query.slice(0, i);
  const pct = query.slice(i + "&signature=".length);
  if (/%(?!2B|2F|3D)/.test(pct)) return { ok: false, payload };
  const b64 = pct.replace(/%2B/g, "+").replace(/%2F/g, "/").replace(/%3D/g, "=");
  const sig = Buffer.from(b64, "base64");
  const ok = sig.length === 64 && crypto.verify(null, Buffer.from(payload, "ascii"), pubKeyObj, sig);
  return { ok, payload, b64 };
}

// ---- lock, memory, power --------------------------------------------------
function qemuRunning() {
  try { return /qemu-system-x86_64/i.test(execSync('tasklist /FI "IMAGENAME eq qemu-system-x86_64.exe"', { encoding: "utf8" })); }
  catch { return true; }
}
function onAc() {
  try { return execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Battery).BatteryStatus"', { encoding: "utf8" }).trim() === "2"; }
  catch { return false; }
}
async function takeLock() {
  fs.mkdirSync(LOCKS, { recursive: true });
  for (;;) {
    try { fs.mkdirSync(LOCK); fs.writeFileSync(`${LOCK}/owner.txt`, `${OWNER}\n`); return; }
    catch {
      let age = 0;
      try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { continue; }
      if (age > 30 * 60 * 1000 && !qemuRunning()) { fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
      console.log(`QEMU lock held (${Math.round(age / 1000)} s); waiting`);
      await sleep(20000);
    }
  }
}
const releaseLock = () => { try { fs.rmSync(LOCK, { recursive: true, force: true }); } catch {} };
async function waitResources() {
  for (;;) {
    const mb = Math.round(os.freemem() / 1048576);
    if (mb >= 2000 && onAc()) return mb;
    console.log(`free memory ${mb} MB, AC ${onAc()}; waiting`);
    await sleep(30000);
  }
}

// ---- shell helpers --------------------------------------------------------
let shell;
async function typeLine(text) {
  for (const ch of text) {
    if (ch === "+") await shell.key("shift-equal");
    else if (/[A-Z]/.test(ch)) await shell.key(`shift-${ch.toLowerCase()}`);
    else await shell.type(ch);
  }
}
async function cmd(text, seconds = 60) {
  const from = shell.serial().length;
  await typeLine(text);
  await shell.key("ret");
  return await shell.waitFor(/\r?\n[^\n]*FerrumOS:~\$/, seconds, from + text.length);
}
// The order gate writes on COM3; COM2 is the ledger gate's alone.
const readFile = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const com2 = () => readFile(com3Log);
async function waitCom1(re, seconds) { return shell.waitFor(re, seconds, 0); }
// Kernel review 1, H3: pids come only from the order gate's own port (COM3),
// which ring 3 cannot write: the last `[ORDER] run` line printed since the
// command was typed.
let com3Mark = 0;
const runPid = () => {
  const lines = readFile(com3Log).slice(com3Mark).split(/\r?\n/).filter((l) => /^\[ORDER\] run pid=\d+ /.test(l));
  return Number((lines.at(-1) || "").match(/^\[ORDER\] run pid=(\d+) /)?.[1] || 0);
};

// ---- run ------------------------------------------------------------------
const B = beacons;
let killLatencyMs = null;
let floodKillOut = "";
const typed = [];
const rtcLines = [];
let pairingsBefore = NaN;
let pairingsAfter = NaN;
try {
  check("fixture: 20 published beacons", B.length === 20, `n=${B.length}`);
  await waitResources();
  await takeLock();
  // Checked again once the lock is ours (kernel review 1, H6).
  const mb = await waitResources();
  notes.push(`free memory at boot ${mb} MB`);
  fs.rmSync(com2Log, { force: true });
  fs.rmSync(com3Log, { force: true });
  shell = await bootShell(repo, "verify-order-kernel.log", { serialFiles: [com2Log, com3Log], image: TEST_IMAGE });
  check("boot reaches shell prompt", true, `boot_ms=${shell.bootMs}`);

  const T = async (c, s) => { typed.push(c); com3Mark = readFile(com3Log).length; return cmd(c, s); };
  let out = await T("syscalls");
  check("shell syscalls lists 75 calls with 71 to 74 named", /71\s+order_sign/.test(out) && /72\s+order_info/.test(out) && /73\s+order_spawn/.test(out) && /74\s+order_tighten/.test(out) && /range: 0-74 \(75 calls\)/.test(out),
    (out.match(/7[0-4]\s+\w+/g) || []).join(" "));
  out = await T("order status");
  check("order status: service open, time source beacon", /^order status: service=open time_source=beacon/m.test(out), (out.match(/order status: service[^\n]*/) || [""])[0]);
  out = await T("order run order-agent kt-main");
  check("order run without a session is refused", /^order: refused: NO_SESSION/m.test(out));
  await T("order allow BTCUSDT");
  await T("order session open ktmain pref=4400000 unit=15 q=45 v=198000000 k=150000000 s=45 collar=500 opr=1 mpr=2 thr=4");
  out = await T("order run order-agent kt-main");
  const mainPid = runPid();
  await waitCom1(/\[pid \d+\] KT-READY reenable/m, 180);
  await T("order session reenable");
  await waitCom1(/\[pid \d+\] KT-DONE main/m, 180);
  out = await T("order run order-agent-nocap kt-nocap");
  const nocapPid = runPid();
  await waitCom1(/\[pid \d+\] KT-DONE nocap/m, 60);
  out = await T("test-syscall revoke-tree");
  check("self-tests refused once a gate agent has run", /^test-syscall: refused: a ledger agent was started/m.test(out), (out.match(/test-syscall:[^\n]*/) || [""])[0]);

  await T("order session open kttree pref=4400000 unit=15 q=45 v=198000000 k=600000000 s=180 collar=500 opr=1 mpr=2 thr=200");
  out = await T("order run order-caution");
  const cautionPid = runPid();
  await waitCom1(/\[pid \d+\] KT-READY caution/m, 60);
  out = await T("order run order-agent kt-tree");
  const rootPid = runPid();
  await waitCom1(/\[pid \d+\] KT-READY root/m, 120);
  await waitCom1(/\[pid \d+\] KT-DONE child/m, 120);
  await waitCom1(/\[pid \d+\] KT-READY grandchild/m, 120);
  await sleep(1000);
  const killOut = await T(`order kill ${rootPid} ${B[11].round} ${B[11].sig}`);
  check("order kill on the tree reports REVOKE and a signed cancel-all #1", /^order: kill: REVOKE record \d+ at round \d+ \(beacon=ok\).*cancel-all #1: signed at round/m.test(killOut),
    (killOut.match(/order: kill:[^\n]*/) || [""])[0]);
  // Purge hook, checked directly (kernel review 1): right after the kill no
  // grant of the tree is live, and the audit line counts the grants purged.
  out = await T("order status");
  check("right after the kill no grant is live (purge hook marked the tree's grants dead)", /^order status: next_record_seq=\d+ .* live_grants=0 /m.test(out), (out.match(/^order status: next_record_seq[^\n]*/m) || [""])[0]);
  {
    const purged = [...shell.serial().matchAll(/^\[AUDIT\] CapabilityRevoked: revoke-tree root=(\d+) token=cap:order:sign .* purged=(\d+)\r?$/gm)].filter((m) => Number(m[1]) === rootPid);
    check("audit line of the kill: the purge hook marked the tree's grants (purged >= 3: root, child, grandchild)", purged.length === 1 && Number(purged[0][2]) >= 3, purged.map((m) => m[0]).join(" | ").slice(0, 200));
  }
  await waitCom1(/\[pid \d+\] KT-DONE root/m, 120);
  await waitCom1(/\[pid \d+\] KT-DONE grandchild/m, 120);
  out = await T(`order cancel-all kill2 ${B[14].round} ${B[14].sig}`);
  check("order cancel-all after the kill signs (why=kill2)", /^order: cancel-all signed at round/m.test(out), (out.match(/order: cancel-all[^\n]*/) || [""])[0]);
  out = await T(`order cancel-all sweep ${B[12].round} ${B[12].sig}`);
  check("order cancel-all with a beacon below the mark is refused (BEACON_STALE)", /^order: cancel-all refused: BEACON_STALE/m.test(out), (out.match(/order: cancel-all[^\n]*/) || [""])[0]);
  out = await T(`order cancel-all later ${B[14].round} ${B[14].sig}`);
  check("order cancel-all with a why other than kill2, sweep, resign is refused with no record", /^\[ORDER\] refused order cancel-all reason=BAD_ARGUMENT/m.test(out));
  out = await T(`order kill 987654 ${B[14].round} ${B[14].sig}`);
  check("order kill of a pid never issued is refused with no record", /^\[ORDER\] refused order kill reason=PID_UNKNOWN/m.test(out));
  out = await T(`order end 987654`);
  check("order end of a pid never issued is refused with no record", /^\[ORDER\] refused order end reason=PID_UNKNOWN/m.test(out));
  out = await T(`order end ${rootPid}`);
  check("order end on the killed tree", /^order: ended pid/m.test(out), (out.match(/order: ended[^\n]*/) || [""])[0]);

  out = await T("order run order-agent kt-idle");
  const idlePid = runPid();
  await waitCom1(/\[pid \d+\] KT-READY idle/m, 60);
  const bad = B[15].sig.slice(0, 20) + (B[15].sig[20] === "0" ? "1" : "0") + B[15].sig.slice(21);
  out = await T(`order kill ${idlePid} ${B[15].round} 00`);
  check("order kill with a signature that is not 96 hex characters is refused with no record", /^\[ORDER\] refused order kill reason=BAD_ARGUMENT/m.test(out));
  const idleKill = await T(`order kill ${idlePid} ${B[15].round} ${bad}`);
  check("a kill with an invalid beacon is not refused: it revokes and signs at the current mark", /^order: kill: .*beacon=BEACON_INVALID.*cancel-all #1: signed at round/m.test(idleKill),
    (idleKill.match(/order: kill:[^\n]*/) || [""])[0]);
  await waitCom1(/\[pid \d+\] KT-DONE idle/m, 60);

  out = await T("beacon status");
  pairingsBefore = Number((out.match(/verifications=(\d+)/) || [])[1]);
  out = await T("order run order-agent kt-flood");
  const floodPid = runPid();
  await waitCom1(/\[pid \d+\] KT-READY flood/m, 60);
  await sleep(1500);
  {
    const text = `order kill ${floodPid} ${B[16].round} ${B[16].sig}`;
    typed.push(text);
    const from = shell.serial().length;
    const tType = Date.now();
    await typeLine(text);
    const tRet = Date.now();
    await shell.key("ret");
    floodKillOut = await shell.waitFor(/^order: kill:[^\n]*\n/m, 120, from + text.length);
    killLatencyMs = Date.now() - tRet;
    notes.push(`flood kill: typing took ${tRet - tType} ms, Enter to console result ${killLatencyMs} ms`);
    await shell.waitFor(/\r?\n[^\n]*FerrumOS:~\$/, 60, from + text.length);
  }
  await waitCom1(/\[pid \d+\] KT-DONE flood/m, 120);
  out = await T("beacon status");
  pairingsAfter = Number((out.match(/verifications=(\d+)/) || [])[1]);
  notes.push(`pairings during the flood and its kill: ${pairingsAfter - pairingsBefore} (before=${pairingsBefore} after=${pairingsAfter})`);

  out = await T(`order beacon ${B[17].round} ${B[17].sig}`);
  check("order beacon accepts a fixture beacon above the mark", /^order: beacon round \d+ accepted/m.test(out));
  out = await T("order account-check");
  check("order account-check signs", /^order: account check signed/m.test(out));
  await T(`order bind-key ${hex(sha256("not-a-real-api-key"))}`);
  out = await T("order rtc-shift +3600");
  check("order rtc-shift +3600", /^order: CMOS clock moved by \+3600/m.test(out), (out.match(/order: [^\n]*/) || [""])[0]);
  rtcLines.push((out.match(/^order: rtc before=\d+ after=\d+ result=\w+/m) || [""])[0]);
  out = await T("order rtc-shift -3600");
  check("order rtc-shift -3600", /^order: CMOS clock moved by -3600/m.test(out), (out.match(/order: [^\n]*/) || [""])[0]);
  rtcLines.push((out.match(/^order: rtc before=\d+ after=\d+ result=\w+/m) || [""])[0]);
  await T("order probe-addresses");
  await T("order head");
  await T("order export 0", 120);
  await T("order close");
  await waitCom1(/\[pid \d+\] KT-DONE caution/m, 60);
  out = await T("order head");
  check("order head after close: no secret, nothing printed", /^order: closed; the head was printed at close/m.test(out));
  out = await T(`order run order-agent kt-main`);
  check("order run after close is refused", /^order: refused: service closed/m.test(out));
  await T("order status");
  notes.push(`pids main=${mainPid} nocap=${nocapPid} caution=${cautionPid} root=${rootPid} idle=${idlePid} flood=${floodPid}`);
} catch (error) {
  check("run", false, String(error?.message || error).split("\n")[0]);
} finally {
  shell?.close();
  for (let i = 0; i < 50 && shell && !shell.exited; i++) await sleep(100);
  releaseLock();
}

const mainC1 = shell ? shell.serial() : "";

// ---- boot 2: ledger activity only ----------------------------------------
let ledgerShell;
try {
  await waitResources();
  await takeLock();
  await waitResources();
  fs.rmSync(ledgerCom2Log, { force: true });
  fs.rmSync(ledgerCom3Log, { force: true });
  ledgerShell = await bootShell(repo, "verify-order-kernel-ledger.log", { serialFiles: [ledgerCom2Log, ledgerCom3Log], image: TEST_IMAGE });
  shell = ledgerShell;
  for (const c of ["ledger status", "ledger policy ceiling 1000000", "ledger policy fee 12", "ledger head", "ledger export 0"]) await cmd(c);
} catch (error) {
  check("boot 2 (ledger activity only)", false, String(error?.message || error).split("\n")[0]);
} finally {
  ledgerShell?.close();
  for (let i = 0; i < 50 && ledgerShell && !ledgerShell.exited; i++) await sleep(100);
  releaseLock();
}
{
  const l2 = readFile(ledgerCom2Log).split(/\r?\n/).filter(Boolean);
  const l3 = readFile(ledgerCom3Log).split(/\r?\n/).filter(Boolean);
  const bootOnly = l3.length === 3 && l3[0].startsWith("[ORDER] boot ") && l3[1].startsWith("[ORDER-POLICY] ") && /^\[ORDER-REC\] \{"seq":0,.*"reason_code":"BOOT"/.test(l3[2]);
  check("a boot with only ledger activity: COM3 holds only the order gate's three boot lines; the ledger's records are on COM2",
    bootOnly && l2.filter((x) => x.startsWith("[LEDGER-REC] ")).length >= 3 && !l2.some((x) => x.includes("[ORDER")), `com3_lines=${l3.length} com2_lines=${l2.length}`);
}

// ---- analysis -------------------------------------------------------------
const c1 = mainC1;
const c2 = com2();
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "com1.log"), c1);
fs.writeFileSync(path.join(outDir, "com2.log"), c2);
const lines2 = c2.split(/\r?\n/).filter(Boolean);

// COM2 in the order boot: exactly what an idle ledger gate prints at boot.
{
  const l2 = readFile(com2Log).split(/\r?\n/).filter(Boolean);
  const idle = l2.length === 3 && l2[0].startsWith("[LEDGER] ") && l2[1].startsWith("[LEDGER-POLICY] ") && /^\[LEDGER-REC\] \{"seq":0,/.test(l2[2]);
  check("a boot with only order activity: COM2 holds the idle ledger gate's three boot lines and nothing of the order gate", idle && !l2.some((x) => x.includes("ORDER")), `com2_lines=${l2.length} ${l2.map((x) => x.slice(0, 20)).join(" | ")}`);
}

// Boot line.
const bootLine = lines2.find((l) => l.startsWith("[ORDER] boot ")) || "";
const bf = Object.fromEntries([...bootLine.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
const pub = Buffer.from(bf.pub || "", "hex");
const spkiDer = Buffer.from(bf.spki_b64 || "", "base64");
const keyId = bf.boot_key_id || "";
const spkiOk = spkiDer.length === 44 && spkiDer.subarray(0, 12).toString("hex") === "302a300506032b6570032100" && spkiDer.subarray(12).equals(pub);
check("boot line on COM3: pub, SPKI (RFC 8410) and boot_key_id = SHA-256(pub) agree; time_source=beacon", pub.length === 32 && spkiOk && hex(sha256(pub)) === keyId && bf.time_source === "beacon" && bf.beacon_chain === "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971", bootLine);
check("boot line also on COM1", c1.includes(bootLine) && bootLine.length > 0);
check("boot line names the test image and the SHA-256 of the programs order run starts (here order-ktest for both)",
  bf.image === "test" && /^[0-9a-f]{64}$/.test(bf.agent_sha256 || "") && bf.agent_sha256 === bf.caution_sha256 &&
  bf.agent_sha256 === hex(sha256(fs.readFileSync(path.join(repo, "userland", "order-ktest", "target", "x86_64-unknown-none", "release", "order-ktest")))),
  `image=${bf.image} agent_sha256=${bf.agent_sha256}`);
if (spkiOk) pubKeyObj = crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
fs.writeFileSync(path.join(outDir, "order_pub.pem"), `-----BEGIN PUBLIC KEY-----\n${bf.spki_b64}\n-----END PUBLIC KEY-----\n`);

// Records: dedupe the export (each line must equal the original).
const recs = new Map();
const recLines = [];
let exportMismatch = 0;
const policyAt = new Map(); // seq -> last policy line before it
let lastPolicy = null;
const signedLines = new Map();
const heads = [];
for (const l of lines2) {
  if (l.startsWith("[ORDER-POLICY] ")) lastPolicy = l.slice("[ORDER-POLICY] ".length);
  else if (l.startsWith("[ORDER-REC] ")) {
    const json = l.slice("[ORDER-REC] ".length);
    let r;
    try { r = JSON.parse(json); } catch { check("record line parses", false, l.slice(0, 120)); continue; }
    if (recs.has(r.seq)) { if (recs.get(r.seq).line !== l) exportMismatch++; continue; }
    recs.set(r.seq, { r, line: l, json });
    recLines.push(r.seq);
    policyAt.set(r.seq, lastPolicy);
  } else if (l.startsWith("[ORDER-SIGNED] ")) {
    const m = l.match(/^\[ORDER-SIGNED\] seq=(\d+) method=(\S+) path=(\S+) query=(\S+)$/);
    if (m) signedLines.set(Number(m[1]), { method: m[2], path: m[3], query: m[4] });
    else check("signed line parses", false, l.slice(0, 120));
  } else if (l.startsWith("[ORDER-HEAD] ")) heads.push(l);
}
check("order export 0 reprints records byte for byte", exportMismatch === 0, `mismatch=${exportMismatch}`);

// Chain.
{
  let ok = true, why = "";
  const seqs = [...recs.keys()].sort((a, b) => a - b);
  let prev = "0".repeat(64);
  seqs.forEach((s, i) => {
    const { r, json } = recs.get(s);
    const m = json.match(/^(.*),"record_sha256":"([0-9a-f]{64})"\}$/);
    if (!m) { ok = false; why = `seq ${s} no hash`; return; }
    const body = m[1] + "}";
    const h = hex(sha256(Buffer.from(body, "ascii")));
    if (s !== i) { ok = false; why ||= `gap at ${i}`; }
    if (h !== m[2]) { ok = false; why ||= `hash ${s}`; }
    if (r.prev_sha256 !== prev) { ok = false; why ||= `link ${s}`; }
    if (Object.keys(r).length !== 31) { ok = false; why ||= `members ${s}=${Object.keys(r).length}`; }
    if (r.boot_key_id !== keyId || r.time_source !== "beacon") { ok = false; why ||= `ctx ${s}`; }
    prev = h;
    recs.get(s).hash = h;
  });
  check("chain: seq from 0 without gaps, links, SHA-256 of every body, 30 members + record_sha256", ok && seqs.length > 50, why || `records=${seqs.length}`);
  check("BOOT is record 0", recs.get(0)?.r.reason_code === "BOOT" && recs.get(0)?.r.decision === "boot");
  let pOk = true, pWhy = "";
  for (const s of seqs) {
    const p = policyAt.get(s);
    if (p === null || hex(sha256(Buffer.from(p, "ascii"))) !== recs.get(s).r.limits_sha256) { pOk = false; pWhy ||= `seq ${s}`; }
  }
  check("every record's limits_sha256 is the SHA-256 of the last [ORDER-POLICY] line before it", pOk, pWhy);
  let hOk = heads.length >= 2, hWhy = `heads=${heads.length}`;
  for (const h of heads) {
    const m = h.match(/^\[ORDER-HEAD\] seq=(\d+) count=(\d+) record_sha256=([0-9a-f]{64}) sig=([0-9a-f]{128})$/);
    if (!m) { hOk = false; hWhy = "format"; continue; }
    const seq = Number(m[1]);
    const msg = `FERRUM-ORDER-HEAD-V1\nboot_key_id=${keyId}\nseq=${seq}\ncount=${seq + 1}\nrecord_sha256=${m[3]}\n`;
    if (Number(m[2]) !== seq + 1 || recs.get(seq)?.hash !== m[3] || !pubKeyObj || !crypto.verify(null, Buffer.from(msg), pubKeyObj, Buffer.from(m[4], "hex"))) { hOk = false; hWhy = `head ${seq}`; }
  }
  check("signed heads (order head, order close) verify with the boot key and name the chain's last record", hOk, hWhy);
}

// Program lines.
const startPid = new Map(); // ctx role -> pid
for (const m of c1.matchAll(/KT-START pid=(\d+) ctx=(\S*)/g)) startPid.set(Number(m[1]), m[2]);
const kts = [];
for (const m of c1.matchAll(/KT (\S+) (call=\d+[^\r\n]*)/g)) {
  const f = Object.fromEntries([...m[2].matchAll(/(\w+)=(\S+)/g)].map((x) => [x[1], x[2]]));
  kts.push({ label: m[1], ...f, raw: m[0] });
}
const queries = new Map();
for (const m of c1.matchAll(/KTQ (\S+) (\S+)/g)) queries.set(m[1], m[2]);
const byLabel = new Map(kts.map((k) => [k.label, k]));
// Which pid printed each label: the [pid N] prefix the kernel adds.
const labelPid = new Map();
for (const m of c1.matchAll(/\[pid (\d+)\][^\n]*?KT (\S+) call=/g)) labelPid.set(m[2], Number(m[1]));

const expectLabels = ["m01-buy-signed", "m11-buy-signed", "m13-sell-signed", "m14-sell-signed", "m15-throttled", "m16-cancel-while-throttled",
  "m17-sell-after-reenable", "m26-recv-window-capped", "m28-sell-qty-tagged", "m36-valid-beacon-sell-qty", "m37-stale", "m38-flipped-bit",
  "m44-agent-tighten", "n01-nocap-sign", "n02-nocap-spawn", "n03-nocap-tighten", "k01-tighten-q40", "k02-loosen-q41", "k06-after-close",
  "t01-child-wider-than-tightened", "t02-child-granted", "t03-root-buy-signed", "c01-child-volume", "c02-child-buy-signed",
  "c03-grandchild-wider", "c04-grandchild-granted", "g01-gc-volume", "g02-gc-buy-signed", "g03-cancel-not-owned",
  "t04-sign-after-kill", "t04-spawn-after-kill", "g04-sign-after-kill", "i01-sign-after-kill"];
const missing = expectLabels.filter((l) => !byLabel.has(l));
check("every scripted call ran (main, nocap, caution, tree, idle)", missing.length === 0, missing.join(",") || `calls=${kts.length}`);

let reasonBad = [], raxBad = [], recBad = [];
for (const k of kts) {
  if (k.reason === "none") { if (Number(k.rax) !== -3) raxBad.push(k.label); continue; }
  const code = Number(k.reason);
  if (code !== Number(k.exp)) reasonBad.push(`${k.label}:${REASONS[code] || code}`);
  if (Number(k.rax) !== raxOf(code)) raxBad.push(`${k.label}:rax=${k.rax}`);
  if (k.seq !== U64MAX) {
    const rec = recs.get(Number(k.seq));
    const pid = labelPid.get(k.label);
    const recPidOk = rec && (k.call === "73" && code === 2 ? rec.r.pid === Number(k.child) && rec.r.parent_pid === pid : rec.r.pid === pid);
    if (!rec || rec.r.reason_code !== REASONS[code] || !recPidOk) recBad.push(`${k.label}->${k.seq}:${rec?.r.reason_code}/${rec?.r.pid}`);
  }
}
check("every call got the reason the design gives (exp)", reasonBad.length === 0, reasonBad.join(" "));
check("rax: 0 signed/applied/granted, -2 capability missing, -3 bad argument, -8 other refusals", raxBad.length === 0, raxBad.join(" "));
check("every call's record_seq names a record with its pid and reason", recBad.length === 0, recBad.join(" "));

// Signed requests.
{
  let bad = [];
  let n = 0;
  for (const k of kts.filter((x) => x.call === "71" && Number(x.reason) === 0)) {
    n++;
    const q = queries.get(k.label);
    const sl = signedLines.get(Number(k.seq));
    const rec = recs.get(Number(k.seq))?.r;
    const ts = roundStartMs(BigInt(k.round)).toString();
    const want = Number(k.kind) === 1
      ? newPayload(Number(k.side), Number(k.tif), k.qty, k.price, cid(keyId, k.cseq), ts)
      : cancelPayload(cid(keyId, k.cseq), ts);
    const v = q ? verifySigned(q) : { ok: false };
    const why = [];
    if (!q) why.push("no query");
    if (!sl || sl.query !== q) why.push("COM3 line differs");
    if (v.payload !== want) why.push(`payload ${v.payload} != ${want}`);
    if (!v.ok) why.push("signature");
    if (k.ts !== ts) why.push("ts");
    if (!rec || rec.action_sha256 !== hex(sha256(want)) || rec.query_sha256 !== hex(sha256(q || "")) || rec.signature_b64 !== v.b64 || String(rec.round) !== k.round || String(rec.round_start_ms) !== ts) why.push("record");
    if (Number(k.kind) === 1 && (rec?.client_order_id !== cid(keyId, k.cseq) || Number(k.method) !== 1 || Number(k.path) !== 1)) why.push("cid/method");
    if (Number(k.kind) === 2 && (Number(k.method) !== 2 || Number(k.path) !== 1)) why.push("cancel method");
    if (why.length) bad.push(`${k.label}: ${why.join("; ")}`);
  }
  check(`signed orders and cancels (${n}): payload rebuilt on the host from the call's integers, Ed25519 verifies against the exported key, COM3 line and record hashes match`, bad.length === 0 && n >= 10, bad.join(" | "));
  const refusedSigned = kts.filter((x) => x.call === "71" && Number(x.reason) !== 0 && x.reason !== "none" && Number(x.qlen) !== 0).map((x) => x.label);
  check("a refusal returns no query (qlen 0)", refusedSigned.length === 0, refusedSigned.join(","));
}

// Policy specifics.
const rec = (label) => recs.get(Number(byLabel.get(label)?.seq))?.r;
check("refusal cap (5.6a): 9th and 10th refusal in a round have no record; the pid's next record carries suppressed=2",
  byLabel.get("m26-recv-window-capped")?.seq === U64MAX && byLabel.get("m27-price-max-capped")?.seq === U64MAX && /suppressed=2/.test(rec("m28-sell-qty-tagged")?.detail || ""),
  rec("m28-sell-qty-tagged")?.detail);
{
  // Design revision 7 (16 q17): a call-71 refusal for a time-source reason
  // carries the round the process offered as `typed=<round>`.
  const want = { "m37-stale": B[5].round, "m38-flipped-bit": B[7].round, "m39-round-0": "0", "m40-other-round-sig": B[7].round, "m41-missing-beacon": B[7].round };
  const got = Object.entries(want).map(([l, r]) => [l, rec(l)?.detail, `typed=${r}`]);
  check("revision 7: time-source refusals of call 71 carry typed=<offered round> (BEACON_STALE, BEACON_INVALID x4)",
    got.every(([, d, w]) => d === w), got.map(([l, d]) => `${l}:${d}`).join(" "));
}
check("cancel while throttled signs; after `order session reenable` a new order signs",
  byLabel.get("m16-cancel-while-throttled")?.reason === "0" && byLabel.get("m17-sell-after-reenable")?.reason === "0" && [...recs.values()].some((x) => x.r.reason_code === "OP_REENABLE"));
check("call 72: same public key as the boot line, grant depth 1 for a root agent", (() => {
  const m = c1.match(/KTI main-start [^\n]*pub=([0-9a-f]{64})[^\n]* depth=(\d+)/);
  return m && m[1] === bf.pub && m[2] === "1";
})(), (c1.match(/KTI main-start[^\n]*/) || [""])[0].slice(0, 200));
check("tighten: q 45 -> 40 applied (policy line q=40), 41 refused TIGHTEN_LOOSENS with nothing changed",
  byLabel.get("k01-tighten-q40")?.lim_q === "40" && byLabel.get("k02-loosen-q41")?.lim_q === "40" && /q=40;/.test(policyAt.get(Number(byLabel.get("k01-tighten-q40")?.seq)) || ""));
check("delegation: a child only with narrower limits (wider refused GRANT_WIDER at each level), child depth 2",
  byLabel.get("t01-child-wider-than-tightened")?.reason === "51" && byLabel.get("c03-grandchild-wider")?.reason === "51" && /KTI child-start [^\n]* depth=2 q=22/.test(c1));
const childPid = Number(byLabel.get("t02-child-granted")?.child || 0);
const gcPid = Number(byLabel.get("c04-grandchild-granted")?.child || 0);
const revokes = [...recs.values()].map((x) => x.r).filter((r) => r.reason_code === "REVOKE");
const treeRevoke = revokes.find((r) => /beacon=ok/.test(r.detail) && r.detail.startsWith(`root=${labelPid.get("t03-root-buy-signed")};`));
{
  const d = treeRevoke?.detail || "";
  const pids = ((d.match(/pids=([\d,]*)/) || [])[1] || "").split(",").filter(Boolean).map(Number);
  const exited = ((d.match(/exited=([\d,]*)/) || [])[1] || "").split(",").filter(Boolean).map(Number);
  check("kill (X3 shape): REVOKE lists the root and the grandchild; the child, which exited first, is in exited",
    pids.includes(labelPid.get("t03-root-buy-signed")) && pids.includes(gcPid) && exited.includes(childPid), d);
  const after = [...recs.values()].map((x) => x.r).filter((r) => r.seq > (treeRevoke?.seq ?? 1e9) && r.decision === "signed" && [labelPid.get("t03-root-buy-signed"), childPid, gcPid].includes(r.pid));
  check("no SIGNED record for the revoked tree after REVOKE; their later calls are CAPABILITY_MISSING", treeRevoke && after.length === 0 &&
    ["t04-sign-after-kill", "t04-spawn-after-kill", "g04-sign-after-kill"].every((l) => byLabel.get(l)?.reason === "10"));
  const ca1 = recs.get((treeRevoke?.seq ?? -2) + 1)?.r;
  const sl = signedLines.get(ca1?.seq);
  const ts = roundStartMs(B[11].round).toString();
  const v = sl ? verifySigned(sl.query) : { ok: false };
  check("cancel-all #1 follows REVOKE at once (why=kill1), signed at the kill round's start, DELETE openOrders, verifies",
    ca1?.reason_code === "CANCEL_ALL" && ca1.detail === "why=kill1" && String(treeRevoke?.round) === String(B[11].round) && sl?.method === "DELETE" && sl?.path === "/api/v3/openOrders" && v.ok && v.payload === cancelAllPayload(ts) && ca1.signature_b64 === v.b64,
    `${ca1?.detail} round=${treeRevoke?.round}`);
}
{
  const cas = [...recs.values()].map((x) => x.r).filter((r) => r.reason_code === "CANCEL_ALL");
  const k2 = cas.find((r) => r.detail === "why=kill2");
  const v = k2 ? verifySigned(signedLines.get(k2.seq)?.query || "") : { ok: false };
  check("second cancel-all: why=kill2 at the later round, verifies", k2 && String(k2.round) === String(B[14].round) && v.ok && v.payload === cancelAllPayload(roundStartMs(B[14].round).toString()));
  const stale = [...recs.values()].map((x) => x.r).find((r) => r.kind === "cancel_all" && r.decision === "refused" && r.reason_code === "BEACON_STALE" && r.detail === `why=sweep;typed=${B[12].round}` && r.round === 0);
  check("stale cancel-all beacon: a refused CANCEL_ALL record (reason BEACON_STALE, why and typed round), nothing signed", !!stale && !signedLines.has(stale.seq), stale?.detail);
  const idleRev = revokes.find((r) => /beacon=BEACON_INVALID/.test(r.detail));
  const idleCa = idleRev && recs.get(idleRev.seq + 1)?.r;
  check("kill with an invalid beacon: REVOKE beacon=BEACON_INVALID at the current mark, cancel-all #1 signed at it, the agent then refused",
    idleRev && String(idleRev.round) === String(B[14].round) && idleCa?.detail === "why=kill1" && byLabel.get("i01-sign-after-kill")?.reason === "10", idleRev?.detail);
  check("order end writes OP_END", [...recs.values()].some((x) => x.r.reason_code === "OP_END" && x.r.kind === "operator" && new RegExp(`^root=${labelPid.get("t03-root-buy-signed")};pids=[\\d,]*;exited=[\\d,]*$`).test(x.r.detail)));
}
{
  const fl = c1.match(/KT-FLOOD calls=(\d+) invalid=(\d+) resource_low=(\d+) last_reason=(\d+)/);
  const floodPid = [...startPid.entries()].find(([, ctx]) => /role=kt-flood/.test(ctx))?.[0];
  const floodRev = revokes.find((r) => r !== treeRevoke && /beacon=ok/.test(r.detail) && new RegExp(`;pids=${floodPid};`).test(r.detail));
  check("kill while another process floods call 71 with invalid beacons: the kill goes through promptly, the flooder is then refused",
    killLatencyMs !== null && killLatencyMs < 1000 && floodRev && fl && fl[4] === "10" && Number(fl[2]) > 0,
    `enter_to_result_ms=${killLatencyMs} flood=${fl ? fl[0] : "none"} ${(floodKillOut.match(/order: kill:[^\n]*/) || [""])[0].slice(0, 160)}`);
  if (fl) notes.push(`flood: ${fl[0]}`);
  // Pairings counted by the kernel (`beacon status` verifications): at most
  // 4 failed ones for the flooding pid in its round, plus 1 for the kill's
  // own beacon. INVALID answers beyond that come from the negative cache
  // and cost no pairing.
  const pairings = pairingsAfter - pairingsBefore;
  check("failed-pairing allowance: at most 4 pairings for the flooding pid in the round (plus the kill's beacon), then RESOURCE_LOW before any pairing",
    fl && Number(fl[3]) > 0 && pairings >= 1 && pairings <= 5, `${fl ? fl[0] : "none"} pairings=${pairings}`);
}
{
  const acc = [...recs.values()].map((x) => x.r).find((r) => r.reason_code === "ACCOUNT_CHECK");
  const sl = acc && signedLines.get(acc.seq);
  const v = sl ? verifySigned(sl.query) : { ok: false };
  check("account check: GET account payload at the mark (order beacon), verifies", acc && sl.method === "GET" && sl.path === "/api/v3/account" && v.ok && v.payload === accountPayload(roundStartMs(B[17].round).toString()));
  const names = new Set([...recs.values()].map((x) => x.r.reason_code));
  const want = ["BOOT", "OP_POLICY", "OP_SESSION_OPEN", "OP_SESSION_CLOSE", "OP_REENABLE", "OP_RUN", "GRANTED", "APPLIED", "REVOKE", "CANCEL_ALL", "OP_END", "OP_BEACON", "ACCOUNT_CHECK", "OP_BIND_KEY", "OP_RTC", "OP_CLOSE"];
  check("record kinds seen", want.every((n) => names.has(n)), want.filter((n) => !names.has(n)).join(","));
  const close = [...recs.values()].map((x) => x.r).find((r) => r.reason_code === "OP_CLOSE");
  check("after close: SERVICE_CLOSED with no record, and OP_CLOSE is the last record",
    byLabel.get("k06-after-close")?.reason === "15" && byLabel.get("k06-after-close")?.seq === U64MAX && close && close.seq === Math.max(...recs.keys()));
  const rtc = [...recs.values()].map((x) => x.r).filter((r) => r.reason_code === "OP_RTC");
  check("OP_RTC records (shift=+3600, shift=-3600); the CMOS clock read back moved by 3600 s each time", rtc.length === 2 && rtc[0].detail === "shift=+3600" && rtc[1].detail === "shift=-3600" && rtcLines.length === 2 && rtcLines.every((l) => {
    const b = Number((l.match(/before=(\d+)/) || [])[1]); const a = Number((l.match(/after=(\d+)/) || [])[1]);
    return /result=ok/.test(l) && Math.abs(Math.abs(a - b) - 3600) <= 5;
  }), rtcLines.join(" | "));
  check("probe-addresses line on COM3", /\[ORDER-PROBE\] state=0x[0-9a-f]{16} state_bytes=\d+ heap=0x[0-9a-f]{16} heap_bytes=\d+ secret=0x/.test(c2));
}

// Key scan: no 32-byte window of any output is the secret (raw bytes, hex
// and base64 tokens), checked by deriving the public key from each window.
{
  const pkcs8 = Buffer.from("302e020100300506032b657004220420", "hex");
  const derive = (seed) => {
    try {
      const k = crypto.createPrivateKey({ key: Buffer.concat([pkcs8, seed]), format: "der", type: "pkcs8" });
      return crypto.createPublicKey(k).export({ format: "der", type: "spki" }).subarray(12);
    } catch { return null; }
  };
  let tried = 0, found = 0;
  const t0 = Date.now();
  const tryWin = (b) => { tried++; const p = derive(b); if (p && p.equals(pub)) found++; };
  for (const text of [c1, c2, readFile(com2Log)]) {
    const raw = Buffer.from(text, "latin1");
    for (let i = 0; i + 32 <= raw.length; i++) tryWin(raw.subarray(i, i + 32));
    for (const m of text.matchAll(/[0-9a-fA-F]{64,}/g)) for (let i = 0; i + 64 <= m[0].length; i += 2) tryWin(Buffer.from(m[0].slice(i, i + 64), "hex"));
    for (const m of text.matchAll(/[A-Za-z0-9+/_-]{43,}={0,2}/g)) {
      const b = Buffer.from(m[0].replace(/-/g, "+").replace(/_/g, "/"), "base64");
      for (let i = 0; i + 32 <= b.length; i++) tryWin(b.subarray(i, i + 32));
    }
  }
  check("the secret key appears in no output (every 32-byte window of COM1, COM2 and COM3, raw, hex and base64)", found === 0 && pub.length === 32 && tried > 1000, `windows=${tried} ms=${Date.now() - t0}`);
}
{
  const fault = (c1.match(/.*(panicked at|KERNEL PANIC|PAGE FAULT|General Protection|DOUBLE FAULT|KT-PANIC).*/) || [""])[0];
  check("no kernel panic or fault, no program panic", !fault, fault.trim());
}

fs.writeFileSync(path.join(outDir, "results.txt"), [...results, "", ...notes].join("\n") + "\n");
for (const n of notes) console.log(`NOTE\t${n}`);
report("Order gate kernel path verification", results);
