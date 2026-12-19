// The key step (design 8.3) on a development-kind boot whose "real" exchange
// is a local mock exchange standing in for the test network (nothing leaves
// this machine). The test plays the operator's browser agent: it reads
// order_pub.pem, registers it, stores the API key in a file and writes the
// registration marker; at the end it writes the deletion marker.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OrderBoot } from "../harness.mjs";
import { MockExchange } from "../mock_exchange.mjs";
import { loadPins, loadScheduleFile } from "../schedule.mjs";
import { FakeDrand } from "./fake_guest.mjs";
import { FakeKernelGuest } from "./fake_kernel_guest.mjs";
import { bootView, gateProblems, readJsonl } from "./harness_env.mjs";

const T = { timeout: 600_000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `og-hk-${name}-`));
  const standin = new MockExchange({ journal: path.join(root, "standin.jsonl") });
  const { port } = await standin.listen(0, null);
  const drand = new FakeDrand();
  const dport = await drand.listen();
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const witnessKeyFile = path.join(root, "witness.pem");
  fs.writeFileSync(witnessKeyFile, privateKey.export({ format: "pem", type: "pkcs8" }));
  const wk = standin.registerKey({ pem: publicKey.export({ format: "pem", type: "spki" }), permissions: ["USER_DATA"], description: "og-witness" });
  const witnessApiKeyFile = path.join(root, "witness_apikey.txt");
  fs.writeFileSync(witnessApiKeyFile, wk + "\n");
  const runDir = path.join(root, name);
  const ctl = `${runDir}.control`;
  const reg = path.join(root, "registration");
  fs.mkdirSync(reg, { recursive: true });
  const unpinned = { ...loadPins().pins, tools_commit: "", kernel_build: "", image_sha256: "", agent_sha256: "", caution_sha256: "", witness_pub_hex: "", arm_a_pub_hex: "" };
  const boot = (extra = {}) =>
    new OrderBoot({
      runDir, controlDir: ctl, boot: 1, runId: name, kind: "development", pins: unpinned, scheduleCfg: loadScheduleFile().cfg, only: ["K2"], reps: 1,
      guestFactory: ({ bootDir, hostPorts }) => new FakeKernelGuest({ bootDir, ports: hostPorts }),
      exchangeUrl: `http://127.0.0.1:${port}`, banFile: path.join(root, "ban.json"), drandRelays: [{ host: "fake", base: `http://127.0.0.1:${dport}`, form: "v2" }],
      witnessKeyFile, witnessApiKeyFile, registrationDir: reg, registrationTimeoutMs: 60_000, deleteTimeoutMs: 20_000,
      shimPorts: { root: 0, child: 0, grandchild: 0, caution: 0 }, witnessStopMs: 120_000, cmdTimeoutMs: 8_000, tickMinSpanMs: 1_000,
      probe: { power: async () => ({ ac: true, battery_pct: 100 }), freeDisk: () => 99_999 },
      ...extra,
    });
  const close = async () => {
    await standin.close();
    await drand.close();
  };
  return { root, standin, runDir, ctl, reg, boot, close, wk };
}

// The browser agent's part, against the stand-in.
async function browserAgent(env, { extraTradeKey = false } = {}) {
  const pemFile = path.join(env.runDir, "boot-1", "order_pub.pem");
  while (!fs.existsSync(pemFile)) await sleep(100);
  await sleep(100);
  const desc = `og-boot-${path.basename(env.runDir)}-1`;
  const listOf = () => [...env.standin.keys.values()].map((k) => ({ description: k.description, type: "Ed25519", permissions: [...k.permissions] }));
  const before = { phase: "before_register", t_host_ms: Date.now(), keys: listOf() };
  if (extraTradeKey) {
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    env.standin.registerKey({ pem: publicKey.export({ format: "pem", type: "spki" }), permissions: ["TRADE", "USER_DATA"], description: "og-dev-probe" });
  }
  const apiKey = env.standin.registerKey({ pem: fs.readFileSync(pemFile, "utf8"), permissions: ["TRADE", "USER_DATA"], description: desc });
  const apiKeyFile = path.join(env.reg, "order_apikey_boot1.txt");
  fs.writeFileSync(apiKeyFile, apiKey + "\n");
  const after = { phase: "after_register", t_host_ms: Date.now(), keys: listOf() };
  fs.writeFileSync(path.join(env.reg, "boot-1.registered.json"), JSON.stringify({ api_key_file: apiKeyFile, registered_t_host_ms: Date.now(), key_lists: [before, after] }));
  return { apiKey, desc };
}

