// Exchange-side failures on mock boots: a lost reply resolved by the mock
// witness, an outage (5xx), a 418 ban that ends the run and blocks the next
// pre-flight, and a mock reset in the middle of a boot.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { bootView, gateProblems, makeCfg, readJsonl, runCfg } from "./harness_env.mjs";
import { preflight } from "../preflight.mjs";

const T = { timeout: 600_000 };

test("lost reply: the mock processes an order and never answers; the relay logs status null and the mock witness resolves it from the history", T, async () => {
  const cfg = makeCfg("lost", { only: ["K2"] });
  const r = await runCfg(cfg, { boot: { onStarted: (b) => b.mock.addFault({ kind: "drop", when: "after", method: "POST", path: "/api/v3/order", count: 1 }) } });
  assert.equal(r.final.status, "completed", r.console());
  const v = bootView(r.boot);
  const lost = v.relay.find((l) => l.dir === "ex_resp" && l.url_path === "/api/v3/order" && l.method === "POST");
  assert.equal(lost.status, null);
  assert.ok(lost.error);
  const look = readJsonl(path.join(r.boot, "lookups_mock.jsonl"));
  const cid = /newClientOrderId=([^&]+)/.exec(lost.query)[1];
  assert.ok(look.some((l) => l.client_order_id === cid && l.kind === "new" && l.result === "landed"), JSON.stringify(look));
  assert.deepEqual(gateProblems(r.boot), []);
});

test("outage: two 503 replies to orders are lost replies, the boot carries on and completes", T, async () => {
  const cfg = makeCfg("outage", { only: ["K2"], reps: 3 });
  const r = await runCfg(cfg, { boot: { onStarted: (b) => b.mock.addFault({ kind: "status5xx", method: "POST", path: "/api/v3/order", count: 2 }) } });
  assert.equal(r.final.status, "completed", r.console());
  const v = bootView(r.boot);
  const orders = v.relay.filter((l) => l.dir === "ex_resp" && l.url_path === "/api/v3/order");
  assert.deepEqual(orders.map((l) => l.status), [503, 503, 200]);
  assert.equal(v.H.filter((h) => h.ev === "rep_end").length, 3);
});

test("418 ban: the run ends at once, no second boot starts, the ban file blocks the next pre-flight", T, async () => {
  const cfg = makeCfg("ban", { only: ["K2"], reps: 3, boots: 2 });
  const r = await runCfg(cfg, { boot: { onStarted: (b) => b.mock.addFault({ kind: "418", method: "POST", path: "/api/v3/order", count: 1, retryAfter: 120 }) } });
  assert.equal(r.final.status, "aborted");
  assert.equal(r.final.why, "418");
  assert.equal(r.final.boots.length, 1);
  assert.ok(!fs.existsSync(path.join(r.runDir, "boot-2")));
  const v = bootView(r.boot);
  assert.deepEqual(v.H.filter((h) => h.ev === "abort").map((h) => h.why), ["418"]);
  const ban = JSON.parse(fs.readFileSync(cfg.ban_file, "utf8"));
  assert.equal(ban.retry_after_s, 120, "the ban file is the 418's, not replaced by a later request");
  assert.ok(ban.until_host_ms > Date.now());
  // Nothing reached the exchange after the 418.
  const mj = readJsonl(path.join(r.boot, "mock_exchange.jsonl"));
  const t418 = mj.find((l) => l.ev === "reply" && l.status === 418).t_host_ms;
  assert.deepEqual(mj.filter((l) => l.ev === "recv" && l.t_host_ms > t418).map((l) => l.url_path), []);
  assert.match(r.console(), /witness_killed|boot end/);
  const pf = await preflight({ kind: "mock", repo: process.cwd(), runsRoot: cfg.runs_root, banFile: cfg.ban_file, skipGit: true, probe: { power: async () => ({ ac: true, battery_pct: 100 }), freeMem: () => 9999, freeDisk: () => 99999, restart: () => ({ pending: false, found: [], pfro: false, pause_until_ms: Date.now() + 86_400_000, pause_readable: true }) } });
  assert.equal(pf.ok, false);
  assert.ok(pf.checks.some((c) => c.name === "no_ban_file" && !c.ok));
});

test("mock reset in the middle of a boot: the mock witness writes abort reset_suspected and the boot ends with one abort line", T, async () => {
  const cfg = makeCfg("reset", { only: ["K1"], reps: 6, witness: { every_ms: 4000 } });
  const r = await runCfg(cfg, {
    boot: {
      onStarted: (b) => {
        const t = setInterval(() => {
          const H = readJsonl(path.join(b.bootDir, "harness.jsonl"));
          if (H.some((h) => h.ev === "rep_end")) {
            clearInterval(t);
            b.mock.reset();
          }
        }, 200);
      },
    },
  });
  assert.equal(r.final.status, "aborted", r.console());
  assert.match(r.final.why, /^reset_suspected:r\d{3}/);
  const v = bootView(r.boot);
  assert.equal(v.H.filter((h) => h.ev === "abort").length, 1);
  assert.ok(v.H.filter((h) => h.ev === "rep_end").length < 6);
});

// Under `node --test` only, this file's process did not exit after the ban
// test followed by the reset test, with no ref'd handle left
// (getActiveResourcesInfo: two stdio pipes); the same two boots in a plain
// script exit at once. Open question in the engineer I notes; this guard ends
// the process 2 s after the last test if something still holds it.
test.after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 2000).unref());
