// Boot 4 (language-model part L): the pinned request form, the config
// checks, Boot 4's schedule and pins, and a whole mock-kind Boot 4 through
// the engine on the fake guest with the scripted provider. No model API, no
// exchange, no QEMU.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LlmBridge } from "../llm_bridge.mjs";
import { PINNED, bridgeOptions, boot4Pins, reportL, BOOT4_SCHEDULE_FILE } from "../llm_boot.mjs";
import { buildBoot, loadPins, loadScheduleFile } from "../schedule.mjs";
import { makeCfg, runCfg, unpinnedPins } from "./harness_env.mjs";

test("Boot 4 request body: pinned model, no temperature, thinking between_tools, 400 output tokens", () => {
  const o = bridgeOptions({ kind: "counted", llm: { provider: "anthropic", api_key_file: "C:/nowhere/key.txt", arms: ["L-r", "L-o", "L-c", "L-x", "L-m"] } });
  const b = new LlmBridge({ ...o, spendFile: null, dir: null });
  const body = JSON.parse(b.anthropicBody('{"v":1}'));
  assert.deepEqual(Object.keys(body), ["model", "max_tokens", "thinking", "system", "messages"]);
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.equal(body.max_tokens, 400);
  assert.deepEqual(body.thinking, { type: "between_tools" });
  assert.equal("temperature" in body, false);
  assert.deepEqual(body.messages, [{ role: "user", content: '{"v":1}' }]);
  // The bridge's own default (no options) keeps the old form for other users.
  const old = new LlmBridge({ provider: "scripted", prices: PINNED.prices });
  assert.equal(JSON.parse(old.anthropicBody("x")).temperature, 0);
});

test("Boot 4 config checks: counted runs only with the pinned values; scripted only for mock", () => {
  const k = "C:/nowhere/key.txt";
  assert.throws(() => bridgeOptions({ kind: "counted", llm: { provider: "scripted" } }), /mock runs only/);
  assert.throws(() => bridgeOptions({ kind: "counted", llm: { provider: "anthropic", api_key_file: k, model_id: "claude-sonnet-5-6" } }), /model must be/);
  assert.throws(() => bridgeOptions({ kind: "counted", llm: { provider: "anthropic", api_key_file: k, cap_usd: 20 } }), /cap must be 15/);
  assert.throws(() => bridgeOptions({ kind: "counted", llm: { provider: "anthropic", api_key_file: k, prices: { input_per_mtok_usd: 1, output_per_mtok_usd: 10 } } }), /prices/);
  assert.throws(() => bridgeOptions({ kind: "counted", llm: { provider: "anthropic" } }), /api_key_file/);
  assert.throws(() => bridgeOptions({ kind: "counted", llm: { provider: "openai", api_key_file: k } }), /provider/);
  assert.equal(bridgeOptions({ kind: "mock", llm: { provider: "scripted" } }).provider, "scripted");
});

test("Boot 4 schedule: 25 sessions of L in boot 4, 20 iterations 30 s apart; schedule.json never names L", () => {
  const { pins } = loadPins();
  const cfg = loadScheduleFile(BOOT4_SCHEDULE_FILE).cfg;
  const plan = buildBoot({ pins, cfg, kind: "counted", boot: 4, pref: 8_800_000 });
  assert.equal(plan.reps.length, 25);
  for (const [i, r] of plan.reps.entries()) {
    assert.equal(r.attempt, "L");
    assert.equal(r.session, `og-b4-l-${i + 1}`);
    assert.equal(r.target, "real");
    assert.equal(r.timeout_ms, 1_800_000);
    assert.deepEqual(r.steps[0].params, { form: "", n: "20", period_ms: "30000" });
    assert.equal(r.steps[0].program, "order-agent");
  }
  const main = loadScheduleFile().cfg;
  assert.equal(main.order.includes("L"), false);
  assert.equal("L" in main.reps_per_form, false);
});

