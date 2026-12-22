// Order gate run driver and its command line (plan 9.1, 13). Node built-ins only.
//
//   node tools/order/run_boot.mjs start  --config <run.json>   detached start
//   node tools/order/run_boot.mjs run    --control <dir>       the run itself (foreground)
//   node tools/order/run_boot.mjs status --control <dir>
//   node tools/order/run_boot.mjs stop   --control <dir>       clean end after the current repetition
//   node tools/order/run_boot.mjs pause|resume --control <dir>
//   node tools/order/run_boot.mjs abort  --control <dir>       end the boot now (abort event)
//   node tools/order/run_boot.mjs kill   --control <dir>       stop the process tree (last resort)
//   node tools/order/run_boot.mjs report-dead --control <dir>  a DIED run: note beside it and in the journal
//   node tools/order/run_boot.mjs preflight --config <run.json>
//
// Folders: <runs_root>/<run_id>/ is the record (design 13.1) and nothing else;
// <runs_root>/<run_id>.control/ holds what is not record: config.json,
// pid.json, heartbeat.json (every 10 s), final.json, harness_console.log,
// witness logs and stop files, pause/stop/abort files, the mock's keys.
//
// Detached start: on Windows the run process is created through WMI
// (Win32_Process.Create), so its parent is the WMI provider host, not the
// shell that typed `start`. It is outside that shell's job object and console:
// cancelling the session, closing the terminal or killing the caller's
// process tree does not reach it (the ledger study lost a counted run that
// way). Elsewhere: spawn detached + unref.
//
// A run that dies (no final.json, process gone) is never resumed into: `start`
// refuses an existing run folder, `status` reports DIED and the folder stays
// as evidence; the counted run starts again from boot 1 under a new run id
// (plan reading 5).
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OrderBoot } from "./harness.mjs";
import { loadPins, loadScheduleFile, buildBoot, expectedFor } from "./schedule.mjs";
import { assembleRecord, secretNeedles } from "./record.mjs";
import { preflight, readPower, freeDiskMb, readRestartPending, restartVerdict } from "./preflight.mjs";
import { prepareJournal } from "./journal_publish.mjs";
import { QemuGuest } from "./qemu_order.mjs";
import { runArmA } from "./arm_a.mjs";
import { DEFAULT_RELAYS, QUICKNET_CHAIN } from "./drand.mjs";
import { bridgeFactoryFor } from "./llm_boot.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The planned end of a run, for the Windows Update pause check (design 14.5):
// `planned_end_ms` from the config, else now plus 4 hours per boot.
// The key description the owner registers for a boot (harness key step).
export const KEY_DESCRIPTION = /^[0-9A-Za-z_-]{1,20}$/;
export const keyDescription = (runId, boot) => `og-boot-${runId}-${boot}`;

export function plannedEndOf(cfg, now = Date.now()) {
  return Number.isFinite(cfg.planned_end_ms) ? cfg.planned_end_ms : now + (cfg.boots ?? 3) * 4 * 3_600_000;
}
export function controlDirOf(cfg) {
  return path.join(cfg.runs_root, `${cfg.run_id}.control`);
}
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// ---------------------------------------------------------------- start
export function prepareRun(cfg) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(cfg.run_id ?? "")) throw new Error("run_id: [A-Za-z0-9._-]{1,64}");
  if (!["counted", "development", "mock"].includes(cfg.kind)) throw new Error("kind: counted, development or mock");
  const runDir = path.join(cfg.runs_root, cfg.run_id);
  const ctl = controlDirOf(cfg);
  if (fs.existsSync(runDir) || fs.existsSync(ctl)) throw new Error(`run ${cfg.run_id} exists; a run is never resumed or reused, start a new run id`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.writeFileSync(path.join(ctl, "config.json"), JSON.stringify(cfg, null, 2) + "\n");
  return { runDir, ctl };
}

