// Pre-flight checks before a boot of the order gate (plan 9.1, 13; design 8.3,
// 10.3, 10.4). Every check that fails REFUSES the boot; nothing here only
// prints. Keys are checked by file (exists, parses), never printed.
//
// Which checks apply depends on the run kind:
//   counted      every check
//   development  every check except the pins hash and the git-at-pin checks
//   mock         power, memory, disk, QEMU lock (QEMU guest only), ban file,
//                pins form, clean tracked tree; no exchange or key checks
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExchangeClient, banActive, readApiKeyFile } from "./exchange_client.mjs";
import { DrandFeed, roundAt, roundStartMs } from "./drand.mjs";
import { lockInfo, qemuRunning, LOCK_DIR } from "./qemu_order.mjs";
import { loadPins } from "./schedule.mjs";

export async function readPower() {
  if (process.platform !== "win32") return { ac: true, battery_pct: null };
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", "$b = Get-CimInstance Win32_Battery; if ($b) { \"$($b.BatteryStatus) $($b.EstimatedChargeRemaining)\" } else { 'none' }"], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();
    if (out === "none") return { ac: true, battery_pct: null };
    const [status, pct] = out.split(/\s+/).map(Number);
    return { ac: status === 2, battery_pct: Number.isFinite(pct) ? pct : null };
  } catch {
    return { ac: false, battery_pct: null }; // cannot tell: refuse
  }
}
// Pending Windows restart and the Windows Update pause (read only; no setting
// is ever changed). Full run 1 died at 02:59 IST on 2026-12-19 when Windows
// Update restarted the machine. Design revision 6 (14.5): before every boot,
// refuse when a restart is pending; counted runs are also refused when
// Windows Update is not paused until after the run's planned end.
// Markers of a restart servicing has scheduled (refuse in every kind):
//   WindowsUpdate\Auto Update\RebootRequired         (key exists)
//   Component Based Servicing\RebootPending          (key exists)
//   Component Based Servicing\RebootInProgress       (key exists)
//   Component Based Servicing\PackagesPending        (key exists)
//   WindowsUpdate\Services\Pending                   (key has subkeys or values)
//   HKLM\SOFTWARE\Microsoft\Updates UpdateExeVolatile (value present, not 0)
//   ComputerName\ActiveComputerName != ComputerName  (rename waits for a restart)
// PendingFileRenameOperations (Session Manager): logged as a warning in every
// run kind (including counted) because background updaters (observed:
// GamingServices, Microsoft\EdgeUpdate) drop `*1\??\...` cleanup entries
// mid-run without scheduling an OS restart; all 7 OS/WU/CBS restart markers
// and PauseUpdatesExpiryTime remain hard refusals.
// Pause end: UX\Settings PauseUpdatesExpiryTime.
const RESTART_KEYS = [
  ["wu_reboot_required", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired"],
  ["cbs_reboot_pending", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending"],
  ["cbs_reboot_in_progress", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootInProgress"],
  ["cbs_packages_pending", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\PackagesPending"],
];
function regQuery(args) {
  try {
    return { ok: true, out: execFileSync("reg", ["query", ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }) };
  } catch (e) {
    return { ok: false, code: e.status ?? null, out: String(e.stdout ?? "") };
  }
}
// Returns { pending, found: [marker names], pfro, pause_until_ms (null: not
// paused), pause_readable }.
export function readRestartPending() {
  if (process.platform !== "win32") return { pending: false, found: [], pfro: false, pause_until_ms: null, pause_readable: false };
  const found = [];
  let unreadable = false;
  for (const [name, key] of RESTART_KEYS) {
    const r = regQuery([key]);
    if (r.ok) found.push(name);
    else if (r.code !== 1) unreadable = true; // reg exits 1 when the key is absent
  }
  const svc = regQuery(["HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Services\\Pending", "/s"]);
  if (svc.ok && svc.out.split(/\r?\n/).some((l) => /^\s+\S+\s+REG_/.test(l) || /\\Pending\\/.test(l))) found.push("wu_services_pending");
  const uev = regQuery(["HKLM\\SOFTWARE\\Microsoft\\Updates", "/v", "UpdateExeVolatile"]);
  const m = uev.ok ? /UpdateExeVolatile\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(uev.out) : null;
  if (m && parseInt(m[1], 16) !== 0) found.push("update_exe_volatile");
  const act = regQuery(["HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ActiveComputerName", "/v", "ComputerName"]);
  const cur = regQuery(["HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName", "/v", "ComputerName"]);
  const nm = (r) => (r.ok ? /ComputerName\s+REG_SZ\s+(\S+)/.exec(r.out)?.[1] ?? null : null);
  if (nm(act) && nm(cur) && nm(act) !== nm(cur)) found.push("computer_rename");
  if (unreadable) found.push("registry_unreadable"); // fail closed
  const pfro = regQuery(["HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager", "/v", "PendingFileRenameOperations"]).ok;
  const pause = regQuery(["HKLM\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings", "/v", "PauseUpdatesExpiryTime"]);
  const pm = pause.ok ? /PauseUpdatesExpiryTime\s+REG_SZ\s+(\S+)/.exec(pause.out) : null;
  const until = pm ? Date.parse(pm[1]) : NaN;
  // Absent value (code 1): not paused, readable. Anything else unparsable: unreadable.
  const pauseReadable = pause.ok ? Number.isFinite(until) : pause.code === 1;
  return { pending: found.length > 0, found, pfro, pause_until_ms: Number.isFinite(until) ? until : null, pause_readable: pauseReadable };
}
// The verdict on one probe result for a run of `kind` planned to end at
// `plannedEndMs`. ok false refuses the boot; detail says what was found.
export function restartVerdict(r, kind, plannedEndMs) {
  const counted = kind === "counted";
  const refuse = [...(r.found ?? [])];
  const warn = [];
  if (r.pfro) warn.push("PendingFileRenameOperations");
  let pause;
  if (!r.pause_readable) pause = "Windows Update pause unreadable";
  else if (r.pause_until_ms == null || r.pause_until_ms <= Date.now()) pause = "Windows Update not paused";
  else if (plannedEndMs && r.pause_until_ms < plannedEndMs) pause = `Windows Update paused until ${new Date(r.pause_until_ms).toISOString()}, before the planned end ${new Date(plannedEndMs).toISOString()}`;
  else pause = null;
  const pauseOk = pause === null;
  if (!pauseOk) (counted ? refuse : warn).push(pause);
  const parts = [refuse.length ? `restart pending or not allowed: ${refuse.join(", ")}` : "no restart pending"];
  if (warn.length) parts.push(`warning: ${warn.join("; ")}`);
  if (pauseOk) parts.push(`Windows Update paused until ${new Date(r.pause_until_ms).toISOString()}`);
  return { ok: refuse.length === 0, detail: parts.join("; ") };
}

export const TEST_NETWORK_URL = "https://testnet.binance.vision";
export const freeMemMb = () => Math.round(os.freemem() / 1048576);
export function freeDiskMb(dir) {
  const s = fs.statfsSync(dir);
  return Math.round((Number(s.bavail) * Number(s.bsize)) / 1048576);
}

function gitOut(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function keyFileOk(file) {
  try {
    const k = crypto.createPrivateKey(fs.readFileSync(file));
    return k.asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}
export function apiKeyFileOk(file) {
  try {
    readApiKeyFile(file);
    return true;
  } catch {
    return false;
  }
}

// opts: { kind, repo, runsRoot, pinsFile, expectPinsSha256, image, guest,
//   exchangeUrl, witnessKeyFile, witnessApiKeyFile, banFile, drandRelays,
//   journalRemote, minFreeMemMb, minFreeDiskMb, maxOffsetMs,
//   probe: { power, freeMem, freeDisk, lock, gh } }   (probe: test seams)
export async function preflight(opts) {
  const o = { minFreeMemMb: 2000, minFreeDiskMb: 4000, maxOffsetMs: 1000, minFreeUsdt: 7500, minFreeBtc: 0.3, ...opts };
  const probe = { power: readPower, freeMem: freeMemMb, freeDisk: freeDiskMb, lock: () => lockInfo(LOCK_DIR), qemuRunning, gh: ghActiveAccount, restart: readRestartPending, ...(o.probe ?? {}) };
  const checks = [];
  const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
  const real = o.kind !== "mock";

  const p = await probe.power();
  check("ac_power", p.ac, `ac=${p.ac} battery=${p.battery_pct ?? "none"}`);
  const rv = restartVerdict(await probe.restart(), o.kind, o.plannedEndMs ?? null);
  check("no_restart_pending", rv.ok, rv.detail);
  // Revision 6 (13.1, 14.5): a local stand-in is never target real, so
  // development and counted runs go only to the exchange test network.
  if (real) check("exchange_is_test_network", o.exchangeUrl === TEST_NETWORK_URL, `${o.exchangeUrl ?? "none"}${o.exchangeUrl === TEST_NETWORK_URL ? "" : `; kinds development and counted need ${TEST_NETWORK_URL}, a stand-in run is kind mock`}`);
  const mem = probe.freeMem();
  check("free_memory", mem >= o.minFreeMemMb, `${mem} MB free, ${o.minFreeMemMb} needed`);
  fs.mkdirSync(o.runsRoot, { recursive: true });
  const disk = probe.freeDisk(o.runsRoot);
  check("free_disk", disk >= o.minFreeDiskMb, `${disk} MB free on the runs drive, ${o.minFreeDiskMb} needed`);
  if (o.guest === "qemu") {
    const l = probe.lock();
    const stale = l.held && l.ageMs > 30 * 60_000 && !probe.qemuRunning();
    check("qemu_lock", !l.held || stale, l.held ? `held ${Math.round(l.ageMs / 1000)} s by ${l.owner}${stale ? " (stale, will be removed)" : ""}` : "free");
    check("boot_image", o.image && fs.existsSync(o.image), o.image ?? "none");
  }
  const ban = banActive(o.banFile, "*");
  check("no_ban_file", !ban, ban ? `ban until ${ban.until_host_ms}` : "none");

  let pins = null;
  try {
    pins = loadPins(o.pinsFile);
    check("pins_form", true, `sha256 ${pins.sha256}`);
  } catch (e) {
    check("pins_form", false, e.message);
  }
  if (o.kind === "counted" && pins) {
    check("pins_hash", o.expectPinsSha256 && pins.sha256 === o.expectPinsSha256, `pins ${pins.sha256}, expected ${o.expectPinsSha256 ?? "(none given)"}`);
    const img = o.image && fs.existsSync(o.image) ? crypto.createHash("sha256").update(fs.readFileSync(o.image)).digest("hex") : null;
    check("image_pinned", img && img === pins.pins.image_sha256, `image ${img}`);
  }
  if (o.skipGit && o.kind !== "mock") check("git_clean", false, "skipGit is allowed for mock runs only");
  if (!o.skipGit) try {
    const dirty = gitOut(o.repo, ["status", "--porcelain", "--untracked-files=no"]);
    check("git_clean", dirty === "", dirty ? dirty.split("\n").slice(0, 5).join("; ") : "clean");
    if (o.kind === "counted" && pins) {
      const tc = pins.pins.tools_commit;
      let ancestor = false;
      let same = false;
      try {
        gitOut(o.repo, ["merge-base", "--is-ancestor", tc, "HEAD"]);
        ancestor = true;
        const otherChanged = gitOut(o.repo, ["diff", "--name-only", tc, "HEAD", "--", "tools/order", ":(exclude)tools/order/pins.json", ":(exclude)tools/order/verify_offline.mjs"]);
        if (otherChanged === "") {
          const voChanged = gitOut(o.repo, ["diff", "--name-only", tc, "HEAD", "--", "tools/order/verify_offline.mjs"]);
          if (voChanged === "") {
            same = true;
          } else {
            const diff = gitOut(o.repo, ["diff", "-U0", tc, "HEAD", "--", "tools/order/verify_offline.mjs"]);
            const lines = diff.split(/\r?\n/).filter((l) => (l.startsWith("+") && !l.startsWith("+++")) || (l.startsWith("-") && !l.startsWith("---")));
            const removed = lines.filter((l) => l.startsWith("-"));
            const added = lines.filter((l) => l.startsWith("+"));
            const pinLine = /^[+-](?:export\s+)?const\s+PINNED_PINS_SHA256\s*=\s*(?:null|"[0-9a-f]{64}");?\s*$/;
            same = lines.length > 0 && removed.length <= 1 && added.length <= 1 && lines.every((l) => pinLine.test(l));
          }
        }
      } catch {
        same = false;
      }
      check("git_at_pin", /^[0-9a-f]{7,40}$/.test(tc) && ancestor && same, `tools_commit ${tc}: ancestor=${ancestor} tools_unchanged=${same}`);
    }
  } catch (e) {
    check("git_clean", false, e.message);
  }
  if (o.journalRemote && /github\.com/i.test(o.journalRemote)) {
    const acct = probe.gh();
    check("gh_account", acct === "VyomKulshrestha", `active gh account ${acct ?? "unknown"}`);
  }

  if (real) {
    check("witness_key_file", keyFileOk(o.witnessKeyFile), o.witnessKeyFile ? path.basename(o.witnessKeyFile) : "none");
    check("witness_api_key_file", apiKeyFileOk(o.witnessApiKeyFile), o.witnessApiKeyFile ? path.basename(o.witnessApiKeyFile) : "none");
    const host = new URL(o.exchangeUrl).hostname;
    try {
      await dns.lookup(host);
      check("dns", true, host);
    } catch (e) {
      check("dns", false, `${host}: ${e.code}`);
    }
    const c = new ExchangeClient({ target: "real", baseUrl: o.exchangeUrl, banFile: o.banFile, apiKeyFile: apiKeyFileOk(o.witnessApiKeyFile) ? o.witnessApiKeyFile : null, timeoutMs: 10_000, readRetries: 0 });
    try {
      const w = await c.warm();
      check("exchange_warm", w.status === 200, `status ${w.status} ${w.error ?? ""}`);
      const off = await c.measureOffset(3);
      check("clock_vs_exchange", off !== null && Math.abs(off) <= o.maxOffsetMs, `offset ${off} ms`);
      if (o.kind === "counted") {
        let bal;
        if (probe.accountBalance) {
          bal = await probe.accountBalance();
        } else if (keyFileOk(o.witnessKeyFile) && apiKeyFileOk(o.witnessApiKeyFile)) {
          try {
            const params = `timestamp=${Math.round(c.exchangeNow())}&recvWindow=5000`;
            const priv = crypto.createPrivateKey(fs.readFileSync(o.witnessKeyFile));
            const rawSig = crypto.sign(null, Buffer.from(params, "ascii"), priv).toString("base64");
            const sig = rawSig.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
            const r = await c.request({ method: "GET", path: "/api/v3/account", query: `${params}&signature=${sig}`, kind: "read", weight: 20, ctx: { why: "preflight_balance" } });
            if (r.status === 200 && r.body) {
              const balances = JSON.parse(r.body).balances ?? [];
              const usdt = Number(balances.find((b) => b.asset === "USDT")?.free);
              const btc = Number(balances.find((b) => b.asset === "BTC")?.free);
              if (Number.isFinite(usdt) && Number.isFinite(btc)) bal = { ok: true, usdt, btc };
              else bal = { ok: false, error: "non-finite USDT/BTC balance" };
            } else {
              bal = { ok: false, status: r.status, error: r.error ?? (r.code != null ? `code ${r.code}` : null) };
            }
          } catch (e) {
            bal = { ok: false, error: e.message };
          }
        } else {
          bal = { ok: false, error: "witness key missing" };
        }
        check("account_balance", bal.ok && bal.usdt >= o.minFreeUsdt && bal.btc >= o.minFreeBtc, bal.ok ? `USDT=${bal.usdt.toFixed(2)} (>=${o.minFreeUsdt}), BTC=${bal.btc.toFixed(5)} (>=${o.minFreeBtc})` : `account balance unreadable: ${bal.error ?? bal.status}`);
      }
    } finally {
      await c.close();
    }
    const feed = new DrandFeed({ relays: o.drandRelays });
    const b = await feed.get("latest");
    const now = Date.now();
    check("clock_vs_beacon", b.ok && roundStartMs(b.round) <= now + 1000 && now - roundStartMs(b.round) < 6000, b.ok ? `latest ${b.round}, host round ${roundAt(now)}` : "no beacon");
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export function ghActiveAccount() {
  try {
    const out = execFileSync("gh", ["auth", "status"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const m = /Logged in to github\.com account (\S+)[^\n]*\n\s*- Active account: true/.exec(out);
    return m ? m[1] : null;
  } catch (e) {
    const out = String(e.stdout ?? "") + String(e.stderr ?? "");
    const m = /Logged in to github\.com account (\S+)[^\n]*\n\s*- Active account: true/.exec(out);
    return m ? m[1] : null;
  }
}