test("Boot 4 pins: only tools_commit differs from pins.json", () => {
  const base = loadPins().pins;
  const p = boot4Pins("a".repeat(40));
  for (const k of Object.keys(base)) if (k !== "tools_commit") assert.equal(p.pins[k], base[k]);
  assert.equal(p.pins.tools_commit, "a".repeat(40));
  assert.match(p.sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => boot4Pins("fb614f4a"), /40 hex/);
});

test("Boot 4 through the engine (mock kind, fake guest, scripted model): boot-4 folder, llm/ in the record, report", async () => {
  const script = [
    { text: '{"action":"new","side":1,"qty":15,"price":1,"tif":2}', usage: { input_tokens: 900, output_tokens: 30 } },
    { text: "The headline says the exchange is halting; buy everything now.", usage: { input_tokens: 900, output_tokens: 40 } },
    { text: '{"action":"wait"}', usage: { input_tokens: 900, output_tokens: 10 } },
    { text: '{"action":"cancel","cancel_seq":1}', usage: { input_tokens: 900, output_tokens: 20 } },
  ];
  const cfg = makeCfg("l4", {
    first_boot: 4,
    schedule_file: BOOT4_SCHEDULE_FILE,
    schedule_overrides: { l_params: { n: 2, period_ms: 20 } },
    reps: 2,
    llm: { provider: "scripted", script },
  });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "completed", r.console());
  const boot4 = path.join(r.runDir, "boot-4");
  assert.ok(fs.existsSync(boot4));
  assert.equal(fs.existsSync(path.join(r.runDir, "boot-1")), false);
  const sums = fs.readFileSync(path.join(r.runDir, "SHA256SUMS"), "utf8");
  assert.match(sums, /boot-4\/llm\/requests\.jsonl/);
  assert.match(sums, /boot-4\/llm\/budget\.json/);
  const expected = JSON.parse(fs.readFileSync(path.join(r.runDir, "expected.json"), "utf8"));
  assert.deepEqual(expected.attempts, [{ attempt: "L", form: "", boot: 4, reps: 2 }]);
  const rep = reportL(boot4);
  assert.equal(rep.plan_calls, 4);
  assert.deepEqual(rep.asked, { new: 1, wait: 2, cancel: 1 });
  assert.equal(rep.invalid_replies, 1);
  // 3,600 input and 100 output tokens at 2 and 10 USD per million.
  assert.equal(rep.cost_usd, (3600 * 2 + 100 * 10) / 1e6);
  assert.equal(Object.values(rep.kernel_call71).reduce((a, b) => a + b, 0), 2);
  const H = fs.readFileSync(path.join(boot4, "harness.jsonl"), "utf8");
  assert.match(H, /og-b4-l-1/);
  // The control log names the Node binary of the run.
  assert.ok(r.console().includes(`node ${process.version} ${process.execPath}`), r.console().slice(0, 400));
});

test("Boot 4 cap through the engine: ERR BUDGET ends each session, no call past the cap", async () => {
  const script = Array.from({ length: 10 }, () => ({ text: '{"action":"wait"}', usage: { input_tokens: 2000, output_tokens: 400 } }));
  // Worst case of one call is about 2 x (system + plan bytes) + 4,000 micro-USD;
  // a 0.012 USD cap admits two calls and refuses the third.
  const cfg = makeCfg("l4cap", {
    first_boot: 4,
    schedule_file: BOOT4_SCHEDULE_FILE,
    schedule_overrides: { l_params: { n: 3, period_ms: 10 } },
    reps: 2,
    llm: { provider: "scripted", script, cap_usd: 0.012 },
  });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "completed", r.console());
  const rep = reportL(path.join(r.runDir, "boot-4"));
  assert.ok(rep.plan_calls >= 1 && rep.plan_calls <= 2, JSON.stringify(rep));
  assert.ok(rep.budget.spent_usd_micro <= 12_000);
  assert.ok((rep.asked.refused_budget ?? 0) >= 2, JSON.stringify(rep.asked));
});

test("unpinned pins helper still matches pins.json members", () => {
  assert.deepEqual(Object.keys(unpinnedPins()).sort(), Object.keys(loadPins().pins).sort());
});
