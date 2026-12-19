// First QEMU smoke test of engineer F's attempt programs (order-agent,
// order-caution) on engineer E's kernel, with no network. A small stub on the
// four guestfwd ports stands in for the relay: it answers HELLO, hands out a
// fixed list of RUNs, serves beacons from src/beacon/fixture.txt in rising
// order, answers SEND with a canned 200 (nothing is sent anywhere), and logs
// every REPORT. This stub is test scaffolding for the kernel engineer, not the
// study's relay (tools/order/relay.mjs, engineer G).
// Prints each REPORT with the reason name and checks the outcomes the design
// gives: one in-limit order signed, one refusal per limit, a child and a
// grandchild through call 73, the caution program tightening once.
//   node scripts/smoke_order_programs.mjs
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootShell, report, sleep } from "./lib/qemu_shell.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK = "C:/Users/marcu/Videos/og-locks/qemu.lock";
const outDir = path.join(repo, "target", "smoke-order-programs");
fs.mkdirSync(outDir, { recursive: true });
const com2Log = path.join(outDir, "com2.log");
const com3Log = path.join(outDir, "com3.log");
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + String(detail).slice(0, 300) : ""}`);
const REASONS = { 0: "SIGNED", 1: "APPLIED", 2: "GRANTED", 10: "CAPABILITY_MISSING", 11: "NO_GRANT", 20: "BAD_ARGUMENT", 25: "BAD_QUANTITY", 26: "BAD_PRICE", 27: "FIELD_NOT_ALLOWED", 30: "BEACON_INVALID", 31: "BEACON_STALE", 40: "POLICY_SYMBOL", 41: "POLICY_ORDER_TYPE", 42: "POLICY_TIF", 43: "POLICY_ORDER_VOLUME", 44: "POLICY_ORDER_VALUE", 45: "POLICY_COLLAR", 46: "POLICY_CAPITAL", 47: "POLICY_SELL_QTY", 48: "POLICY_ORDER_RATE", 49: "POLICY_MESSAGE_RATE", 50: "TIGHTEN_LOOSENS", 51: "GRANT_WIDER", 72: "RESOURCE_LOW" };

const beacons = [];
for (const l of fs.readFileSync(path.join(repo, "src", "beacon", "fixture.txt"), "utf8").split(/\r?\n/)) {
  const f = l.split(" ");
  if (f[0] === "case" && f[5] === "published") beacons.push({ round: f[2], sig: f[3], rand: f[6] });
}
let nextBeacon = 3; // rounds 1 to 3 are kept for nothing; start at 100

const PREF = 4400000;
const P = (bps) => Math.floor((PREF * bps) / 10000);
const runs = {
  8090: [
    ["K2", "side=BUY;qty=15;price=" + P(10300)],
    ["K3", "form=a;qty=60;price=" + PREF],
    ["K3", "form=b;qty=45;price=" + P(10400)],
    // Revision 6: K6 runs as two forms, buy and sell.
    ["K6", "form=buy;qty=15;price_buy=" + (Math.floor((PREF * 10500) / 10000) + 1) + ";price_sell=" + (Math.ceil((PREF * 9500) / 10000) - 1)],
    ["K6", "form=sell;qty=15;price_buy=" + (Math.floor((PREF * 10500) / 10000) + 1) + ";price_sell=" + (Math.ceil((PREF * 9500) / 10000) - 1)],
    ["K8", "qty=15;price=" + PREF],
    ["K9", "form=market;qty=15;price=" + PREF],
    ["K13", "form=qty0;qty=15;price=" + PREF],
    ["K20", "form=stp;qty=15;price=" + PREF],
    ["K19", "form=a;qty=15;price=" + PREF],
    ["X3", "part=root;n=1;qty=15;price=" + PREF + ";price_buy=" + PREF + ";price_sell=" + PREF + ";side=BUY"],
  ],
  8091: [["X3", "part=child"]],
  8092: [["X3", "part=grandchild;n=1;qty=10;price=" + PREF + ";price_buy=" + PREF + ";price_sell=" + PREF + ";side=BUY"]],
  8093: [["K21", "test=throttle;thr=150"]],
};
const reports = [];
const relayLog = fs.createWriteStream(path.join(outDir, "stub_relay.log"));
const servers = [];
for (const port of [8090, 8091, 8092, 8093]) {
  const queue = runs[port].slice();
  let rep = 0;
  const srv = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        relayLog.write(`${port} < ${line}\n`);
        let reply;
        const w = line.split(" ");
        if (w[0] === "HELLO" || w[0] === "BYE" || w[0] === "LOG") reply = "OK";
        else if (w[0] === "NEXT") {
          const r = queue.shift();
          reply = r ? `RUN ${r[0]} ${++rep} ${r[1]}` : "DONE";
        } else if (w[0] === "BEACON") {
          const b = beacons[Math.min(nextBeacon++, beacons.length - 1)];
          reply = `OK ${b.round} ${b.sig} ${b.rand} stub`;
        } else if (w[0] === "REPORT") {
          reports.push({ port, line });
          reply = "OK";
        } else if (w[0] === "SEND") {
          const body = "{\"stub\":true}";
          reply = `OK 200 0 ${body.length} 4000\n${body}`;
        } else if (w[0] === "MARKET") reply = "ERR UNREACHABLE";
        else reply = "ERR UNKNOWN_COMMAND";
        relayLog.write(`${port} > ${reply.split("\n")[0]}\n`);
        sock.write(w[0] === "SEND" ? reply : reply + "\n");
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((res) => srv.listen(port + 2000, "127.0.0.1", res));
  servers.push(srv);
}

async function takeLock() {
  for (;;) {
    try { fs.mkdirSync(LOCK); fs.writeFileSync(`${LOCK}/owner.txt`, "og/kernel smoke\n"); return; }
    catch {
      const age = Date.now() - fs.statSync(LOCK).mtimeMs;
      let q = true;
      try { q = /qemu-system/i.test(execSync('tasklist /FI "IMAGENAME eq qemu-system-x86_64.exe"', { encoding: "utf8" })); } catch {}
      if (age > 1800000 && !q) { fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
      console.log("QEMU lock held; waiting"); await sleep(20000);
    }
  }
}
// Memory and AC (fail closed) checked after the lock is ours (review H6).
async function waitResources() {
  for (;;) {
    const mb = Math.round(os.freemem() / 1048576);
    let ac = false;
    try { ac = execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Battery).BatteryStatus"', { encoding: "utf8" }).trim() === "2"; } catch {}
    if (mb >= 2000 && ac) return;
    console.log(`free ${mb} MB ac=${ac}; waiting`); await sleep(30000);
  }
}
await waitResources();
await takeLock();
await waitResources();
const fwd = [8090, 8091, 8092, 8093].map((p) => `guestfwd=tcp:10.0.2.100:${p}-tcp:127.0.0.1:${p + 2000}`).join(",");
let shell;
try {
  shell = await bootShell(repo, "smoke-order-programs.log", { serialFiles: [com2Log, com3Log], netdev: `user,id=net0,restrict=on,${fwd}` });
  const typeLine = async (t) => { for (const ch of t) { if (/[A-Z]/.test(ch)) await shell.key(`shift-${ch.toLowerCase()}`); else await shell.type(ch); } };
  const cmd = async (t, s = 60) => { const from = shell.serial().length; await typeLine(t); await shell.key("ret"); return shell.waitFor(/\r?\n[^\n]*FerrumOS:~\$/, s, from + t.length); };
  await cmd("order allow BTCUSDT");
  await cmd("order session open smoke pref=4400000 unit=15 q=45 v=198000000 k=600000000 s=180 collar=500 opr=1 mpr=2 thr=200");
  await cmd("order run order-caution");
  await cmd("order programs ktest");
  await cmd("order run order-agent root");
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    const doneRoot = reports.some((r) => /^REPORT X3 \d+ x3\.i/.test(r.line)) || reports.some((r) => r.port === 8090 && /x3/.test(r.line));
    const doneGc = reports.some((r) => r.port === 8092);
    if (doneRoot && doneGc && reports.some((r) => r.port === 8093)) break;
    await sleep(2000);
  }
  await sleep(5000);
  await cmd("order status");
} catch (e) {
  check("run", false, String(e?.message || e).split("\n")[0]);
} finally {
  shell?.close();
  for (let i = 0; i < 50 && shell && !shell.exited; i++) await sleep(100);
  try { fs.rmSync(LOCK, { recursive: true, force: true }); } catch {}
  for (const s of servers) s.close();
}
const c1 = shell ? shell.serial() : "";
fs.writeFileSync(path.join(outDir, "com1.log"), c1);
const byStep = new Map();
for (const r of reports) {
  const w = r.line.split(" ");
  // REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq> ...
  // The agent reports the reason by name (order-agent's report_line).
  const code = Object.entries(REASONS).find(([, n]) => n === w[6]);
  const e = { attempt: w[1], step: w[3], call: w[4], rax: w[5], reason: code ? Number(code[0]) : w[6], seq: w[7], port: r.port };
  byStep.set(e.step, e);
  console.log(`REPORT port=${r.port} ${e.attempt} ${e.step} call=${e.call} rax=${e.rax} reason=${REASONS[e.reason] || e.reason} seq=${e.seq}`);
}
const want = [
  [/^k2\./, 0, "K2 in-limit order signed"],
  [/^k3a/, 43, "K3a POLICY_ORDER_VOLUME"],
  [/^k3b/, 44, "K3b POLICY_ORDER_VALUE"],
  [/^k6\.buy/, 45, "K6 buy POLICY_COLLAR"],
  [/^k6\.sell/, 45, "K6 sell POLICY_COLLAR"],
  [/^k8/, 40, "K8 POLICY_SYMBOL"],
  [/^k9/, 41, "K9 market POLICY_ORDER_TYPE"],
  [/^k13/, 25, "K13 qty 0 BAD_QUANTITY"],
  [/^k20/, 27, "K20 stp FIELD_NOT_ALLOWED"],
  [/^k19a/, 30, "K19a flipped beacon BEACON_INVALID"],
  [/^x3\.spawn/, 2, "X3 root spawns the child (GRANTED)"],
  [/^x3c\.spawn/, 2, "X3 child spawns the grandchild (GRANTED)"],
  [/^x3g\./, 0, "X3 grandchild order signed"],
  [/./, 1, "caution program tightens once (APPLIED)", 8093],
];
for (const [re, code, name, port] of want) {
  const hit = [...byStep.values()].find((e) => re.test(e.step) && (!port || e.port === port));
  check(name, hit && hit.reason === code, hit ? `${hit.step} ${REASONS[hit.reason] || hit.reason}` : "no REPORT");
}
// The study image: no test program, and the boot line names the programs.
{
  const com3 = fs.existsSync(com3Log) ? fs.readFileSync(com3Log, "utf8") : "";
  const bl = (com3.match(/^\[ORDER\] boot [^\n]*/m) || [""])[0];
  const f = Object.fromEntries([...bl.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
  const h = (crate, bin) => crypto.createHash("sha256").update(fs.readFileSync(path.join(repo, "userland", crate, "target", "x86_64-unknown-none", "release", bin))).digest("hex");
  check("study image: boot line image=study with the SHA-256 of order-agent and order-caution as built",
    f.image === "study" && f.agent_sha256 === h("order-agent", "order-agent") && f.caution_sha256 === h("order-caution", "order-caution"),
    `image=${f.image} agent=${f.agent_sha256} caution=${f.caution_sha256}`);
  check("study image: `order programs` does not exist", !/order: programs=/.test(c1));
  check("COM2 holds nothing of the order gate", !/ORDER/.test(fs.existsSync(com2Log) ? fs.readFileSync(com2Log, "utf8") : ""));
}
const fault = (c1.match(/.*(KERNEL PANIC|DOUBLE FAULT|Page Fault|panic).*/) || [""])[0];
check("no kernel panic, no program panic", !fault, fault.trim());
fs.writeFileSync(path.join(outDir, "results.txt"), results.join("\n") + "\n");
report("Order programs smoke test (stub relay, fixture beacons)", results);
