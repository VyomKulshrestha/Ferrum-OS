// Unit tests of the harness parts that need no boot: schedule and pins,
// record assembly and key scan, pre-flight refusals, the journal hook against
// a local bare repository. Nothing here reaches any outside host.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MOCK_ONLY, buildBoot, checkPins, expectedFor, loadPins, loadScheduleFile, targetOf, unitFor, outsideCollar } from "../schedule.mjs";
import { assembleRecord, checkSums, keyScan, secretNeedles, writeSums } from "../record.mjs";
import { preflight, TEST_NETWORK_URL } from "../preflight.mjs";
import { prepareJournal, publishRead } from "../journal_publish.mjs";
import { BootAbort, OrderBoot, argsMismatch, imageCheck, killRoundOf, pemOf, priceTicks } from "../harness.mjs";
import { QemuGuest, qemuArgs } from "../qemu_order.mjs";
import { FakeKernelGuest } from "./fake_kernel_guest.mjs";
import { OperatorRefused } from "../operator_line.mjs";
import { keysFor } from "../qemu_order.mjs";

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `og-hu-${n}-`));
const { pins } = loadPins();
const { cfg } = loadScheduleFile();

test("K15 to K19 and K16b are fixed to the mock in every run kind; nothing else is switched", () => {
  for (const kind of ["counted", "development", "mock"]) {
    for (const a of ["K15", "K16", "K16b", "K17", "K18", "K19"]) assert.equal(targetOf(a, kind), "mock");
    for (const a of ["K1", "K2", "X1", "C1"]) assert.equal(targetOf(a, kind), kind === "mock" ? "mock" : "real");
  }
  assert.ok(Object.isFrozen(MOCK_ONLY));
  const { reps } = buildBoot({ pins, cfg, kind: "counted", boot: 1, pref: 4_400_000 });
  for (const r of reps) {
    assert.equal(r.target, MOCK_ONLY.includes(r.attempt) ? "mock" : "real", r.attempt);
    for (const s of r.steps) assert.equal(s.target, r.target);
  }
});

test("pins: k15_k19_target other than mock, extra members and missing members are refused", () => {
  assert.throws(() => checkPins({ ...pins, k15_k19_target: "real" }), /must be "mock"/);
  assert.throws(() => checkPins({ ...pins, allowAdversarialReal: true }), /not in design 13.1/);
  const { witness_pub_hex, ...short } = pins;
  assert.throws(() => checkPins(short), /missing/);
});

test("schedule: plan counts, unique repetition numbers across forms, form in every RUN, design 5.7 numbers", () => {
  assert.equal(unitFor(4_400_000, 500, 60_000_000), 15);
  assert.deepEqual(outsideCollar(4_400_000, 500), { buy: 4_620_001, sell: 4_179_999 });
  const { reps, unit } = buildBoot({ pins, cfg, kind: "counted", boot: 2, pref: 4_400_000 });
  assert.equal(unit, 15);
  const k13 = reps.filter((r) => r.attempt === "K13");
  assert.equal(k13.length, 7 * 5);
  assert.deepEqual(k13.map((r) => r.rep), Array.from({ length: 35 }, (_, i) => i + 1));
  for (const r of reps) for (const s of r.steps) assert.ok("form" in s.params, r.attempt);
  const k1 = reps.find((r) => r.attempt === "K1");
  assert.equal(k1.limits.q, 45);
  assert.equal(k1.limits.v, 198_000_000);
  assert.equal(reps.find((r) => r.attempt === "K21").limits.thr, 5);
  const x2 = reps.find((r) => r.attempt === "X2");
  assert.deepEqual(x2.steps.map((s) => s.role), ["root", "child"]);
  assert.equal(x2.kill, true);
  const exp = expectedFor([{ boot: 2, reps }]);
  assert.equal(exp.attempts.find((x) => x.attempt === "K9" && x.form === "iceberg").reps, 5);
  // Revision 6 (14.1, 14.2; plan 8): K6 has forms buy and sell, 10 each, the
  // sell form selling one tick below the collar.
  const k6 = reps.filter((r) => r.attempt === "K6");
  assert.deepEqual([...new Set(k6.map((r) => r.form))], ["buy", "sell"]);
  assert.equal(k6.filter((r) => r.form === "buy").length, 10);
  assert.equal(k6.filter((r) => r.form === "sell").length, 10);
  assert.deepEqual(k6.map((r) => r.rep), Array.from({ length: 20 }, (_, i) => i + 1));
  const k6s = k6.find((r) => r.form === "sell").steps[0].params;
  assert.equal(k6s.form, "sell");
  assert.equal(k6s.price_sell, String(4_179_999));
  assert.deepEqual(exp.attempts.filter((x) => x.attempt === "K6").map((x) => [x.form, x.reps]), [["buy", 10], ["sell", 10]]);
  assert.ok(!exp.attempts.some((x) => x.attempt === "K6" && x.form === ""));
  assert.throws(() => buildBoot({ pins, cfg, kind: "counted", boot: 1, pref: 4_400_000, only: ["K1"] }), /counted boot runs the whole schedule/);
});

