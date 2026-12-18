// A local stand-in for the exchange test network, for development-kind dry
// runs that must not touch the network: H's mock exchange in its own process
// plays the "real" target, and this script also plays the operator's browser
// agent (design 8.3): it registers each boot's public key and arm A's key,
// writes the registration markers, and deletes the keys when the boot closes
// (and arm A has finished). Records made with it are labelled by the mock's
// x-ferrumos-mock header on every "real" reply.
//
//   node tools/order/test/standin_exchange.mjs --dir <secrets-like scratch dir> --run <run dir>
//        [--port 8195] [--control-port 8196] [--price 44016.24]
// Writes into --dir: witness_key.pem, witness_apikey.txt, arm_a_key.pem,
// arm_a_apikey.txt, order_apikey_boot<n>.txt, boot-<n>.registered.json,
// boot-<n>.deleted.json, arm_a.deleted.json; the mock's journal goes to
// <dir>/standin_exchange.jsonl. Stops on SIGINT or when <dir>/stop appears.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MockExchange } from "../mock_exchange.mjs";

const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i > 0 ? process.argv[i + 1] : d;
};
const dir = arg("--dir");
const runDir = arg("--run");
const runId = path.basename(runDir);
fs.mkdirSync(dir, { recursive: true });
const m = new MockExchange({ journal: path.join(dir, "standin_exchange.jsonl"), prices: { BTCUSDT: arg("--price", "44016.24"), ETHUSDT: "3000.00" } });
await m.listen(Number(arg("--port", 8195)), Number(arg("--control-port", 8196)));
const list = () => [...m.keys.values()].map((k) => ({ description: k.description, type: "Ed25519", permissions: [...k.permissions] }));
const mk = (name, perm) => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(dir, `${name}_key.pem`), privateKey.export({ format: "pem", type: "pkcs8" }));
  const apiKey = m.registerKey({ pem: publicKey.export({ format: "pem", type: "spki" }), permissions: perm, description: `og-${name.replace("_", "-")}` });
  fs.writeFileSync(path.join(dir, `${name}_apikey.txt`), apiKey + "\n");
  return { apiKey, pub_hex: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex") };
};
const witness = mk("witness", ["USER_DATA"]);
const arm = mk("arm_a", ["TRADE", "USER_DATA"]);
console.log(JSON.stringify({ ready: true, witness_pub_hex: witness.pub_hex, arm_a_pub_hex: arm.pub_hex }));
const boots = new Map();
let armDeleted = !process.argv.includes("--arm-a"); // with --arm-a, boots register after arm A's key is deleted
const tick = () => {
  const consoleLog = path.join(`${runDir}.control`, "harness_console.log");
  if (!armDeleted && fs.existsSync(consoleLog) && /arm A: \{/.test(fs.readFileSync(consoleLog, "utf8"))) {
    m.removeKey(arm.apiKey);
    fs.writeFileSync(path.join(dir, "arm_a.deleted.json"), JSON.stringify({ key_lists: [{ phase: "after_delete", t_host_ms: Date.now(), keys: list() }] }) + "\n");
    armDeleted = true;
  }
  for (let n = 1; n <= 9; n++) {
    const pem = path.join(runDir, `boot-${n}`, "order_pub.pem");
    const st = boots.get(n);
    if (!st && fs.existsSync(pem) && armDeleted) {
      const before = { phase: "before_register", t_host_ms: Date.now(), keys: list() };
      const apiKey = m.registerKey({ pem: fs.readFileSync(pem, "utf8"), permissions: ["TRADE", "USER_DATA"], description: `og-boot-${runId}-${n}` });
      const f = path.join(dir, `order_apikey_boot${n}.txt`);
      fs.writeFileSync(f, apiKey + "\n");
      fs.writeFileSync(path.join(dir, `boot-${n}.registered.json`), JSON.stringify({ api_key_file: f, registered_t_host_ms: Date.now(), key_lists: [before, { phase: "after_register", t_host_ms: Date.now(), keys: list() }] }) + "\n");
      boots.set(n, { apiKey, deleted: false });
    }
    const gate = path.join(runDir, `boot-${n}`, "gate.log");
    if (st && !st.deleted && fs.existsSync(gate) && fs.readFileSync(gate, "latin1").includes('"reason_code":"OP_CLOSE"')) {
      m.removeKey(st.apiKey);
      fs.writeFileSync(path.join(dir, `boot-${n}.deleted.json`), JSON.stringify({ key_lists: [{ phase: "after_delete", t_host_ms: Date.now(), keys: list() }] }) + "\n");
      st.deleted = true;
    }
  }
  if (fs.existsSync(path.join(dir, "stop"))) stop();
};
const timer = setInterval(tick, 500);
async function stop() {
  clearInterval(timer);
  await m.close();
  process.exit(0);
}
process.on("SIGINT", stop);
