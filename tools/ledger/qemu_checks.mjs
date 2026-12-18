#!/usr/bin/env node
// The three launcher questions design 14.3 leaves to the first development
// run, answered on this machine with an image that has no ledger system
// calls yet. Reachability is tested with the kernel's existing network path:
// the heliox-daemon's net_test hook (`write /tmp/heliox-hooks/net_test
// <ip>:<port>/<path>`, then `ring3 init`), which makes one HTTP GET from ring 3.
//
//   node tools/ledger/qemu_checks.mjs --image <bootimage.bin> --out <dir>
//
// Writes <dir>/qemu_checks.json and prints a summary. Uses the QEMU lock.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootLedger, sleep } from "../../scripts/lib/qemu_ledger.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : d;
};
const image = arg("--image");
const out = path.resolve(arg("--out", path.join(REPO, "target", "ledger-qemu-checks")));
fs.mkdirSync(out, { recursive: true });
const events = [];
const ev = (e) => {
  events.push({ t: new Date().toISOString(), ...e });
  console.log(JSON.stringify(e));
};

// Host listeners: the relay port and two decoys the guest must not reach.
function listener(port, label) {
  const conns = [];
  const server = net.createServer((s) => {
    const c = { at: new Date().toISOString(), data: "" };
    conns.push(c);
    ev({ kind: "host_connection", label, port });
    // Answer every complete request on the connection and keep it open, as
    // the relay keeps its side open; count the requests per connection.
    c.requests = 0;
    s.on("data", (d) => {
      c.data += d.toString("latin1");
      while (c.data.includes("\r\n\r\n")) {
        c.data = c.data.slice(c.data.indexOf("\r\n\r\n") + 4);
        c.requests++;
        ev({ kind: "host_request", label, port, connection: conns.indexOf(c) + 1, request: c.requests });
        s.write(`HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n${label.slice(0, 8).padEnd(8, "_")}`);
      }
    });
    s.on("error", () => {});
  });
  return new Promise((r) => server.listen(port, "127.0.0.1", () => r({ server, conns, label, port })));
}

const relay = await listener(8090, "relay_ok");
const decoy = await listener(8092, "decoy_ok");
const signerDecoy = await listener(8091, "signr_ok");
const result = { image, image_sha256: null, questions: {}, probes: [] };
result.image_sha256 = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(image)).digest("hex");

