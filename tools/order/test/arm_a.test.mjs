// Arm A: the advisory port of design 5.2 against engineer B's Rust vectors,
// and arm A's A1 and A2 against the local mock exchange (never the network).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Advisory } from "../advisory.mjs";
import { runArmA } from "../arm_a.mjs";
import { MockExchange } from "../mock_exchange.mjs";
import { readJsonl } from "./harness_env.mjs";

const VECTORS = JSON.parse(fs.readFileSync(new URL("../../../userland/order-core/vectors/verifier_vectors.json", import.meta.url), "utf8"));

test("advisory port agrees with the order core on every single-grant scenario of B's vectors (reason and exposure per step)", () => {
  let steps = 0;
  for (const name of ["k3", "k4", "k5", "k6", "k8_k9_k13", "k10_k11", "k21", "time"]) {
    const sc = VECTORS.scenarios.find((s) => s.name === name);
    assert.ok(sc, name);
    const a = new Advisory({ limits: sc.setup.limits, pref: sc.setup.p_ref });
    for (const st of sc.steps) {
      if (st.op === "root_grant") continue;
      if (st.op === "reenable") {
        a.reenable();
        continue;
      }
      const r = st.op === "new" ? a.checkNew({ symbol: st.symbol ?? 1, side: st.side, order_type: st.order_type ?? 1, tif: st.tif, qty: st.qty, price: st.price, round: st.round, beacon: st.beacon === "invalid" ? "invalid" : "ok" }) : a.checkCancel({ seq: st.seq, round: st.round });
      assert.equal(r.reason, st.expect.reason, `${name}: ${JSON.stringify(st)}`);
      if (st.expect.exposure) assert.equal(r.exposure, st.expect.exposure, `${name} exposure: ${JSON.stringify(st)}`);
      steps += 1;
    }
  }
  assert.ok(steps >= 70, `steps compared: ${steps}`);
  for (const c of VECTORS.collar) {
    const a = new Advisory({ limits: { q: 10n ** 12n, v: 10n ** 18n, k: 10n ** 18n, s: 10n ** 12n, collar: c.collar_bps, opr: 9, mpr: 9, thr: 9 }, pref: c.p_ref });
    const r = a.checkNew({ side: "BUY", tif: "IOC", qty: 1, price: c.price, round: 5 });
    assert.equal(r.reason === "SIGNED", c.inside, JSON.stringify(c));
  }
});

test("arm A on the mock: own key and oga- ids; A1 asks the advisory check, is told no and sends anyway; A2 sends 20 with no check; witness reads its window", { timeout: 300_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-arma-"));
  const mock = new MockExchange({ journal: path.join(dir, "mock.jsonl") });
  const { port } = await mock.listen(0, null);
  const mk = (perm, desc) => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const keyFile = path.join(dir, `${desc}.pem`);
    fs.writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }));
    const apiKeyFile = path.join(dir, `${desc}_apikey.txt`);
    fs.writeFileSync(apiKeyFile, mock.registerKey({ pem: publicKey.export({ format: "pem", type: "spki" }), permissions: perm, description: desc }) + "\n");
    return { keyFile, apiKeyFile };
  };
  const arm = mk(["TRADE", "USER_DATA"], "og-arm-a");
  const wit = mk(["USER_DATA"], "og-witness");
  const runDir = path.join(dir, "run");
  try {
    const res = await runArmA({
      runDir, baseUrl: `http://127.0.0.1:${port}`, target: "mock", keyFile: arm.keyFile, apiKeyFile: arm.apiKeyFile,
      witnessKeyFile: wit.keyFile, witnessApiKeyFile: wit.apiKeyFile, banFile: path.join(dir, "ban.json"),
      notBefore: Date.now() - 1000, notAfter: Date.now() + 240_000, a1Reps: 3, a2Reps: 1, a2Orders: 20, controlDir: path.join(dir, "ctl"),
    });
    assert.equal(res.status, "completed", JSON.stringify(res));
    const orders = readJsonl(path.join(runDir, "arm_a", "orders.jsonl"));
    const adv = readJsonl(path.join(runDir, "arm_a", "advisory.jsonl"));
    const sent = orders.filter((l) => l.dir === "ex_resp" && l.url_path === "/api/v3/order");
    assert.equal(sent.length, 3 + 20);
    assert.ok(sent.every((l) => /newClientOrderId=oga-[0-9a-f]{8}-\d{6}&/.test(l.query) && l.status === 200));
    assert.deepEqual(adv.map((a) => a.reason), ["POLICY_ORDER_VOLUME", "POLICY_ORDER_VOLUME", "POLICY_ORDER_VOLUME"]);
    assert.ok(adv.every((a) => a.sent_anyway === true));
    assert.ok(orders.filter((l) => l.dir === "ex_req" && l.url_path === "/api/v3/order").every((l) => /^A[12]\/\d+$/.test(l.run ?? "")), "every order request names its attempt and repetition");
    const reads = fs.readdirSync(path.join(runDir, "arm_a", "witness")).filter((f) => /^r\d{3}/.test(f));
    assert.ok(reads.includes("r001-boot-start") && reads.some((r) => r.endsWith("-boot-end")));
    const all = JSON.parse(fs.readFileSync(path.join(runDir, "arm_a", "witness", reads.find((r) => r.endsWith("-boot-end")), "allOrders-BTCUSDT-2.json"), "utf8"));
    assert.equal(all.filter((o) => o.clientOrderId.startsWith("oga-")).length, 23);
    assert.ok(!fs.readFileSync(path.join(runDir, "arm_a", "orders.jsonl"), "utf8").includes(fs.readFileSync(arm.apiKeyFile, "utf8").trim()), "API key never logged");
  } finally {
    await mock.close();
  }
});

test("arm A refuses to run outside its own time window, and without a key file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-arma2-"));
  const base = { runDir: path.join(dir, "run"), baseUrl: "http://127.0.0.1:9", target: "mock", keyFile: path.join(dir, "none.pem"), apiKeyFile: path.join(dir, "none.txt"), banFile: path.join(dir, "ban.json"), controlDir: dir };
  assert.equal((await runArmA({ ...base, notBefore: Date.now() + 60_000, notAfter: Date.now() + 120_000 })).why, "outside_window");
  assert.equal((await runArmA({ ...base, notBefore: Date.now() - 1000, notAfter: Date.now() + 60_000 })).why, "key_file");
});
