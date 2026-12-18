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
  const o = { minFreeMemMb: 2000, minFreeDiskMb: 4000, maxOffsetMs: 1000, ...opts };
  const probe = { power: readPower, freeMem: freeMemMb, freeDisk: freeDiskMb, lock: () => lockInfo(LOCK_DIR), qemuRunning, gh: ghActiveAccount, ...(o.probe ?? {}) };
  const checks = [];
  const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
  const real = o.kind !== "mock";

  const p = await probe.power();
  check("ac_power", p.ac, `ac=${p.ac} battery=${p.battery_pct ?? "none"}`);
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
        same = gitOut(o.repo, ["diff", "--name-only", tc, "HEAD", "--", "tools/order", ":(exclude)tools/order/pins.json"]) === "";
      } catch {}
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
    const c = new ExchangeClient({ target: "real", baseUrl: o.exchangeUrl, banFile: o.banFile, timeoutMs: 10_000, readRetries: 0 });
    try {
      const w = await c.warm();
      check("exchange_warm", w.status === 200, `status ${w.status} ${w.error ?? ""}`);
      const off = await c.measureOffset(3);
      check("clock_vs_exchange", off !== null && Math.abs(off) <= o.maxOffsetMs, `offset ${off} ms`);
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