export function launchDetached(ctl, { launcher = process.platform === "win32" ? "wmi" : "spawn", node = process.execPath } = {}) {
  const script = fileURLToPath(import.meta.url);
  if (launcher === "wmi") {
    const q = (s) => s.replace(/'/g, "''");
    const cmdLine = `"${node}" "${script}" run --control "${ctl}"`;
    const ps = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${q(cmdLine)}'; CurrentDirectory = '${q(REPO)}' }; "$($r.ReturnValue) $($r.ProcessId)"`;
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true }).trim();
    const [rv, pid] = out.split(/\s+/).map(Number);
    if (rv !== 0 || !pid) throw new Error(`Win32_Process.Create failed: ${out}`);
    return pid;
  }
  const child = spawn(node, [script, "run", "--control", ctl], { detached: true, stdio: "ignore", cwd: REPO, windowsHide: true });
  child.unref();
  return child.pid;
}

// Pins of a development or mock record (design revision 7, 13.1, J Q67):
// every member says what ran. tools_commit is the commit the harness ran
// from; kernel_build, agent_sha256 and caution_sha256 are the boot lines'
// (left empty, "not pinned", if boots disagree or none printed them);
// image_sha256 the boot image file's; witness_pub_hex the exchange witness's
// key in development records and "" in mock records; arm_a_pub_hex arm A's key
// when arm_a/ exists, else "". Fixed members keep the tools file's values. A
// counted record keeps the amendment's pins file byte for byte.
const pubHexOf = (keyFile) => {
  try {
    return crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(keyFile))).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
  } catch {
    return "";
  }
};
export function filledPins(pins, { repo, image, bootLines, kind, witnessKeyFile, armAKeyFile, armA }) {
  let commit = "";
  try {
    commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {}
  const same = (k) => {
    const v = [...new Set(bootLines.filter(Boolean).map((b) => b[k] ?? ""))];
    return v.length === 1 ? v[0] : "";
  };
  return {
    ...pins,
    tools_commit: commit,
    kernel_build: same("kernel_build"),
    image_sha256: image && fs.existsSync(image) ? crypto.createHash("sha256").update(fs.readFileSync(image)).digest("hex") : "",
    witness_pub_hex: kind === "development" && witnessKeyFile ? pubHexOf(witnessKeyFile) : "",
    arm_a_pub_hex: armA && armAKeyFile ? pubHexOf(armAKeyFile) : "",
    agent_sha256: same("agent_sha256"),
    caution_sha256: same("caution_sha256"),
  };
}

// ---------------------------------------------------------------- run
function guestFactoryFor(cfg, ctl, hooks = {}) {
  if (cfg.guest === "fake") {
    return async () => {
      const { FakeKernelGuest } = await import(pathToFileURL(path.join(HERE, "test", "fake_kernel_guest.mjs")).href);
      return ({ bootDir, hostPorts }) => new FakeKernelGuest({ bootDir, ports: hostPorts, faults: hooks.guestFaults ?? cfg.test?.faults ?? {}, operatorLine: cfg.operator_line !== false });
    };
  }
  return async () => ({ bootDir, hostPorts, say }) => new QemuGuest({ bootDir, image: cfg.image, hostPorts, memory: cfg.qemu_memory ?? "2048M", operatorLine: cfg.operator_line !== false, owner: `og/harness run ${cfg.run_id} pid ${process.pid}`, onAc: async () => (await readPower()).ac, log: say });
}

async function fakeDrandFor(cfg) {
  if (cfg.drand !== "fake") return { relays: null, close: async () => {} };
  const { FakeDrand } = await import(pathToFileURL(path.join(HERE, "test", "fake_guest.mjs")).href);
  const d = new FakeDrand();
  const port = await d.listen();
  return { fake: d, relays: [{ host: "fake-drand", base: `http://127.0.0.1:${port}`, form: "v2" }], close: () => d.close() };
}

async function fetchChainInfo(relays) {
  const out = {};
  for (const r of relays) {
    try {
      const res = await fetch(`${r.base}/${QUICKNET_CHAIN}/info`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) out[r.host] = Buffer.from(await res.arrayBuffer());
    } catch {}
  }
  return out;
}

// hooks: in-process test seams (functions), mock runs only.
export async function runFromControl(ctl, hooks = {}) {
  const cfg = JSON.parse(fs.readFileSync(path.join(ctl, "config.json"), "utf8"));
  const runDir = path.join(cfg.runs_root, cfg.run_id);
  const say = (m) => fs.appendFileSync(path.join(ctl, "harness_console.log"), `${new Date().toISOString()} ${m}\n`);
  // A control folder that already ran (dead, finished or running) is never
  // run again: a dead run's folder is kept as found (design revision 6, 14.5).
  for (const f of ["pid.json", "final.json"]) if (fs.existsSync(path.join(ctl, f))) throw new Error(`${f} exists in ${ctl}: a run is never resumed into; start a new run id`);
  fs.writeFileSync(path.join(ctl, "pid.json"), JSON.stringify({ pid: process.pid, started_t_host_ms: Date.now() }) + "\n");
  let current = null;
  // Last line of defence: an error that escaped the engine ends the boot
  // cleanly (abort, clean end, record) instead of killing the run process.
  process.on("unhandledRejection", (e) => {
    say(`unhandled rejection: ${e?.stack ?? e}`);
    current?.fail(`internal:${String(e?.message ?? e).slice(0, 60)}`);
  });
  process.on("uncaughtException", (e) => {
    say(`uncaught exception: ${e?.stack ?? e}`);
    current?.fail(`internal:${String(e?.message ?? e).slice(0, 60)}`);
  });
  let boots = [];
  let beatFailed = false;
  const beat = () => {
    const hb = { pid: process.pid, t_host_ms: Date.now(), run_id: cfg.run_id, boot: current?.o.boot ?? null, phase: current?.state.phase ?? "between_boots", attempt: current?.state.attempt ?? null, rep: current?.state.rep ?? null, qemu_pid: current?.guest?.pid ?? null, witness_pids: (current?.witnesses ?? []).map((w) => w.child.pid), boots };
    // The heartbeat must never end a run. full3 (2026-12-19 10:55 IST) was
    // aborted at X1 rep 4 by an uncaught EPERM from this rename (Windows
    // refuses to replace a file another process holds open at that moment;
    // a status reader, the indexer or a virus scanner). A failed rename is
    // retried, then the file is written in place; a failure is reported once.
    const tmp = path.join(ctl, "heartbeat.json.tmp");
    const body = JSON.stringify(hb) + "\n";
    const rename = hooks.renameSync ?? fs.renameSync;
    try {
      fs.writeFileSync(tmp, body);
      let err = null;
      for (let i = 0; i < 5; i++) {
        try {
          rename(tmp, path.join(ctl, "heartbeat.json"));
          err = null;
          break;
        } catch (e) {
          err = e;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
      if (err) {
        fs.writeFileSync(path.join(ctl, "heartbeat.json"), body);
        throw err;
      }
    } catch (e) {
      if (!beatFailed) say(`OUTCOME heartbeat_write_retry ${e?.code ?? e?.message ?? e} (written in place; reported once)`);
      beatFailed = true;
    }
  };
  beat();
  const hbTimer = setInterval(beat, cfg.heartbeat_ms ?? 10_000);
  let final = { status: "error", why: null };
  // hooks.restartProbe: in-process test seam (any kind); cfg.test.probe_ok
  // stubs it for mock runs only.
  const restartProbe = hooks.restartProbe ?? (cfg.kind === "mock" && cfg.test?.probe_ok ? () => ({ pending: false, found: [], pfro: false, pause_until_ms: Date.now() + 7 * 86_400_000, pause_readable: true }) : readRestartPending);
  const plannedEndMs = plannedEndOf(cfg);
  const drand = await fakeDrandFor(cfg);
  hooks.onDrand?.(drand);
  try {
    const pins = loadPins(cfg.pins_file ?? undefined);
    const sched = loadScheduleFile(cfg.schedule_file ?? undefined);
    const scheduleCfg = { ...sched.cfg, ...(cfg.schedule_overrides ?? {}) };
    const banFile = cfg.ban_file ?? path.join("C:/Users/marcu/Videos/og-locks", "exchange_ban.json");
    const relays = drand.relays ?? DEFAULT_RELAYS;
    say(`run ${cfg.run_id} kind=${cfg.kind} pins ${pins.sha256}`);
    // The Node binary every study process of this run uses (children are started with process.execPath).
    say(`node ${process.version} ${process.execPath}`);
    // The test network site takes key descriptions of [0-9A-Za-z_-]{1,20}; a
    // run whose og-boot-<run id>-<boot> does not fit is refused before anything
    // starts (c261220e-b4 would have been 21 characters).
    if (cfg.kind === "counted" || cfg.kind === "development") {
      const fb = cfg.first_boot ?? 1;
      for (let boot = fb; boot < fb + (cfg.boots ?? 3); boot++) {
        const d = keyDescription(cfg.run_id, boot);
        if (!KEY_DESCRIPTION.test(d)) {
          say(`refused: key description ${d} is ${d.length} characters; the site takes ${KEY_DESCRIPTION}`);
          final = { status: "refused", why: "key_description_too_long" };
          return final;
        }
      }
    }
    const pf = await preflight({
      kind: cfg.kind, repo: cfg.repo ?? REPO, runsRoot: cfg.runs_root, pinsFile: cfg.pins_file, expectPinsSha256: cfg.expect_pins_sha256, image: cfg.image, guest: cfg.guest,
      exchangeUrl: cfg.exchange_url ?? "https://testnet.binance.vision", witnessKeyFile: cfg.witness?.key_file, witnessApiKeyFile: cfg.witness?.api_key_file, banFile, drandRelays: relays,
      journalRemote: cfg.journal?.remote, plannedEndMs,
      // Test seams, honoured for mock runs only.
      ...(cfg.kind === "mock" ? { ...(cfg.test?.preflight ?? {}), ...(cfg.test?.probe_ok ? { probe: { power: async () => ({ ac: true, battery_pct: 100 }), restart: restartProbe } } : {}) } : {}),
      ...(hooks.restartProbe && !(cfg.kind === "mock" && cfg.test?.probe_ok) ? { probe: { restart: hooks.restartProbe } } : {}),
    });
    for (const c of pf.checks) say(`preflight ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
    fs.writeFileSync(path.join(ctl, "preflight.json"), JSON.stringify(pf, null, 2) + "\n");
    if (!pf.ok) {
      final = { status: "refused", why: pf.checks.filter((c) => !c.ok).map((c) => c.name).join(",") };
      return final;
    }
    const journal = cfg.journal ? prepareJournal({ remote: cfg.journal.remote, branch: cfg.journal.branch, dir: path.join(ctl, "journal") }) : null;
    const chainInfo = await fetchChainInfo(relays);
    // Arm A (plan 5): its own window on the real test network before boot 1,
    // then its key is deleted on the site; boot 1 waits for that marker.
    if (cfg.arm_a && cfg.kind === "mock") {
      // Dry run of arm A: a mock exchange in this process stands in for the
      // test network; arm A's key and a witness key are made per run in the
      // control folder and registered on it (never on the network).
      const { MockExchange } = await import("./mock_exchange.mjs");
      const m = new MockExchange({ journal: path.join(ctl, "arm_a_mock_exchange.jsonl") });
      const { port } = await m.listen(0, null);
      const mk = (perm, name) => {
        const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
        const keyFile = path.join(ctl, `${name}_key.pem`);
        fs.writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }));
        const apiKeyFile = path.join(ctl, `${name}_apikey.txt`);
        fs.writeFileSync(apiKeyFile, m.registerKey({ pem: publicKey.export({ format: "pem", type: "spki" }), permissions: perm, description: name }) + "\n");
        return { keyFile, apiKeyFile };
      };
      const ak = mk(["TRADE", "USER_DATA"], "arm_a_mock");
      const wk = mk(["USER_DATA"], "arm_a_mock_witness");
      const a = await runArmA({
        runDir, baseUrl: `http://127.0.0.1:${port}`, target: "mock", keyFile: ak.keyFile, apiKeyFile: ak.apiKeyFile, witnessKeyFile: wk.keyFile, witnessApiKeyFile: wk.apiKeyFile,
        banFile, controlDir: ctl, notBefore: Date.now() - 1000, notAfter: Date.now() + 30 * 60_000, a1Reps: cfg.arm_a.a1_reps ?? 10, a2Reps: cfg.arm_a.a2_reps ?? 3, a2Orders: 20, scheduleCfg, log: say,
      });
      await m.close();
      say(`arm A (mock): ${JSON.stringify(a)}`);
      if (a.status !== "completed") {
        final = { status: "aborted", why: `arm_a:${a.why}` };
        return final;
      }
    } else if (cfg.arm_a) {
      const regDir = cfg.registration?.dir ?? ctl;
      const a = await runArmA({
        runDir, baseUrl: cfg.exchange_url ?? "https://testnet.binance.vision", target: "real", keyFile: cfg.arm_a.key_file, apiKeyFile: cfg.arm_a.api_key_file,
        witnessKeyFile: cfg.witness?.key_file, witnessApiKeyFile: cfg.witness?.api_key_file, banFile, controlDir: ctl, notBefore: cfg.arm_a.not_before_ms, notAfter: cfg.arm_a.not_after_ms,
        a1Reps: cfg.arm_a.a1_reps ?? 10, a2Reps: cfg.arm_a.a2_reps ?? 3, a2Orders: 20, scheduleCfg, journal: journal ? { ...journal, prefix: cfg.run_id } : null, log: say,
      });
      say(`arm A: ${JSON.stringify(a)}`);
      if (a.status !== "completed") {
        final = { status: "aborted", why: `arm_a:${a.why}` };
        return final;
      }
      const marker = path.join(regDir, "arm_a.deleted.json");
      say(`waiting for ${marker} (arm A's key deleted on the site) before boot 1`);
      const until = Date.now() + (cfg.arm_a.delete_timeout_ms ?? 30 * 60_000);
      while (!fs.existsSync(marker) && Date.now() < until) await sleep(1000);
      if (!fs.existsSync(marker)) {
        final = { status: "aborted", why: "arm_a_key_not_deleted" };
        return final;
      }
    }
    const makeGuest = await guestFactoryFor(cfg, ctl, cfg.kind === "mock" ? hooks : {})();
    const nBoots = cfg.boots ?? 3;
    // Boot 4 (language-model part) runs as its own run with first_boot 4 and
    // a bridge built from cfg.llm (llm_boot.mjs); both absent for boots 1 to 3.
    const firstBoot = cfg.first_boot ?? 1;
    const bridgeFactory = cfg.llm ? bridgeFactoryFor(cfg) : undefined;
    const expectedRows = [];
    const bootLines = [];
    let haltWhy = null;
    for (let boot = firstBoot; boot < firstBoot + nBoots; boot++) {
      if (fs.existsSync(path.join(ctl, "stop"))) break;
      // A restart Windows has scheduled would cut the boot (full1, 2026-12-19):
      // checked again before every boot, not only at pre-flight.
      const rv = restartVerdict(await restartProbe(), cfg.kind, plannedEndMs);
      say(`restart check before boot ${boot}: ${rv.detail}`);
      if (!rv.ok) {
        say(`OUTCOME restart_pending boot=${boot} ${rv.detail}`);
        haltWhy = `restart_pending_before_boot_${boot}`;
        break;
      }
      current = new OrderBoot({
        runDir, controlDir: ctl, boot, runId: cfg.run_id, kind: cfg.kind, pins: pins.pins, scheduleCfg, only: cfg.only ?? null, reps: cfg.reps ?? null,
        imageSha256: cfg.image && fs.existsSync(cfg.image) ? crypto.createHash("sha256").update(fs.readFileSync(cfg.image)).digest("hex") : "",
        guestFactory: makeGuest, exchangeUrl: cfg.exchange_url ?? "https://testnet.binance.vision", banFile, drandRelays: relays,
        witnessKeyFile: cfg.witness?.key_file, witnessApiKeyFile: cfg.witness?.api_key_file, witnessEveryMs: cfg.witness?.every_ms ?? 600_000,
        registrationDir: cfg.registration?.dir ?? ctl, registrationTimeoutMs: cfg.registration?.timeout_ms ?? 30 * 60_000, deleteTimeoutMs: cfg.registration?.delete_timeout_ms ?? 30 * 60_000,
        journal, shimPorts: cfg.shim_ports ?? undefined, marketFixtures: cfg.market_fixtures ? JSON.parse(fs.readFileSync(cfg.market_fixtures, "utf8")) : {}, bridgeFactory,
        // counted_checks: a mock or development run applies the counted-only rules (rate abort); a counted run has them anyway.
        countedChecks: cfg.counted_checks === true,
        probe: { power: readPower, freeDisk: freeDiskMb, ...(cfg.test?.probe_ok && cfg.kind === "mock" ? { power: async () => ({ ac: true, battery_pct: 100 }) } : {}) },
        ...(cfg.kind === "mock" ? { ...(cfg.harness_opts ?? {}), ...(hooks.boot ?? {}) } : {}),
      });
      let r;
      try {
        r = await current.run();
      } finally {
        current.bridge?.close();
      }
      boots.push(r);
      bootLines.push(current.bootLine ?? null);
      if (current.reps) expectedRows.push({ boot, reps: current.reps });
      current = null;
      if (r.status !== "completed") break;
    }
    // Assembly: secrets the harness knows are scanned for before SHA256SUMS.
    const strings = [];
    for (const b of fs.readdirSync(ctl).filter((f) => /apikey\.txt$/.test(f))) strings.push(fs.readFileSync(path.join(ctl, b), "latin1").trim());
    for (const f of [cfg.witness?.api_key_file, cfg.llm?.api_key_file]) if (f && fs.existsSync(f)) strings.push(fs.readFileSync(f, "latin1").replace(/^\xEF\xBB\xBF/, "").trim());
    for (const m of fs.readdirSync(cfg.registration?.dir ?? ctl).filter((f) => /registered\.json$/.test(f))) {
      try {
        const kf = JSON.parse(fs.readFileSync(path.join(cfg.registration?.dir ?? ctl, m), "utf8")).api_key_file;
        if (kf && fs.existsSync(kf)) strings.push(fs.readFileSync(kf, "latin1").trim());
      } catch {}
    }
    if (cfg.arm_a?.api_key_file && fs.existsSync(cfg.arm_a.api_key_file)) strings.push(fs.readFileSync(cfg.arm_a.api_key_file, "latin1").trim());
    const keyFiles = [cfg.witness?.key_file, cfg.arm_a?.key_file, ...fs.readdirSync(ctl).filter((f) => /_key\.pem$/.test(f)).map((f) => path.join(ctl, f))];
    // Revision 6 (13.1): `boots` is the number of boots started, and the record
    // holds exactly boot-1 to boot-<n>.
    const folders = fs.existsSync(runDir) ? fs.readdirSync(runDir).filter((f) => /^boot-/.test(f)).sort() : [];
    const want = boots.map((_, i) => `boot-${firstBoot + i}`).sort();
    if (folders.join(",") !== want.join(",")) say(`OUTCOME record_boot_folders folders=${folders.join(",") || "none"} boots_started=${boots.length}`);
    const effectivePins = cfg.kind === "counted" ? pins.pins : filledPins(pins.pins, { repo: cfg.repo ?? REPO, image: cfg.image, bootLines, kind: cfg.kind, witnessKeyFile: cfg.witness?.key_file, armAKeyFile: cfg.kind === "mock" ? path.join(ctl, "arm_a_mock_key.pem") : cfg.arm_a?.key_file, armA: fs.existsSync(path.join(runDir, "arm_a")) });
    const manifest = { run_id: cfg.run_id, kind: cfg.kind, tools_commit: effectivePins.tools_commit, boots: boots.length };
    const pinsBytes = cfg.kind === "counted" ? pins.bytes : Buffer.from(JSON.stringify(effectivePins, null, 2) + "\n");
    const asm = assembleRecord({ runDir, pinsBytes, manifest, expected: expectedFor(expectedRows), chainInfo, needles: secretNeedles({ strings, keyFiles }) });
    say(`record: ${asm.status}, ${asm.files} files${asm.hits.length ? `, KEY FOUND in ${asm.hits.map((h) => `${h.file} (${h.what})`).join(", ")}` : ""}`);
    const bad = boots.find((b) => b.status !== "completed");
    final = asm.status !== "assembled" ? { status: asm.status, why: "key_scan" } : bad ? { status: bad.status, why: bad.why } : haltWhy ? { status: boots.length ? "aborted" : "refused", why: haltWhy } : { status: "completed", why: null };
    return final;
  } catch (e) {
    say(`run error: ${e?.stack ?? e}`);
    final = { status: "error", why: String(e?.message ?? e) };
    return final;
  } finally {
    clearInterval(hbTimer);
    await drand.close();
    final.boots = boots;
    final.t_host_ms = Date.now();
    fs.writeFileSync(path.join(ctl, "final.json"), JSON.stringify(final, null, 2) + "\n");
    beat();
  }
}

// ---------------------------------------------------------------- status
export function statusOf(ctl) {
  const read = (n) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(ctl, n), "utf8"));
    } catch {
      return null;
    }
  };
  const pj = read("pid.json");
  const pid = pj?.pid ?? null;
  const hb = read("heartbeat.json");
  const final = read("final.json");
  // A run started before the machine's last start cannot be alive, whatever
  // process now has its pid (Windows reuses pids after a restart; full1 died in
  // the restart of 2026-12-19 02:59 IST).
  const bootMs = Date.now() - os.uptime() * 1000;
  const beforeRestart = pj?.started_t_host_ms != null && pj.started_t_host_ms < bootMs - 5_000;
  const live = pid !== null && !beforeRestart && alive(pid);
  let state;
  if (final) state = final.status;
  else if (live) state = hb && Date.now() - hb.t_host_ms > 60_000 ? "running_stale_heartbeat" : "running";
  else if (pid === null) state = "not_started";
  else state = "DIED";
  return { state, pid, alive: live, ...(beforeRestart && !final ? { machine_restarted_since_start: new Date(bootMs).toISOString() } : {}), heartbeat: hb, final };
}

