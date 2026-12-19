// Order gate time source (design 7, engineer C): boot the image twice under
// QEMU/WHPX and check the beacon verifier.
//   Boot 1: the boot line (stack mapped, guard unmapped, boot check), the
//   100-case fixture (src/beacon/fixture.txt), the cache, the heap refusals,
//   a call from inside an interrupts-off section, the TimeSource wiring, a
//   timing run, and the stack depth in `beacon status`.
//   Boot 2: `beacon guard-test` overflows the verification stack on purpose;
//   a correct kernel stops with a DOUBLE FAULT message on COM1.
// Takes the shared QEMU lock C:/Users/marcu/Videos/og-locks/qemu.lock and
// waits for at least 2,000 MB of free memory before each boot.
//   node scripts/verify_beacon.mjs [bench_n]
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootShell, report, sleep } from "./lib/qemu_shell.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const benchN = Number(process.argv[2] || 1000);
const LOCKS = "C:/Users/marcu/Videos/og-locks";
const LOCK = `${LOCKS}/qemu.lock`;
const OWNER = "og/time-source";
const results = [];
// Cases in src/beacon/fixture.txt (also FIXTURE_CASES in src/beacon/selftest.rs).
const FIXTURE_CASES = fs.readFileSync(path.join(repo, "src", "beacon", "fixture.txt"), "utf8").split(/\r?\n/).filter((l) => l.startsWith("case ")).length;
const notes = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + detail : ""}`);
const field = (text, name) => (text.match(new RegExp(`${name}=([^\\s]+)`)) || [])[1];
const line = (text, re) => (text.match(re) || [""])[0].trim();

function qemuRunning() {
  try { return /qemu-system-x86_64/i.test(execSync("tasklist /FI \"IMAGENAME eq qemu-system-x86_64.exe\"", { encoding: "utf8" })); }
  catch { return true; }
}

async function takeLock() {
  fs.mkdirSync(LOCKS, { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(LOCK);
      fs.writeFileSync(`${LOCK}/owner.txt`, `${OWNER}\n`);
      return;
    } catch {
      let age = 0;
      try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { continue; }
      if (age > 30 * 60 * 1000 && !qemuRunning()) {
        console.log(`taking a stale QEMU lock (${Math.round(age / 60000)} min, no qemu running)`);
        fs.rmSync(LOCK, { recursive: true, force: true });
        continue;
      }
      console.log(`QEMU lock held (${Math.round(age / 1000)} s); waiting`);
      await sleep(20000);
    }
  }
}
const releaseLock = () => { try { fs.rmSync(LOCK, { recursive: true, force: true }); } catch {} };

async function waitMemory() {
  for (;;) {
    const mb = Math.round(os.freemem() / 1048576);
    if (mb >= 2000) return mb;
    console.log(`free memory ${mb} MB < 2000 MB; waiting`);
    await sleep(30000);
  }
}

async function boot(logName) {
  const mb = await waitMemory();
  await takeLock();
  notes.push(`${logName}: free memory at boot ${mb} MB`);
  try {
    return await bootShell(repo, logName);
  } catch (e) {
    releaseLock();
    throw e;
  }
}

async function closeShell(shell) {
  shell?.close();
  for (let i = 0; i < 50 && shell && !shell.exited; i++) await sleep(100);
  releaseLock();
}

// ---- boot 1 ---------------------------------------------------------------
let shell;
try {
  shell = await boot("verify-beacon-1.log");
  check("boot reaches shell prompt", true, `boot_ms=${shell.bootMs}`);
  const bootLine = line(shell.serial(), /\[BEACON\][^\n]*/);
  check("boot: verification stack mapped (64 KiB), guard unmapped, boot check ok",
    /verification stack 64 KiB/.test(bootLine) && /guard unmapped/.test(bootLine) && /round=1 ok/.test(bootLine), bootLine);

  let out = await shell.command("beacon status");
  let st = line(out, /BEACON STATUS[^\n]*/);
  check("status after boot: ready, guard unmapped, depth measured", field(st, "ready") === "true" && field(st, "guard") === "unmapped" && Number(field(st, "deepest")) > 0, st);

  out = await shell.command("beacon fixture", 180);
  const fx = line(out, /BEACON FIXTURE cases[^\n]*/);
  const hdr = line(out, /BEACON FIXTURE HEADER[^\n]*/);
  const casePass = (out.match(/BEACON CASE [^\n]* PASS/g) || []).length;
  const caseFail = (out.match(/BEACON CASE [^\n]* FAIL/g) || []);
  check("fixture header matches the kernel's pinned key, chain, genesis and period", / PASS$/.test(hdr), hdr);
  check(`fixture: ${FIXTURE_CASES} cases, 20 published valid, ${FIXTURE_CASES - 20} negatives invalid`, / PASS$/.test(fx) && casePass === FIXTURE_CASES && field(fx, "cases") === String(FIXTURE_CASES) && field(fx, "got_valid") === "20", fx);
  for (const f of caseFail) check("fixture case", false, f.trim());
  const kinds = {};
  for (const m of out.matchAll(/BEACON CASE id=\S+ round=\S+ kind=([a-z_]+)\S* expect=\S+ got=(\S+) tsc=\S+ (PASS|FAIL)/g)) {
    const k = (kinds[m[1]] ||= { n: 0, pass: 0, got: new Set() });
    k.n++; if (m[3] === "PASS") k.pass++; k.got.add(m[2]);
  }
  for (const [k, v] of Object.entries(kinds)) notes.push(`fixture kind ${k}: ${v.pass}/${v.n} pass, outcomes ${[...v.got].join(",")}`);

  out = await shell.command("beacon cache", 60);
  const ca = line(out, /BEACON CACHE[^\n]*/);
  check("cache: repeat costs no pairing; changed signature and other round miss; 4 entries", / PASS$/.test(ca), ca);

  out = await shell.command("beacon heap", 120);
  const hp = line(out, /BEACON HEAP[^\n]*/);
  check("heap: <128 KiB free -> RESOURCE_LOW; fragmented (no 96 KiB block) -> RESOURCE_LOW; least admitted state verifies; no panic", / PASS$/.test(hp), hp);

  out = await shell.command("beacon irqoff", 60);
  const iq = line(out, /BEACON IRQOFF[^\n]*/);
  check("verify_on_stack from the shell task inside an interrupts-off section", / PASS$/.test(iq), iq);

  // The operator path: a published round and its torsioned signature typed at the shell.
  const fixLines = fs.readFileSync(path.join(repo, "src", "beacon", "fixture.txt"), "utf8").split(/\r?\n/);
  const pubCase = fixLines.find((l) => / 100 \S+ valid published /.test(l)).split(" ");
  const torCase = fixLines.find((l) => / 100 \S+ invalid sig_plus_torsion:3 /.test(l)).split(" ");
  out = await shell.command(`beacon verify 100 ${pubCase[3]}`, 60);
  const vOk = line(out, /BEACON VERIFY[^\n]*/);
  out = await shell.command(`beacon verify 100 ${torCase[3]}`, 60);
  const vTor = line(out, /BEACON VERIFY[^\n]*/);
  out = await shell.command("beacon start 0");
  const st0 = line(out, /BEACON START[^\n]*/);
  check("operator path `beacon verify`: published round valid (code 0); signature plus order-3 torsion invalid (code 30); round 0 has no start time",
    field(vOk, "result") === "valid" && field(vOk, "code") === "0" && /result=invalid\(NotOnCurve\)/.test(vTor) && field(vTor, "code") === "30" && /refused/.test(st0), `${vOk} | ${vTor} | ${st0}`);

  // Root only, except status (review 1 T3).
  await shell.command("session guest");
  const gStatus = line(await shell.command("beacon status"), /BEACON STATUS[^\n]*|permission denied[^\n]*/);
  const gBench = await shell.command("beacon bench 5");
  const gGuard = await shell.command("beacon guard-test");
  await shell.command("session root");
  check("a guest session may read `beacon status` but not run bench or guard-test",
    /BEACON STATUS/.test(gStatus) && /permission denied: cap:system:all/.test(gBench) && !/BENCH START/.test(gBench) &&
    /permission denied: cap:system:all/.test(gGuard) && !/GUARD-TEST/.test(gGuard), `${gStatus.slice(0, 40)} | bench: ${line(gBench, /permission[^\n]*/)} | guard: ${line(gGuard, /permission[^\n]*/)}`);

  out = await shell.command("beacon accept", 60);
  const ac = line(out, /BEACON ACCEPT[^\n]*/);
  check("QuicknetBeacon: one mark per boot; advances, equal kept, lower stale, invalid keeps mark", / PASS$/.test(ac), ac);

  out = await shell.command("beacon negcache", 90);
  const th = line(out, /BEACON NEGCACHE[^\n]*/);
  check("repeated invalid beacons stop costing pairings (negative cache of 16; a failure never hides a valid beacon)", / PASS$/.test(th), th);

  const from = shell.serial().length;
  await shell.type(`beacon bench ${benchN}`);
  await shell.key("ret");
  await shell.waitFor("BEACON BENCH START", 60, from);
  const tStart = Date.now();
  const startIdx = shell.serial().indexOf("BEACON BENCH START", from);
  await shell.waitFor("BEACON BENCH END", 600, startIdx);
  const tEnd = Date.now();
  await sleep(300);
  const be = line(shell.serial().slice(startIdx), /BEACON BENCH END[^\n]*/);
  const hostMsPer = (tEnd - tStart) / benchN;
  check(`bench: ${benchN} uncached verifications on the stack all valid`, field(be, "ok") === String(benchN), be);
  notes.push(`bench host_ms_total=${tEnd - tStart} host_ms_per=${hostMsPer.toFixed(3)} (host clock, 100 ms polling) | ${be}`);
  await shell.waitFor(/BENCH END[^\n]*\r?\n[^\n]*FerrumOS:~\$/, 30, startIdx);

  out = await shell.command("beacon status");
  st = line(out, /BEACON STATUS[^\n]*/);
  const deepest = Number(field(st, "deepest"));
  check("status at the end: deepest byte of the verification stack below 64 KiB", deepest > 0 && deepest < 65536 && field(st, "guard") === "unmapped", st);
  notes.push(`stack deepest=${deepest} bytes of 65536 (margin ${65536 - deepest}); spike measured 24.5 to 25.4 KB on the shell stack`);
} catch (error) {
  check("boot 1", false, String(error?.message || error).split("\n")[0]);
} finally {
  const serial = shell?.serial() || "";
  const fault = (serial.match(/.*(panicked at|KERNEL PANIC|PAGE FAULT|Page Fault|General Protection|DOUBLE FAULT).*/) || [""])[0];
  check("boot 1: no kernel panic or fault", !fault, fault.trim());
  await closeShell(shell);
}

// ---- boot 2: guard page ---------------------------------------------------
// BEACON_SKIP_GUARD=1 skips this boot (mutation runs that only need boot 1).
let shell2;
if (process.env.BEACON_SKIP_GUARD === "1") notes.push("boot 2 (guard test) skipped: BEACON_SKIP_GUARD=1");
else try {
  shell2 = await boot("verify-beacon-2.log");
  const from = shell2.serial().length;
  await shell2.type("beacon guard-test");
  await shell2.key("ret");
  const text = await shell2.waitFor(/DOUBLE FAULT/, 60, from);
  await sleep(1500);
  const all = shell2.serial().slice(from);
  const started = /BEACON GUARD-TEST start/.test(all);
  const returned = /GUARD-TEST returned/.test(all);
  const pf = /\[EXCEPTION\] Page Fault/.test(all);
  const rsp = (all.match(/stack_pointer:\s*VirtAddr\(\s*(0x[0-9a-f]+)/i) || [])[1] || "";
  check("guard hit reaches the double-fault handler (not the page-fault handler, no return)", started && /DOUBLE FAULT/.test(text) && !returned && !pf,
    `fault_rsp=${rsp} ${line(all, /\[KERNEL PANIC\][^\n]*/)}`);
  notes.push(`guard test serial: ${all.split(/\r?\n/).filter((l) => /GUARD|DOUBLE|PANIC|stack_pointer|instruction_pointer/.test(l)).map((l) => l.trim()).join(" | ")}`);
} catch (error) {
  check("boot 2 (guard test)", false, String(error?.message || error).split("\n")[0]);
} finally {
  await closeShell(shell2);
}

const outDir = path.join(repo, "target", "verify-beacon");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "results.txt"), [...results, "", ...notes].join("\n") + "\n");
for (const n of notes) console.log(`NOTE\t${n}`);
report("Beacon time source verification", results);