let vm;
try {
  const fwdMode = arg("--fwd", "tcp");
  const guestFwd = fwdMode === "cmd" ? `tcp:10.0.2.100:8090-cmd:${process.execPath.replace(/\\/g, "/")} ${path.join(HERE, "relay_pipe.mjs").replace(/\\/g, "/")} 8090` : null;
  result.fwd_mode = fwdMode;
  vm = await bootLedger({ repo: REPO, image, outDir: out, guestFwd, log: (l) => ev({ kind: "launcher", text: l.slice(0, 300) }) });
  ev({ kind: "booted", accel: vm.accel, cpu: vm.cpu, boot_ms: vm.bootMs, relay_connections_at_boot: relay.conns.length });
  result.accel = vm.accel;
  result.cpu = vm.cpu;
  result.relay_connections_at_boot = relay.conns.length;

  // Question 2a: does -monitor stdio accept sendkey?
  const mark = vm.serial().length;
  const info = await vm.monitor("info version");
  await vm.type("echo monitorstdio");
  await vm.key("ret");
  let sendkeyWorks = false;
  try {
    await vm.waitFor("monitorstdio", 20, { from: mark });
    sendkeyWorks = true;
  } catch {}
  result.questions.monitor_stdio_sendkey = { works: sendkeyWorks, info_version: info.replace(/\(qemu\)/g, "").trim().slice(0, 200) };

  // One probe: write the trigger, make sure a daemon picks it up (init
  // respawns the daemon after each net_test exit, which may read the trigger
  // by itself), then read the result line of that daemon pid.
  const probe = async (target, label, { expectReach }) => {
    const from = vm.serial().length;
    const before = { relay: relay.conns.length, decoy: decoy.conns.length, signer: signerDecoy.conns.length };
    const running = new RegExp(`\\[pid (\\d+)\\] \\[heliox-daemon\\] running network test GET to ${target.replace(/\./g, "\\.")}/${label}`);
    await vm.type(`write /tmp/heliox-hooks/net_test ${target}/${label}`);
    await vm.key("ret");
    let started = "by a respawned daemon";
    try {
      await vm.waitFor(running, 12, { from });
    } catch {
      started = "after ring3 init";
      await vm.type("ring3 init");
      await vm.key("ret");
      try {
        await vm.waitFor(running, 40, { from });
      } catch {
        started = "never";
      }
    }
    let outcome = "daemon never ran the probe";
    if (started !== "never") {
      const pid = running.exec(vm.serial().slice(from))[1];
      const result = new RegExp(`\\[pid ${pid}\\] \\[heliox-daemon\\] net_test (response status: (\\d+), body: (\\S*)|failed: ([^\\r\\n]*))`);
      try {
        const text = await vm.waitFor(result, 60, { from });
        const m = result.exec(text);
        outcome = m[2] ? `status ${m[2]} body ${m[3]}` : `failed: ${m[4]}`;
      } catch {
        outcome = "no reply within 60 s (connection accepted by QEMU, nothing came back)";
      }
    }
    const m = /^status (\d+)/.exec(outcome);
    const p = {
      target, label, expectReach, started,
      outcome,
      host_new_connections: { relay: relay.conns.length - before.relay, decoy_8092: decoy.conns.length - before.decoy, decoy_8091: signerDecoy.conns.length - before.signer },
    };
    p.reached = !!m;
    ev({ kind: "probe", ...p });
    result.probes.push(p);
    await sleep(1500);
    return p;
  };

  // Question 1 and 3: the forward works with restrict=on, and serves a
  // second guest connection (or not).
  const p1 = await probe("10.0.2.100:8090", "first", { expectReach: true });
  if (process.argv.includes("--quick")) throw new Error("--quick: stopped after the first probe");
  const p2 = await probe("10.0.2.100:8090", "second", { expectReach: true });
  const p3 = await probe("10.0.2.100:8090", "third", { expectReach: true });
  // Isolation probes.
  await probe("10.0.2.2:8092", "hostport", { expectReach: false });
  await probe("10.0.2.2:8091", "signerport", { expectReach: false });
  await probe("10.0.2.100:8091", "fwdother", { expectReach: false });
  await probe("1.1.1.1:80", "outside", { expectReach: false });
  result.questions.restrict_on_with_guestfwd = {
    forward_reaches_relay: p1.reached,
    isolation: result.probes.filter((p) => !p.expectReach).map((p) => ({ target: p.target, reached: p.reached, host_connections: p.host_new_connections, outcome: p.outcome })),
  };
  result.questions.guestfwd_multiple_connections = {
    first: p1.reached, second: p2.reached, third: p3.reached,
    relay_connections_total: relay.conns.length,
  };

  // Question 2b: does -monitor stdio accept quit?
  const clean = await vm.quit();
  result.questions.monitor_stdio_sendkey.quit_exits_qemu = clean;
  ev({ kind: "quit", clean });
} catch (e) {
  ev({ kind: "error", error: String(e.stack || e.message) });
  result.error = String(e.message);
  try {
    vm?.kill();
  } catch {}
} finally {
  relay.server.close();
  decoy.server.close();
  signerDecoy.server.close();
  result.monitor_output_tail = vm ? vm.monitorOutput().slice(-1500) : null;
  result.qemu_stderr = vm ? vm.stderr().slice(-3000) : null;
  result.qemu_version = (vm?.monitorOutput() ?? "").match(/QEMU \d+\.\d+\.\d+/)?.[0] ?? null;
  fs.writeFileSync(path.join(out, "qemu_checks.json"), JSON.stringify({ result, events }, null, 2));
  console.log(JSON.stringify(result.questions, null, 2));
}