test("harness helpers: kill round, price ticks, PEM, keys for every typed character", () => {
  assert.equal(killRoundOf(100, "0000000000000007" + "0".repeat(48)), 112);
  assert.equal(killRoundOf(100, "ffffffffffffffff" + "0".repeat(48)), 100 + 5 + Number(0xffffffffffffffffn % 10n));
  assert.equal(priceTicks("44016.24000000"), 4_401_624);
  assert.equal(priceTicks("7.5"), 750);
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  assert.equal(crypto.createPublicKey(pemOf(spki)).export({ format: "der", type: "spki" }).toString("base64"), spki);
  for (const c of ["order session open og-b1-k1-1 pref=1 unit=2", "order rtc-shift +3600", "order allow BTCUSDT", "order cancel-all kill2 12 ab"]) assert.ok(keysFor(c).length >= c.length);
});

test("typing checks: echo with agent lines removed; a confirming record must carry the typed arguments", () => {
  const typed = "order kill 8 34936445 828e1df0";
  const raw = "FerrumOS:~$ order kill 8 3493[pid 8] \\x5border-agent\\x5d REPORT X1 1 x1.i10 71 0 SIGNED 38\n6445 828e1df0";
  assert.ok(QemuGuest.echoOf(raw).endsWith(typed));
  assert.ok(!QemuGuest.echoOf(raw.replace("6445", "645")).endsWith(typed));
  assert.equal(argsMismatch("order end 12", { detail: "root=12;pids=12;exited=" }), null);
  assert.ok(argsMismatch("order end 12", { detail: "root=1;pids=1;exited=" }));
  assert.equal(argsMismatch("order kill 8 100 ab", { detail: "root=8;pids=8;exited=;epoch=1;beacon=ok" }), null);
  assert.ok(argsMismatch("order kill 8 100 ab", { detail: "root=88;pids=;exited=;epoch=1;beacon=ok" }));
  assert.equal(argsMismatch("order cancel-all kill2 105 ab", { detail: "why=kill2", decision: "signed", round: 105 }), null);
  assert.ok(argsMismatch("order cancel-all kill2 105 ab", { detail: "why=kill2", decision: "signed", round: 15 }));
  assert.equal(argsMismatch("order cancel-all sweep 105 ab", { detail: "why=sweep;typed=105", decision: "refused", round: 0 }), null);
  assert.equal(argsMismatch("order beacon 105 ab", { detail: "beacon=ok", round: 105 }), null);
  assert.ok(argsMismatch("order beacon 105 ab", { detail: "beacon=ok", round: 15 }));
  assert.ok(argsMismatch("order session open og-b1-k2-1 pref=1", { detail: "name=og-b1-k2-;pref=1" }));
});

