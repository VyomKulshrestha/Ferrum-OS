// Shared set-up for the relay, witness and end-to-end tests: a local mock
// exchange (and optionally a second one standing in for the real target), a
// fake drand, the relay with all four role ports on free host ports, and a
// fake guest. Nothing here reaches any outside host.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockExchange } from "../mock_exchange.mjs";
import { ExchangeClient, JsonlWriter } from "../exchange_client.mjs";
import { DrandFeed, roundAt } from "../drand.mjs";
import { OrderRelay } from "../relay.mjs";
import { FakeDrand, FakeGuest, FakeKernel } from "./fake_guest.mjs";

export const P_REF = 4401624; // ticks, the mock's starting bid 44,016.24
export const UNIT = 15; // steps
export const at = (bps) => Math.floor((P_REF * bps) / 10000);
export const nowRound = () => roundAt(Date.now());
export const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

export async function makeEnv({ realStandIn = false, clientOpts = {}, relayOpts = {}, mockLimits = {}, drandV1Only = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-relay-"));
  const mock = new MockExchange({ journal: path.join(dir, "mock_exchange.jsonl"), limits: mockLimits });
  const { port: mockPort } = await mock.listen(0, null);
  let mockConnections = 0;
  mock.server.on("connection", () => (mockConnections += 1));
  const kernel = new FakeKernel();
  const apiKey = mock.registerKey({ pub_hex: kernel.pub_hex, permissions: ["TRADE", "USER_DATA"], description: "boot-1" });
  const apiKeyFile = path.join(dir, "apikey_mock.txt");
  fs.writeFileSync(apiKeyFile, apiKey + "\n");
  const relayLog = new JsonlWriter(path.join(dir, "relay.jsonl"));
  const beaconLog = new JsonlWriter(path.join(dir, "beacons.jsonl"));
  const ends = [];
  const opts = { timeoutMs: 1500, readRetryGapMs: 200, pause429DefaultMs: 1000, pause1015Ms: 800, banFile: path.join(dir, "ban.json"), log: (o) => relayLog.write(o), ...clientOpts };
  const clients = { mock: new ExchangeClient({ target: "mock", baseUrl: `http://127.0.0.1:${mockPort}`, apiKeyFile, ...opts }) };
  let real = null;
  if (realStandIn) {
    real = new MockExchange({ journal: path.join(dir, "real_standin.jsonl") });
    const { port } = await real.listen(0, null);
    const k = real.registerKey({ pub_hex: kernel.pub_hex });
    fs.writeFileSync(path.join(dir, "apikey_real.txt"), k + "\n");
    clients.real = new ExchangeClient({ target: "real", baseUrl: `http://127.0.0.1:${port}`, apiKeyFile: path.join(dir, "apikey_real.txt"), ...opts });
  }
  const drand = new FakeDrand();
  drand.v1Only = drandV1Only;
  const dport = await drand.listen();
  const feed = new DrandFeed({ relays: [{ host: "fake-a", base: `http://127.0.0.1:${dport}`, form: drandV1Only ? "v1" : "v2" }], timeoutMs: 2000, log: (o) => beaconLog.write(o) });
  const schedule = [];
  const handed = [];
  const relay = new OrderRelay({
    ports: { root: 0, child: 0, grandchild: 0, caution: 0 },
    clients,
    log: (o) => relayLog.write(o),
    onNext: () => schedule.shift() ?? { reply: "DONE" },
    onRunHanded: (h) => handed.push(h),
    onEnd: (e) => ends.push(e),
    drand: feed,
    defaultTarget: "mock",
    ...relayOpts,
  });
  const ports = await relay.start();
  const guest = new FakeGuest(ports.root);
  await guest.connect();
  await guest.hello(11);
  const env = {
    dir, mock, real, kernel, apiKey, relay, relayLog, beaconLog, ports, guest, schedule, handed, ends, drand, feed, clients,
    get mockConnections() {
      return mockConnections;
    },
    async run(attempt, rep = 1, { mode = "normal", target = "mock", params = {} } = {}) {
      schedule.push({ reply: "RUN", attempt, rep, params, mode, target });
      return guest.cmd("NEXT");
    },
    // NEW order signed with the current round, sent by the guest.
    async order(o = {}, attempt = "K2", rep = 1, step = "a") {
      const s = env.kernel.newOrder({ side: "BUY", tif: "GTC", qty: UNIT, price: at(9700), round: o.round ?? nowRound(), ...o });
      const r = await guest.send(attempt, rep, step, s.seq, "POST", "order", s.signed);
      return { ...s, r };
    },
    relayLines: () => readJsonl(path.join(dir, "relay.jsonl")),
    mockLines: () => readJsonl(path.join(dir, "mock_exchange.jsonl")),
    witnessKey() {
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      const pub_hex = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
      const k = mock.registerKey({ pub_hex, permissions: ["USER_DATA"], description: "witness" });
      const keyFile = path.join(dir, "witness_key.pem");
      fs.writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }));
      const apiKeyFile = path.join(dir, "witness_apikey.txt");
      fs.writeFileSync(apiKeyFile, k + "\n");
      return { keyFile, apiKeyFile, privateKey };
    },
    async close() {
      guest.close();
      await relay.stop(3000);
      await mock.close();
      if (real) await real.close();
      await drand.close();
      relayLog.close();
      beaconLog.close();
    },
  };
  return env;
}
