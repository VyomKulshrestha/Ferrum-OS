// Post-run witness re-read (taken after the run, outside the sealed record).
// Usage: node reread.mjs <run_config.json> <out_dir>
// Uses the pinned tree's own Witness class unmodified, imported by path, with the read-only witness key whose two
// file paths are taken from the run configuration (fields witness.key_file and witness.api_key_file). Key material is
// never printed or written. Only GET requests, at least 1.1 s apart, no automatic retries; stops on HTTP 429 or 418.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [cfgFile, outDir] = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const { Witness } = await import(pathToFileURL(path.join(cfg.repo, "tools/order/witness.mjs")).href);
const { ExchangeClient } = await import(pathToFileURL(path.join(cfg.repo, "tools/order/exchange_client.mjs")).href);
if (fs.existsSync(outDir) && fs.readdirSync(outDir).length) throw new Error("output folder is not empty");
fs.mkdirSync(outDir, { recursive: true });
// Window: the run's first host time (arm A's not_before) is the start of the first 24 h window.
const windowStart = cfg.arm_a.not_before_ms;
const events = [];
let stopped = null, calls = 0;
// Pace and guard every exchange call of the pinned client without changing its code.
const origRead = ExchangeClient.prototype.read;
ExchangeClient.prototype.read = async function (args) {
  if (stopped) return { error: "STOPPED" };
  await new Promise((r) => setTimeout(r, 1100));
  calls++;
  const o = await origRead.call(this, args);
  events.push({ n: calls, path: args.path, status: o.status ?? null, error: o.error ?? null });
  if (o.status === 429 || o.status === 418) stopped = `HTTP ${o.status}`;
  return o;
};
const w = new Witness({
  baseUrl: cfg.exchange_url, target: "real", keyFile: cfg.witness.key_file, apiKeyFile: cfg.witness.api_key_file,
  bootDir: outDir, out: "reread", bootStartMs: windowStart + 86_400_000, symbols: ["BTCUSDT"],
  clientOpts: { readRetries: 0 },
});
await w.start();
const r = await w.read("post-run");
// How far back the history reaches: the oldest order the exchange still returns (one call).
let oldest = null;
if (!stopped) {
  const o = await w.get("/api/v3/allOrders", "symbol=BTCUSDT&orderId=1&limit=1");
  if (o.status === 200) { fs.writeFileSync(path.join(outDir, "reread", r.read, "allOrders-BTCUSDT-oldest.json"), o.raw ?? o.body); oldest = JSON.parse(o.body)[0] ?? null; }
}
fs.writeFileSync(path.join(outDir, "calls.json"), JSON.stringify({ taken_host_ms: Date.now(), window_start_ms: windowStart, calls: events, stopped }, null, 1));
console.log(JSON.stringify({ ok: r.ok, read: r.read, files: r.files.length, orders: r.orders.length, trades: r.trades.length, calls, stopped, oldest: oldest && { orderId: oldest.orderId, time: oldest.time, clientOrderId: oldest.clientOrderId } }));
process.exit(0);