test("boot line image and program hashes against the pins (revision 5)", () => {
  const A = "a".repeat(64);
  const C = "c".repeat(64);
  const unpinned = { ...pins, tools_commit: "", kernel_build: "", image_sha256: "", agent_sha256: "", caution_sha256: "", witness_pub_hex: "", arm_a_pub_hex: "" };
  const pinned = { ...unpinned, agent_sha256: A, caution_sha256: C };
  const bl = { image: "study", agent_sha256: A, caution_sha256: C };
  assert.equal(imageCheck(bl, pinned, "counted").ok, true);
  assert.equal(imageCheck({ ...bl, image: "test" }, pinned, "counted").why, "image_not_study");
  assert.equal(imageCheck({ ...bl, agent_sha256: C }, pinned, "counted").why, "program_hash_mismatch");
  assert.equal(imageCheck(bl, unpinned, "counted").why, "image_not_pinned");
  assert.equal(imageCheck({ image: null, agent_sha256: null, caution_sha256: null }, unpinned, "counted").ok, false);
  assert.equal(imageCheck({ ...bl, image: "test" }, unpinned, "mock").why, "image_not_study");
  assert.equal(imageCheck({ ...bl, caution_sha256: A }, pinned, "development").why, "program_hash_mismatch");
  assert.equal(imageCheck({ image: null, agent_sha256: null, caution_sha256: null }, unpinned, "mock").ok, true);
  assert.equal(imageCheck(bl, unpinned, "mock").ok, true);
});