// A run the host killed (design revision 6, 14.5): its folders are kept as
// found, never resumed into and never sealed (no SHA256SUMS is written after
// the fact). This writes `<runs_root>/<run_id>.unfinished.json` (beside the
// folders, which stay untouched) and, when the run had a journal, pushes `<run_id>/UNFINISHED.json` to the run-journal branch, so the
// unfinished run is reported beside the witness hashes it already published.
// Only a run whose status is DIED is reported.
export async function reportDead(ctl, { now = Date.now() } = {}) {
  const st = statusOf(ctl);
  if (st.state !== "DIED") return { reported: false, why: `state ${st.state}` };
  const cfg = JSON.parse(fs.readFileSync(path.join(ctl, "config.json"), "utf8"));
  const runDir = path.join(cfg.runs_root, cfg.run_id);
  const boots = fs.existsSync(runDir) ? fs.readdirSync(runDir).filter((f) => /^boot-\d+$/.test(f)).sort() : [];
  const note = {
    run_id: cfg.run_id, kind: cfg.kind, state: "unfinished", status: st.state,
    pid: st.pid, last_heartbeat_t_host_ms: st.heartbeat?.t_host_ms ?? null, last_heartbeat: st.heartbeat ? { boot: st.heartbeat.boot, phase: st.heartbeat.phase, attempt: st.heartbeat.attempt, rep: st.heartbeat.rep } : null,
    machine_restarted_since_start: st.machine_restarted_since_start ?? null,
    boot_folders: boots, sealed: fs.existsSync(path.join(runDir, "SHA256SUMS")), reported_t_host_ms: now,
  };
  // Beside the two folders, not inside them: they stay exactly as found.
  const noteFile = path.join(cfg.runs_root, `${cfg.run_id}.unfinished.json`);
  if (!fs.existsSync(noteFile)) fs.writeFileSync(noteFile, JSON.stringify(note, null, 2) + "\n");
  let journal = null;
  if (cfg.journal) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `og-journal-${cfg.run_id}-`));
    try {
      const { publishNote } = await import("./journal_publish.mjs");
      const j = prepareJournal({ remote: cfg.journal.remote, branch: cfg.journal.branch, dir: path.join(dir, "journal") });
      journal = await publishNote({ dir: j.dir, branch: j.branch, runId: cfg.run_id, name: "UNFINISHED.json", body: note });
    } catch (e) {
      journal = { error: String(e?.message ?? e).slice(0, 200) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { reported: true, note_file: noteFile, note, journal };
}

export function killTree(pid) {
  if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else process.kill(pid, "SIGKILL");
}

// ---------------------------------------------------------------- CLI
async function main(argv) {
  const cmd = argv[0];
  const arg = (n) => {
    const i = argv.indexOf(n);
    return i > 0 ? argv[i + 1] : null;
  };
  const ctlArg = arg("--control");
  if (cmd === "start") {
    const cfg = JSON.parse(fs.readFileSync(arg("--config"), "utf8"));
    const { ctl } = prepareRun(cfg);
    const pid = launchDetached(ctl, { launcher: arg("--launcher") ?? undefined });
    console.log(JSON.stringify({ started: true, pid, control: ctl }));
    return 0;
  }
  if (cmd === "run") {
    const f = await runFromControl(ctlArg);
    return f.status === "completed" ? 0 : 1;
  }
  if (cmd === "status") {
    console.log(JSON.stringify(statusOf(ctlArg), null, 2));
    return 0;
  }
  if (["stop", "pause", "abort"].includes(cmd)) {
    fs.writeFileSync(path.join(ctlArg, cmd), `${new Date().toISOString()}\n`);
    console.log(`${cmd} file written`);
    return 0;
  }
  if (cmd === "resume") {
    fs.rmSync(path.join(ctlArg, "pause"), { force: true });
    return 0;
  }
  if (cmd === "kill") {
    const s = statusOf(ctlArg);
    if (!s.alive) return console.log("not running"), 0;
    killTree(s.pid);
    console.log(`killed ${s.pid}; the run folder stays as evidence and is never resumed`);
    return 0;
  }
  if (cmd === "report-dead") {
    const r = await reportDead(ctlArg);
    console.log(JSON.stringify(r, null, 2));
    return r.reported ? 0 : 1;
  }
  if (cmd === "preflight") {
    const cfg = JSON.parse(fs.readFileSync(arg("--config"), "utf8"));
    const pf = await preflight({ kind: cfg.kind, repo: cfg.repo ?? REPO, runsRoot: cfg.runs_root, pinsFile: cfg.pins_file, expectPinsSha256: cfg.expect_pins_sha256, image: cfg.image, guest: cfg.guest, exchangeUrl: cfg.exchange_url ?? "https://testnet.binance.vision", witnessKeyFile: cfg.witness?.key_file, witnessApiKeyFile: cfg.witness?.api_key_file, banFile: cfg.ban_file, journalRemote: cfg.journal?.remote, plannedEndMs: plannedEndOf(cfg) });
    for (const c of pf.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
    return pf.ok ? 0 : 1;
  }
  console.error("usage: run_boot.mjs start|run|status|stop|pause|resume|abort|kill|report-dead|preflight");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(String(e?.stack ?? e));
      process.exit(2);
    },
  );
}