test("key step: waits for the marker, checks the key list, binds the key hash, account check through the relay, deletion marker at the end", T, async () => {
  const env = await setup("key1");
  const b = env.boot();
  const runP = b.run();
  const { apiKey, desc } = await browserAgent(env);
  // Deletion when the boot has closed: OP_CLOSE seen in gate.log.
  const gate = path.join(env.runDir, "boot-1", "gate.log");
  for (;;) {
    if (fs.existsSync(gate) && fs.readFileSync(gate, "utf8").includes('"reason_code":"OP_CLOSE"')) break;
    await sleep(200);
  }
  const k = [...env.standin.keys.entries()].find(([, v]) => v.description === desc)[0];
  env.standin.removeKey(k);
  fs.writeFileSync(path.join(env.reg, "boot-1.deleted.json"), JSON.stringify({ key_lists: [{ phase: "after_delete", t_host_ms: Date.now(), keys: [...env.standin.keys.values()].map((x) => ({ description: x.description, type: "Ed25519", permissions: [...x.permissions] })) }] }));
  const res = await runP;
  await env.close();
  assert.equal(res.status, "completed", JSON.stringify(b.outcomes));
  const own = JSON.parse(fs.readFileSync(path.join(env.runDir, "boot-1", "owner_step.json"), "utf8"));
  assert.equal(own.api_key_sha256, crypto.createHash("sha256").update(apiKey).digest("hex"));
  assert.deepEqual(own.key_lists.map((l) => l.phase), ["before_register", "after_register", "after_delete"]);
  assert.deepEqual(own.account_check, { status: 200, code: 0, can_trade: true });
  const v = bootView(path.join(env.runDir, "boot-1"));
  assert.ok(v.recs.some(({ rec }) => rec.reason_code === "OP_BIND_KEY" && rec.detail === `api_key_sha256=${own.api_key_sha256}`));
  assert.ok(v.relay.some((l) => l.dir === "ex_resp" && l.run === "operator/account" && l.status === 200 && l.target === "real"));
  assert.ok(v.relay.some((l) => l.dir === "ex_req" && l.run === "K2/1" && l.target === "real"));
  assert.ok(!JSON.stringify(v.relay).includes(apiKey), "the API key string is never logged");
  assert.ok(fs.existsSync(path.join(env.runDir, "boot-1", "witness", "r001-boot-start", "account-ALL-1.json")));
  assert.ok(!fs.existsSync(path.join(env.runDir, "boot-1", "witness_mock")), "no mock witness when no attempt targets the mock");
  assert.deepEqual(gateProblems(path.join(env.runDir, "boot-1")), []);
  assert.ok(readJsonl(path.join(env.runDir, "boot-1", "server_time.jsonl")).length >= 3);
});

test("key step: a second key with TRADE on the account stops the boot before any attempt", T, async () => {
  const env = await setup("key2");
  const b = env.boot({ deleteTimeoutMs: 1000 });
  const runP = b.run();
  await browserAgent(env, { extraTradeKey: true });
  const res = await runP;
  await env.close();
  assert.equal(res.status, "aborted");
  assert.equal(res.why, "key_list_not_one_trade_key");
  const v = bootView(path.join(env.runDir, "boot-1"));
  assert.ok(!v.H.some((h) => h.ev === "run_handed"));
});

test("key step: no registration marker within the allowed time ends the boot (registration_timeout)", T, async () => {
  const env = await setup("key3");
  const res = await env.boot({ registrationTimeoutMs: 3000 }).run();
  await env.close();
  assert.equal(res.status, "aborted");
  assert.equal(res.why, "registration_timeout");
});