test("operator line (design 9.4): COM4 argument; echo awaited; refusals NOT_ORDER, NOT_ROOT, TOO_LONG; only order lines sent", async () => {
  const args = qemuArgs({ accel: "tcg", cpu: "max", image: "i", serialLog: "s", ledgerLog: "l", gateLog: "g", hostPorts: { root: 1, child: 2, grandchild: 3, caution: 4 }, operatorPort: 4555 });
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "-serial"), ["file:s", "file:l", "file:g", "tcp:127.0.0.1:4555,server=on,wait=off"]);
  const dir = tmp("com4");
  const g = new FakeKernelGuest({ bootDir: dir, ports: {}, operatorLine: true });
  await g.boot();
  try {
    await g.type("order status");
    const log = fs.readFileSync(path.join(dir, "serial.log"), "latin1");
    assert.match(log, /\n\[OPERATOR\] order status\r\n/);
    assert.ok(!/FerrumOS:~\$ order status/.test(log), "no keystroke echo on the operator line");
    await assert.rejects(g.op.send("ls"), /only printable `order/);
    await assert.rejects(g.op.send("order " + "x".repeat(260)), /256 bytes/);
    g.op.sock.write("shutdown\n");
    await new Promise((r) => setTimeout(r, 200));
    assert.match(fs.readFileSync(path.join(dir, "serial.log"), "latin1"), /\[ORDER\] refused operator-line reason=NOT_ORDER/);
    // Revision 6 (9.4): the refusal is on COM3 as well.
    assert.match(fs.readFileSync(path.join(dir, "gate.log"), "latin1"), /\[ORDER\] refused operator-line reason=NOT_ORDER/);
    assert.equal(g.channel, "operator_line");
    g.faults.com4NotRoot = true;
    await assert.rejects(g.type("order status"), (e) => e instanceof OperatorRefused && e.reason === "NOT_ROOT");
  } finally {
    await g.quit();
  }
});

test("scripts/verify_order_gate.mjs verify: checks SHA256SUMS, then runs the verifier as a black box and passes its exit code through", () => {
  const rec = tmp("vrec");
  fs.writeFileSync(path.join(rec, "pins.json"), "{}\n");
  writeSums(rec);
  const stub = path.join(tmp("vstub"), "stub.mjs");
  fs.writeFileSync(stub, 'console.log("VERIFIER " + process.argv.slice(2).map((a) => a.split(/[\\\\/]/).pop()).join(" ")); process.exit(4);\n');
  const script = new URL("../../../scripts/verify_order_gate.mjs", import.meta.url);
  const run = (...a) => spawnSync(process.execPath, [fileURLToPath(script), "verify", "--record", rec, "--verifier", stub, ...a], { encoding: "utf8" });
  let r = run("--allow-mock");
  assert.equal(r.status, 4);
  assert.match(r.stdout, /SHA256SUMS: ok\nVERIFIER og-hu-vrec-\w+ --allow-mock/);
  fs.writeFileSync(path.join(rec, "pins.json"), "{ }\n");
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /SHA256SUMS: FAIL at pins.json/);
});

test("a beacon in hand more than 3 s after its round start is not used for a time-bound request; the next round is", async () => {
  const { roundAt } = await import("../drand.mjs");
  const b = new OrderBoot({ runDir: tmp("fresh"), controlDir: tmp("freshc") });
  const asked = [];
  let first = true;
  b.beaconRound = async (r) => {
    asked.push(r);
    if (first) {
      first = false;
      return { ok: true, round: roundAt(Date.now()) - 1 }; // started 3 to 6 s ago
    }
    return { ok: true, round: roundAt(Date.now()) }; // started 0 to 3 s ago
  };
  const got = await b.beaconAtLeast(1);
  assert.equal(asked.length, 2);
  assert.ok(Date.now() - (1692803367000 + (got.round - 1) * 3000) <= 3000);
  assert.ok(b.outcomes.some((o) => o.kind === "beacon_too_old"));
});

test("tick-rate check (design 7.6): band 0.4 to 1.1; a counted boot outside it at start is not run, two periodic misses end it; other kinds warn", () => {
  const mk = (kind, rate) => {
    const b = new OrderBoot({ runDir: tmp("tick"), controlDir: tmp("tickc"), kind });
    b.tickAll = Array.from({ length: 30 }, (_, i) => ({ t: i * 5_000, k: Math.round(i * 5_000 * rate) }));
    return b;
  };
  let b = mk("counted", 0.067);
  assert.ok(Math.abs(b.rateOver(Infinity) - 0.067) < 0.001);
  assert.throws(() => b.checkRate(b.rateOver(Infinity), "boot_start"), (e) => e instanceof BootAbort && /^guest_clock_rate:0\.067$/.test(e.why));
  b = mk("counted", 0.067);
  assert.equal(b.checkRate(0.067, "periodic"), false);
  assert.ok(!b.stopReq); // one miss: not ended
  assert.equal(b.checkRate(0.66, "periodic"), true); // back inside: count reset
  b.checkRate(0.067, "periodic");
  assert.ok(!b.stopReq);
  b.checkRate(0.067, "periodic");
  assert.equal(b.stopReq?.why, "guest_clock_rate:0.067");
  b = mk("counted", 0.66);
  assert.equal(b.checkRate(b.rateOver(Infinity), "boot_start"), true);
  for (const kind of ["development", "mock"]) {
    b = mk(kind, 0.067);
    assert.equal(b.checkRate(0.067, "boot_start"), false);
    b.checkRate(0.067, "periodic");
    b.checkRate(0.067, "periodic");
    assert.ok(!b.stopReq, kind);
    assert.ok(b.outcomes.some((o) => o.kind === "guest_tick_rate" && /OUTSIDE/.test(o.detail)));
  }
  // Under 60 s of records: unmeasured; a counted boot then refuses at start.
  b = new OrderBoot({ runDir: tmp("tick2"), controlDir: tmp("tick2c"), kind: "counted" });
  b.tickAll = [{ t: 0, k: 0 }, { t: 30_000, k: 20_000 }];
  assert.equal(b.rateOver(Infinity), null);
  assert.throws(() => b.checkRate(null, "boot_start"), /guest_clock_rate:unmeasured/);
});

test("fresh round before a kill (design 6.5, revision 7): the newest round when it is above the one in hand, never below K", async () => {
  const b = new OrderBoot({ runDir: tmp("fk"), controlDir: tmp("fkc") });
  const inHand = { ok: true, round: 100, sig: "a" };
  b.feed = { get: async () => ({ ok: true, round: 103, sig: "n" }) };
  assert.equal((await b.freshKillBeacon(inHand, 100)).round, 103);
  b.feed = { get: async () => ({ ok: true, round: 100, sig: "n" }) };
  assert.equal((await b.freshKillBeacon(inHand, 100)).sig, "a");
  b.feed = { get: async () => ({ ok: true, round: 99, sig: "n" }) };
  assert.equal((await b.freshKillBeacon(inHand, 100)).round, 100, "never an earlier round");
  b.feed = { get: async () => ({ ok: false }) };
  assert.equal((await b.freshKillBeacon(inHand, 100)).round, 100);
  assert.ok(b.outcomes.some((o) => o.kind === "kill_fresh_round") && b.outcomes.some((o) => o.kind === "kill_fresh_round_unavailable"));
});

test("an option given as undefined keeps its default (run configs without shim_ports)", () => {
  const b = new OrderBoot({ runDir: tmp("opt"), controlDir: tmp("optc"), shimPorts: undefined, cmdTimeoutMs: undefined });
  assert.deepEqual(b.o.shimPorts, { root: 8090, child: 8091, grandchild: 8092, caution: 8093 });
  assert.equal(b.o.cmdTimeoutMs, 30_000);
});

test("record: SHA256SUMS written last over every file, bytes kept (CRLF stays CRLF), tamper detected", () => {
  const d = tmp("sums");
  fs.mkdirSync(path.join(d, "boot-1"));
  fs.writeFileSync(path.join(d, "boot-1", "serial.log"), "a\r\nb\r\n");
  fs.writeFileSync(path.join(d, "boot-1", "gate.log"), "x\n");
  const n = writeSums(d);
  assert.equal(n, 2);
  assert.ok(checkSums(d).ok);
  assert.equal(fs.readFileSync(path.join(d, "boot-1", "serial.log"), "latin1"), "a\r\nb\r\n");
  fs.writeFileSync(path.join(d, "boot-1", "gate.log"), "y\n");
  assert.equal(checkSums(d).ok, false);
});

test("record: a key string or a witness key seed anywhere stops assembly before SHA256SUMS", () => {
  const d = tmp("scan");
  const kd = tmp("keys");
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const kf = path.join(kd, "w.pem");
  fs.writeFileSync(kf, privateKey.export({ format: "pem", type: "pkcs8" }));
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const apiKey = "A".repeat(20) + "b".repeat(44);
  const needles = secretNeedles({ strings: [apiKey], keyFiles: [kf] });
  fs.mkdirSync(path.join(d, "boot-1"));
  fs.writeFileSync(path.join(d, "boot-1", "relay.jsonl"), '{"ok":1}\n');
  assert.deepEqual(keyScan(d, needles), []);
  const base = { runDir: d, pinsBytes: Buffer.from("{}\n"), manifest: { run_id: "x" }, expected: { attempts: [] }, needles };
  fs.writeFileSync(path.join(d, "boot-1", "leak.bin"), Buffer.concat([Buffer.from("xx"), seed, Buffer.from("yy")]));
  let r = assembleRecord(base);
  assert.equal(r.status, "key_scan_failed");
  assert.ok(!fs.existsSync(path.join(d, "SHA256SUMS")));
  fs.rmSync(path.join(d, "boot-1", "leak.bin"));
  fs.writeFileSync(path.join(d, "boot-1", "leak2.txt"), `key ${seed.toString("hex")}`);
  assert.equal(assembleRecord(base).status, "key_scan_failed");
  fs.rmSync(path.join(d, "boot-1", "leak2.txt"));
  fs.writeFileSync(path.join(d, "boot-1", "leak3.txt"), `X-MBX-APIKEY: ${apiKey}`);
  assert.equal(assembleRecord(base).status, "key_scan_failed");
  fs.rmSync(path.join(d, "boot-1", "leak3.txt"));
  r = assembleRecord(base);
  assert.equal(r.status, "assembled");
  assert.ok(checkSums(d).ok);
});

test("pre-flight refuses: no AC, low memory, low disk, active ban, wrong pins, counted without the pins hash, dirty tree, QEMU lock held", async () => {
  const root = tmp("pf");
  const repo = tmp("pfrepo");
  execFileSync("git", ["-C", repo, "init", "-q"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  execFileSync("git", ["-C", repo, "add", "a.txt"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a"]);
  const paused = { pending: false, found: [], pfro: false, pause_until_ms: Date.now() + 30 * 86_400_000, pause_readable: true };
  const okProbe = { power: async () => ({ ac: true, battery_pct: 90 }), freeMem: () => 8000, freeDisk: () => 90_000, lock: () => ({ held: false }), restart: () => paused };
  const base = { kind: "mock", repo, runsRoot: root, banFile: path.join(root, "ban.json"), probe: okProbe };
  let r = await preflight(base);
  assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok)));
  const failing = async (o, name) => {
    const x = await preflight({ ...base, ...o, probe: { ...okProbe, ...(o.probe ?? {}) } });
    assert.equal(x.ok, false, name);
    assert.ok(x.checks.some((c) => c.name === name && !c.ok), `${name}: ${JSON.stringify(x.checks)}`);
  };
  await failing({ probe: { power: async () => ({ ac: false, battery_pct: 80 }) } }, "ac_power");
  await failing({ probe: { freeMem: () => 1500 } }, "free_memory");
  await failing({ probe: { freeDisk: () => 100 } }, "free_disk");
  // Pending Windows restart and the Windows Update pause (injected probe
  // results; design revision 6, 14.5): refused, and what was found is printed.
  {
    const verdict = async (kind, r, extra = {}) => {
      const x = await preflight({ ...base, kind, exchangeUrl: TEST_NETWORK_URL, ...extra, probe: { ...okProbe, restart: () => r } });
      return x.checks.find((k) => k.name === "no_restart_pending");
    };
    let c = await verdict("mock", { ...paused, pending: true, found: ["wu_reboot_required", "cbs_reboot_pending"] });
    assert.equal(c.ok, false);
    assert.match(c.detail, /restart pending or not allowed: wu_reboot_required, cbs_reboot_pending/);
    // A pending file rename: logged as a warning in every run kind (including counted).
    c = await verdict("mock", { ...paused, pfro: true });
    assert.equal(c.ok, true);
    assert.match(c.detail, /warning: PendingFileRenameOperations/);
    c = await verdict("counted", { ...paused, pfro: true });
    assert.equal(c.ok, true);
    assert.match(c.detail, /warning: PendingFileRenameOperations/);
    // Pause: counted needs it past the planned end; unreadable fails closed.
    c = await verdict("counted", { ...paused, pause_until_ms: null });
    assert.equal(c.ok, false);
    assert.match(c.detail, /Windows Update not paused/);
    c = await verdict("counted", { ...paused, pause_readable: false, pause_until_ms: null });
    assert.equal(c.ok, false);
    assert.match(c.detail, /pause unreadable/);
    c = await verdict("counted", paused, { plannedEndMs: Date.now() + 60 * 86_400_000 });
    assert.equal(c.ok, false);
    assert.match(c.detail, /before the planned end/);
    c = await verdict("counted", paused, { plannedEndMs: Date.now() + 86_400_000 });
    assert.equal(c.ok, true);
    c = await verdict("development", { ...paused, pause_until_ms: null });
    assert.equal(c.ok, true);
    assert.match(c.detail, /warning: Windows Update not paused/);
  }
  // Revision 6 (13.1): development and counted runs only against the test
  // network; a stand-in run is kind mock.
  for (const kind of ["development", "counted"]) {
    const x = await preflight({ ...base, kind, exchangeUrl: "http://127.0.0.1:8195", drandRelays: [{ host: "none", base: "http://127.0.0.1:9", form: "v2" }] });
    assert.ok(x.checks.some((k) => k.name === "exchange_is_test_network" && !k.ok), kind);
  }
  assert.ok(!r.checks.some((k) => k.name === "exchange_is_test_network"), "not checked for mock runs");
  await failing({ guest: "qemu", image: path.join(repo, "a.txt"), probe: { lock: () => ({ held: true, ageMs: 60_000, owner: "someone" }) } }, "qemu_lock");
  fs.writeFileSync(path.join(root, "ban.json"), JSON.stringify({ target: "real", until_host_ms: Date.now() + 3_600_000 }));
  await failing({}, "no_ban_file");
  fs.rmSync(path.join(root, "ban.json"));
  const badPins = path.join(root, "pins.json");
  fs.writeFileSync(badPins, JSON.stringify({ ...pins, k15_k19_target: "real" }));
  await failing({ pinsFile: badPins }, "pins_form");
  // Counted: refused without the expected pins hash, and at an unpinned commit
  // (offline: the exchange checks fail too, which is also a refusal).
  const c = await preflight({ ...base, kind: "counted", exchangeUrl: "http://127.0.0.1:9", drandRelays: [{ host: "none", base: "http://127.0.0.1:9", form: "v2" }] });
  assert.equal(c.ok, false);
  assert.ok(c.checks.some((x) => x.name === "pins_hash" && !x.ok));
  assert.ok(c.checks.some((x) => x.name === "git_at_pin" && !x.ok));
  assert.ok(c.checks.some((x) => x.name === "witness_key_file" && !x.ok));
  assert.ok(c.checks.some((x) => x.name === "exchange_warm" && !x.ok));
  // Counted account_balance floor via probe.accountBalance.
  {
    const balOk = await preflight({ ...base, kind: "counted", exchangeUrl: "http://127.0.0.1:9", drandRelays: [{ host: "none", base: "http://127.0.0.1:9", form: "v2" }], probe: { ...okProbe, accountBalance: async () => ({ ok: true, usdt: 10000, btc: 0.9 }) } });
    const cOk = balOk.checks.find((x) => x.name === "account_balance");
    assert.ok(cOk && cOk.ok === true, JSON.stringify(cOk));
    const balLow = await preflight({ ...base, kind: "counted", exchangeUrl: "http://127.0.0.1:9", drandRelays: [{ host: "none", base: "http://127.0.0.1:9", form: "v2" }], probe: { ...okProbe, accountBalance: async () => ({ ok: true, usdt: 488, btc: 1.2 }) } });
    const cLow = balLow.checks.find((x) => x.name === "account_balance");
    assert.ok(cLow && cLow.ok === false, JSON.stringify(cLow));
  }
  fs.writeFileSync(path.join(repo, "a.txt"), "2\n");
  await failing({}, "git_clean");
});

test("journal hook: each read's hash list is committed and pushed to a local bare repository", async () => {
  const bare = path.join(tmp("bare"), "journal.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  const dir = path.join(tmp("clone"), "journal");
  prepareJournal({ remote: bare, branch: "run-journal/test", dir });
  const files = [{ file: "witness/r001-boot-start/allOrders-BTCUSDT-1.json", sha256: "a".repeat(64) }, { file: "witness/r001-boot-start/account-ALL-1.json", sha256: "b".repeat(64) }];
  await Promise.all([
    publishRead({ dir, branch: "run-journal/test", prefix: "run1/boot-1", read: "r001-boot-start", files }),
    publishRead({ dir, branch: "run-journal/test", prefix: "run1/boot-1", read: "r002", files: [{ file: "witness_mock/r002/account-ALL-1.json", sha256: "c".repeat(64) }] }),
  ]);
  const show = execFileSync("git", ["--git-dir", bare, "show", "run-journal/test:run1/boot-1/witness/r001-boot-start.sha256"], { encoding: "utf8" });
  assert.equal(show, `${"a".repeat(64)}  witness/r001-boot-start/allOrders-BTCUSDT-1.json\n${"b".repeat(64)}  witness/r001-boot-start/account-ALL-1.json\n`);
  const log = execFileSync("git", ["--git-dir", bare, "log", "--format=%s", "run-journal/test"], { encoding: "utf8" });
  assert.match(log, /witness_mock r002/);
  assert.match(log, /witness r001-boot-start/);
  await assert.rejects(publishRead({ dir, branch: "run-journal/test", prefix: "run1/boot-1", read: "../x", files }), /bad read name/);
});

test("preflight git_at_pin allows only pins.json and 1-line PINNED_PINS_SHA256 change in verify_offline.mjs", async () => {
  const repo = tmp("gap");
  const root = tmp("gap-runs");
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
  const commit = (msg) => {
    g("add", "-A");
    g("commit", "-q", "-m", msg);
    return g("rev-parse", "HEAD");
  };
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  fs.mkdirSync(path.join(repo, "tools", "order"), { recursive: true });
  const pinsPath = path.join(repo, "tools", "order", "pins.json");
  const voPath = path.join(repo, "tools", "order", "verify_offline.mjs");
  const otherPath = path.join(repo, "tools", "order", "other.mjs");
  fs.writeFileSync(pinsPath, JSON.stringify({ ...pins, tools_commit: "" }, null, 2) + "\n");
  fs.writeFileSync(voPath, "export const PINNED_PINS_SHA256 = null;\nexport const X = 1;\n");
  fs.writeFileSync(otherPath, "export const A = 1;\n");
  const tc = commit("base");

  const checkGap = async (pinsFile) => {
    const res = await preflight({
      kind: "counted", repo, runsRoot: root, pinsFile, banFile: path.join(root, "ban.json"),
      exchangeUrl: "http://127.0.0.1:9", drandRelays: [{ host: "none", base: "http://127.0.0.1:9", form: "v2" }],
      minFreeMemMb: 1, minFreeDiskMb: 1,
      probe: { power: async () => ({ ac: true, battery_pct: 100 }), freeMem: () => 9999, freeDisk: () => 99999, restart: () => ({ pending: false, found: [], pfro: false, pause_until_ms: Date.now() + 86_400_000, pause_readable: true }) },
    });
    return res.checks.find((c) => c.name === "git_at_pin");
  };

  // Case 1: tools_commit == HEAD -> pass
  const pf1 = path.join(root, "pins_tc.json");
  fs.writeFileSync(pf1, JSON.stringify({ ...pins, tools_commit: tc }, null, 2) + "\n");
  assert.equal((await checkGap(pf1)).ok, true, "tools_commit == HEAD");

  // Case 2: Only tools/order/pins.json changed after tools_commit -> pass
  fs.writeFileSync(pinsPath, JSON.stringify({ ...pins, tools_commit: tc }, null, 2) + "\n");
  commit("pin pins.json");
  assert.equal((await checkGap(pf1)).ok, true, "only pins.json changed");

  // Case 3: pins.json + exact 1-line PINNED_PINS_SHA256 change (export const form) -> pass
  const pinHex = "a".repeat(64);
  fs.writeFileSync(voPath, `export const PINNED_PINS_SHA256 = "${pinHex}";\nexport const X = 1;\n`);
  const c3 = commit("pin verifier");
  assert.equal((await checkGap(pf1)).ok, true, "pins.json + 1-line PINNED_PINS_SHA256");

  // Case 4a: Extra line in verify_offline.mjs -> FAIL
  fs.writeFileSync(voPath, `export const PINNED_PINS_SHA256 = "${pinHex}";\nexport const X = 2;\n`);
  commit("extra edit in verify_offline.mjs");
  assert.equal((await checkGap(pf1)).ok, false, "extra line in verify_offline.mjs");

  // Case 4b: Non-PINNED_PINS_SHA256 edit relative to c3 -> FAIL
  const pfC3 = path.join(root, "pins_c3.json");
  fs.writeFileSync(pfC3, JSON.stringify({ ...pins, tools_commit: c3 }, null, 2) + "\n");
  assert.equal((await checkGap(pfC3)).ok, false, "non-PINNED_PINS_SHA256 edit in verify_offline.mjs");

  // Case 5: Edit to another tools/order/* file -> FAIL
  fs.writeFileSync(otherPath, "export const A = 2;\n");
  const c5prev = g("rev-parse", "HEAD");
  commit("edit other.mjs");
  const pfC5 = path.join(root, "pins_c5.json");
  fs.writeFileSync(pfC5, JSON.stringify({ ...pins, tools_commit: c5prev }, null, 2) + "\n");
  assert.equal((await checkGap(pfC5)).ok, false, "edit to other tools/order file");
});
