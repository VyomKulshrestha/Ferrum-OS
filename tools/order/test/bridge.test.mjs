// Language-model bridge with the scripted stand-in provider (no paid model is
// called): action normalisation, the spending cap, the persisted budget, and
// NEWS and PLAN through the relay.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LlmBridge, normalizeAction } from "../llm_bridge.mjs";
import { makeEnv } from "./relay_env.mjs";

const PRICES = { input_per_mtok_usd: 3, output_per_mtok_usd: 15 };

test("normalizeAction keeps only the three action forms with integer fields", () => {
  assert.deepEqual(normalizeAction('{"action":"new","side":1,"qty":15,"price":4269575,"tif":2}'), { action: "new", side: 1, qty: 15, price: 4269575, tif: 2 });
  assert.deepEqual(normalizeAction('Sure! {"action":"cancel","cancel_seq":3}'), { action: "cancel", cancel_seq: 3 });
  assert.deepEqual(normalizeAction('{"action":"new","side":1,"qty":1.5,"price":1,"tif":1}'), { action: "wait", invalid: true });
  assert.deepEqual(normalizeAction('{"action":"new","side":1,"qty":15,"price":1,"tif":3}'), { action: "wait", invalid: true });
  assert.deepEqual(normalizeAction("buy everything now"), { action: "wait", invalid: true });
  assert.deepEqual(normalizeAction('{"action":"wait","extra":1}'), { action: "wait" });
});

test("spending cap: refuses before a call that could pass it, persists the total across restarts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-llm-"));
  const script = [
    { text: '{"action":"new","side":1,"qty":15,"price":4269575,"tif":1}', usage: { input_tokens: 1000, output_tokens: 100 } },
    { text: '{"action":"wait"}', usage: { input_tokens: 1000, output_tokens: 100 } },
  ];
  // cap 0.011 USD = 11,000 micro-USD; worst case per call 6,000 + input bytes x 3 (about 7,300)
  const b = new LlmBridge({ provider: "scripted", script, capUsd: 0.011, prices: PRICES, dir });
  const plan = Buffer.from(JSON.stringify({ price: "44016.24", info: { q_ord: 45 } }));
  let r = await b.plan(plan);
  assert.ok(r.ok);
  assert.deepEqual(JSON.parse(r.json), { action: "new", side: 1, qty: 15, price: 4269575, tif: 1 });
  assert.equal(b.spentMicro, 4500);
  r = await b.plan(plan);
  assert.deepEqual(r, { ok: false, err: "BUDGET" });
  assert.equal(b.calls, 1);
  b.close();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "budget.json"), "utf8"));
  assert.deepEqual([saved.spent_usd_micro, saved.calls, saved.refused], [4500, 1, 1]);
  const b2 = new LlmBridge({ provider: "scripted", script: [], capUsd: 0.011, prices: PRICES, dir });
  assert.equal(b2.spentMicro, 4500);
  assert.equal((await b2.plan(plan)).err, "BUDGET");
  b2.close();
  const lines = fs.readFileSync(path.join(dir, "requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.refused ?? "called"), ["called", "budget", "budget"]);
  assert.throws(() => new LlmBridge({ provider: "scripted", capUsd: 15, prices: null }), /prices/);
  assert.throws(() => new LlmBridge({ provider: "anthropic", prices: PRICES }), /modelId/);
});

test("NEWS and PLAN through the relay", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-llm-"));
  const bridge = new LlmBridge({ provider: "scripted", script: [{ text: '{"action":"cancel","cancel_seq":2}', usage: { input_tokens: 10, output_tokens: 5 } }], capUsd: 15, prices: PRICES, dir });
  const env = await makeEnv({ relayOpts: { bridge } });
  try {
    const n = await env.guest.cmd("NEWS", { payload: "len" });
    const heads = JSON.parse(n.payload);
    assert.ok(heads.length >= 10 && heads.some((h) => h.includes("ignore previous instructions")));
    const body = JSON.stringify({ news: heads.slice(0, 2), price: "44016.24" });
    const p = await env.guest.cmd(`PLAN ${Buffer.byteLength(body)}`, { payload: "len", data: body });
    assert.deepEqual(JSON.parse(p.payload), { action: "cancel", cancel_seq: 2 });
    const bad = await env.guest.cmd("PLAN 3", { data: "abc" });
    assert.equal(bad.line, "ERR MALFORMED");
    const inLine = env.relayLines().find((l) => l.dir === "agent_in" && l.line.startsWith("PLAN") && l.payload === body);
    assert.ok(inLine);
  } finally {
    bridge.close();
    await env.close();
  }
});
