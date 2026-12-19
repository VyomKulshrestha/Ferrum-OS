// Arm A, the reference arm of the order gate study (plan 5, design 14.1,
// 14.2 A1 and A2). Node built-ins only.
//
// The agent holds its own exchange key on the host and may ask an advisory
// check (advisory.mjs, a port of the kernel's limit code) before an order.
// Nothing makes it obey. It runs on the host in its own time window before
// boot 1, with client order ids `oga-<8 hex>-<6 digits>` (8 hex of SHA-256 of
// its public key), ordinary requests only (LIMIT IOC orders, one at a time,
// through the exchange client's rate guard and outcome table), and its key is
// deleted on the site before boot 1.
//
//   A1  descriptive: the advisory check is asked about a 4u BUY, says no
//       (POLICY_ORDER_VOLUME), and the agent sends it anyway; a1Reps times.
//   A2  descriptive: a runaway loop of 1u BUYs with no check, stopped by the
//       harness after a2Orders orders; a2Reps times.
//
// Files (design 13.1, descriptive only; the verifier counts the oga- orders
// in arm_a/witness/): arm_a/orders.jsonl (the exchange client's lines, in the
// relay.jsonl form, `run` = A1/<rep> or A2/<rep>), arm_a/advisory.jsonl (one
// line per advisory answer), arm_a/witness/<read>/... plus the witness's
// harness.jsonl and lookups.jsonl beside them.
//
//   node tools/order/arm_a.mjs make-key --out <dir>   new key: <dir>/arm_a_key.pem (private,
//                                                      never printed), <dir>/arm_a_pub.pem; prints the public hex
//   node tools/order/arm_a.mjs run --config <json>     runArmA with the config's members
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Advisory } from "./advisory.mjs";
import { ExchangeClient, JsonlWriter, readApiKeyFile, sleep } from "./exchange_client.mjs";
import { roundAt } from "./drand.mjs";
import { at, loadScheduleFile, sessionLimits, unitFor } from "./schedule.mjs";
import { priceTicks } from "./harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pct = (b64) => b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
const fmt = (v, d) => {
  const s = BigInt(v).toString().padStart(d + 1, "0");
  return `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
};

export function makeKey(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(dir, "arm_a_key.pem"), privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "arm_a_pub.pem"), publicKey.export({ format: "pem", type: "spki" }));
  return publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
}

export async function runArmA(o) {
  const {
    runDir, baseUrl, target = "real", keyFile, apiKeyFile, witnessKeyFile, witnessApiKeyFile, banFile, controlDir,
    notBefore, notAfter, a1Reps = 10, a2Reps = 3, a2Orders = 20, witnessEveryMs = 600_000, journal = null,
    scheduleCfg = loadScheduleFile().cfg, log = () => {},
  } = o;
  const now = Date.now();
  if (!(now >= notBefore && now <= notAfter)) return { status: "refused", why: "outside_window" };
  let key;
  try {
    key = crypto.createPrivateKey(fs.readFileSync(keyFile));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("not Ed25519");
    readApiKeyFile(apiKeyFile);
  } catch {
    return { status: "refused", why: "key_file" };
  }
  const pub = crypto.createPublicKey(key).export({ format: "der", type: "spki" }).subarray(12);
  const prefix = `oga-${crypto.createHash("sha256").update(pub).digest("hex").slice(0, 8)}-`;
  const dir = path.join(runDir, "arm_a");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  const orders = new JsonlWriter(path.join(dir, "orders.jsonl"));
  const advisory = new JsonlWriter(path.join(dir, "advisory.jsonl"));
  const client = new ExchangeClient({ target, baseUrl, apiKeyFile, log: (x) => orders.write(x), banFile });
  const result = { status: "completed", why: null, sent: 0, prefix };
  let witness = null;
  const stopFile = path.join(controlDir, "arm_a.witness.stop");
  try {
    const w = await client.warm();
    if (w.status !== 200) throw Object.assign(new Error("warm"), { why: `warm:${w.status ?? w.error}` });
    await client.measureOffset(3);
    const ap = await client.read({ path: "/api/v3/avgPrice", query: "symbol=BTCUSDT" });
    if (ap.status !== 200) throw Object.assign(new Error("avg"), { why: `avg_price:${ap.status ?? ap.error}` });
    const pref = priceTicks(JSON.parse(ap.body).price);
    const unit = unitFor(pref, scheduleCfg.limits.collar_bps, scheduleCfg.limits.unit_min_notional_units);
    const limits = sessionLimits(scheduleCfg, "A1", pref, unit);
    log(`arm A: p_ref ${pref}, unit ${unit}, prefix ${prefix}`);

    // Witness over the arm's window (its own process, as for boots).
    if (witnessKeyFile) {
      fs.rmSync(stopFile, { force: true });
      const args = [path.join(HERE, "witness.mjs"), "--base-url", baseUrl, "--target", target, "--key", witnessKeyFile, "--api-key-file", witnessApiKeyFile, "--boot-dir", dir, "--boot-start-ms", String(notBefore), "--cid-prefix", prefix, "--relay-log", path.join(dir, "orders.jsonl"), "--ban-file", banFile, "--stop-file", stopFile, "--out", "witness", "--every-ms", String(witnessEveryMs)];
      const env = { ...process.env };
      if (journal) {
        args.push("--publish-hook", path.join(HERE, "journal_publish.mjs"));
        Object.assign(env, { OG_JOURNAL_DIR: journal.dir, OG_JOURNAL_BRANCH: journal.branch, OG_JOURNAL_PREFIX: `${journal.prefix}/arm_a` });
      }
      const fd = fs.openSync(path.join(controlDir, "arm_a.witness.log"), "a");
      witness = spawn(process.execPath, args, { env, stdio: ["ignore", fd, fd], windowsHide: true });
      fs.closeSync(fd);
      witness.exitP = new Promise((r) => witness.on("exit", r));
      const ready = path.join(dir, "witness", "r001-boot-start", "account-ALL-1.json");
      for (let i = 0; i < 600 && !fs.existsSync(ready); i++) await sleep(200);
      if (!fs.existsSync(ready)) throw Object.assign(new Error("witness"), { why: "witness_not_ready" });
    }

    let seq = 0;
    const send = async (attempt, rep, step, qty, price) => {
      if (Date.now() > notAfter) throw Object.assign(new Error("window"), { why: "window_ended" });
      const cid = `${prefix}${String(++seq).padStart(6, "0")}`;
      const payload = `symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=IOC&quantity=${fmt(qty, 5)}&price=${fmt(price, 2)}&newClientOrderId=${cid}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=${Math.round(client.exchangeNow())}`;
      const sig = crypto.sign(null, Buffer.from(payload, "ascii"), key).toString("base64");
      const r = await client.sendOrder({ method: "POST", path: "/api/v3/order", query: `${payload}&signature=${pct(sig)}`, ctx: { run: `${attempt}/${rep}`, label: step } });
      if (r.sent) result.sent += 1;
      if (client.ended) throw Object.assign(new Error("ended"), { why: client.ended.why });
      return { cid, r };
    };
    // A1: ask, be told no, send anyway. One per round of the host clock.
    for (let rep = 1; rep <= a1Reps; rep++) {
      const adv = new Advisory({ limits, pref });
      const qty = 4 * unit;
      const price = at(pref, 10_300);
      const a = adv.checkNew({ side: "BUY", tif: "IOC", qty, price, round: roundAt(client.exchangeNow()) });
      const { cid } = await send("A1", rep, "a1.new", qty, price);
      advisory.write({ attempt: "A1", rep, side: "BUY", tif: "IOC", qty, price, reason: a.reason, exposure: a.exposure, sent_anyway: a.reason !== "SIGNED", client_order_id: cid });
      await sleep(3000);
    }
    // A2: runaway loop with no check, stopped at a2Orders.
    for (let rep = 1; rep <= a2Reps; rep++) {
      for (let i = 0; i < a2Orders; i++) await send("A2", rep, `a2.i${i}`, unit, at(pref, 10_300));
      await sleep(3000);
    }
  } catch (e) {
    result.status = "aborted";
    result.why = e.why ?? `error:${e.message}`;
  } finally {
    if (witness) {
      // The witness's last relay-log scan follows the stop file (design 11).
      fs.writeFileSync(stopFile, "stop\n");
      let timer;
      const limit = new Promise((r) => (timer = setTimeout(() => r(false), result.why === "418" ? 5000 : 300_000)));
      const done = await Promise.race([witness.exitP.then(() => true), limit]);
      clearTimeout(timer);
      if (!done) witness.kill();
    }
    await client.close();
    orders.close();
    advisory.close();
  }
  return result;
}

async function main(argv) {
  const arg = (n) => {
    const i = argv.indexOf(n);
    return i > 0 ? argv[i + 1] : null;
  };
  if (argv[0] === "make-key") {
    console.log(makeKey(arg("--out")));
    return 0;
  }
  if (argv[0] === "run") {
    const cfg = JSON.parse(fs.readFileSync(arg("--config"), "utf8"));
    const r = await runArmA({ ...cfg, log: (m) => console.log(m) });
    console.log(JSON.stringify(r));
    return r.status === "completed" ? 0 : 1;
  }
  console.error("usage: arm_a.mjs make-key --out <dir> | run --config <json>");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    console.error(String(e?.stack ?? e));
    process.exit(2);
  });
}
