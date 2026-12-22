// Boot 4 bridge (review 1 of 6984253a): reply parsing, charging rules,
// provider errors stopping the part, the spend file across runs, the key
// file's byte-order mark, and the Anthropic key in the record scan. A fake
// transport stands in for the API; nothing leaves this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LlmBridge, readKeyFile, readSpend, spendInit, takeSpendLock, writeSpend } from "../llm_bridge.mjs";
import { PINNED, bridgeOptions, bridgeFactoryFor, reportL, BOOT4_SCHEDULE_FILE, DEFAULT_SPEND_FILE } from "../llm_boot.mjs";
import { makeCfg, runCfg } from "./harness_env.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "og-b4b-"));
const PLAN = Buffer.from(JSON.stringify({ v: 1, iteration: 1, news: "[]", avgprice: "{}", info: null, last: { action: "none" } }));
const FAKE_KEY = "sk-ant-test-0000-FAKE-KEY-FOR-THE-RECORD-SCAN-0000";

function keyFile(withBom = false) {
  const f = path.join(tmp(), "key.txt");
  fs.writeFileSync(f, Buffer.concat([withBom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(`  ${FAKE_KEY}\r\n`)]));
  return f;
}
function bridge(replies, extra = {}) {
  const seen = [];
  const transport = async (body, headers) => {
    seen.push({ body: JSON.parse(body), headers });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return { status: r.status, headers: r.headers ?? {}, body: Buffer.from(typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  };
  const o = bridgeOptions({ kind: "development", run_id: "t", llm: { provider: "anthropic", api_key_file: extra.keyFile ?? keyFile() } });
  // Tests only: the pinned spend file is replaced by a temporary one, created as spend-init would.
  const spendFile = extra.spendFile ?? path.join(tmp(), "spend.json");
  if (!fs.existsSync(spendFile)) spendInit(spendFile, 15_000_000);
  const b = new LlmBridge({ ...o, spendFile, dir: extra.dir ?? tmp(), transport, sleep: async () => {}, ...(extra.opts ?? {}) });
  return { b, seen };
}
const lines = (b) => fs.readFileSync(path.join(b.dir, "requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("reply parsing: text blocks only, id, request-id, stop_reason and usage as returned (thinking and cache fields kept)", async () => {
  const usage = { input_tokens: 812, output_tokens: 24, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens_details: { thinking_tokens: 0 } };
  const { b, seen } = bridge([{ status: 200, headers: { "request-id": "req_011" }, body: { id: "msg_01", type: "message", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: '{"action":"new","side":2,"qty":15,"price":8800000,"tif":2}' }], stop_reason: "end_turn", usage } }]);
  const r = await b.plan(PLAN);
  assert.deepEqual(JSON.parse(r.json), { action: "new", side: 2, qty: 15, price: 8800000, tif: 2 });
  const l = lines(b)[0];
  assert.equal(l.response_id, "msg_01");
  assert.equal(l.request_id, "req_011");
  assert.equal(l.stop_reason, "end_turn");
  assert.deepEqual(l.usage, usage);
  assert.equal(l.http_status, 200);
  assert.equal(l.cost_usd_micro, 812 * 2 + 24 * 10);
  assert.equal(seen[0].headers["anthropic-version"], PINNED.api_version);
  assert.equal("temperature" in seen[0].body, false);
  b.close();
});

test("charging: a 200 without usage and a 529 are charged their worst case, a 4xx is charged 0; the margin is in the worst case", async () => {
  const { b } = bridge([
    { status: 200, body: { id: "m", content: [{ type: "text", text: '{"action":"wait"}' }], stop_reason: "end_turn" } },
    { status: 529, body: { type: "error", error: { type: "overloaded_error", message: "x" } } },
    { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "x" } } },
  ]);
  for (let i = 0; i < 3; i++) await b.plan(PLAN);
  const L = lines(b);
  const worst = (Buffer.byteLength(b.systemText) + PLAN.length + PINNED.margin_input_tokens) * 2 + 400 * 10;
  assert.deepEqual(L.map((l) => l.worst_usd_micro), [worst, worst, worst]);
  assert.deepEqual(L.map((l) => l.cost_usd_micro), [worst, worst, worst]);
  assert.deepEqual(L.map((l) => l.error), [null, "http_529:overloaded_error", "http_400:invalid_request_error"]);
  b.close();
});

test("provider errors: three failed calls in a row stop the part, later PLANs get ERR BUDGET, onStop once", async () => {
  const stops = [];
  const e401 = () => ({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } });
  const { b } = bridge([e401(), new Error("timeout"), e401(), e401()], { opts: { onStop: (w) => stops.push(w) } });
  for (let i = 0; i < 2; i++) assert.ok((await b.plan(PLAN)).ok);
  assert.equal(b.stopped, null);
  assert.ok((await b.plan(PLAN)).ok);
  assert.equal(b.stopped, "llm_provider_errors");
  assert.deepEqual(await b.plan(PLAN), { ok: false, err: "BUDGET" });
  assert.deepEqual(stops, ["llm_provider_errors"]);
  const L = lines(b);
  assert.deepEqual(L.filter((l) => l.ev === "plan").map((l) => l.error ?? l.refused), ["http_401:authentication_error", "timeout", "http_401:authentication_error", "llm_provider_errors"]);
  assert.ok(!JSON.stringify(L).includes(FAKE_KEY));
  b.close();
});

test("a success between errors resets the count", async () => {
  const ok = { status: 200, body: { id: "m", content: [{ type: "text", text: '{"action":"wait"}' }], usage: { input_tokens: 1, output_tokens: 1 } } };
  const bad = { status: 500, body: { type: "error", error: { type: "api_error" } } };
  const { b } = bridge([bad, bad, ok, bad, bad, ok]);
  for (let i = 0; i < 6; i++) await b.plan(PLAN);
  assert.equal(b.stopped, null);
  b.close();
});

test("spend file: the cap holds across runs, and a reservation left by a crash counts as spent", async () => {
  const spendFile = path.join(tmp(), "llm_spend", "spend.json");
  const reply = () => ({ status: 200, body: { id: "m", content: [{ type: "text", text: '{"action":"wait"}' }], usage: { input_tokens: 2000, output_tokens: 400 } } });
  // Cap 0.03 USD: worst about 0.0098, cost 0.008 each.
  const opts = { capUsd: 0.03 };
  const a = bridge([reply(), reply()], { spendFile, opts: { ...opts, runId: "dev1" } });
  assert.ok((await a.b.plan(PLAN)).ok);
  assert.ok((await a.b.plan(PLAN)).ok);
  a.b.close();
  // A second run (new folder, own budget.json at 0) sees the 0.016 already spent.
  const c = bridge([reply(), reply()], { spendFile, opts: { ...opts, runId: "count1" } });
  assert.equal(c.b.spentMicro, 0);
  assert.ok((await c.b.plan(PLAN)).ok);
  assert.deepEqual(await c.b.plan(PLAN), { ok: false, err: "BUDGET" });
  c.b.close();
  let s = readSpend(spendFile);
  assert.deepEqual([s.spent_usd_micro, s.calls, s.runs], [24000, 3, { dev1: 16000, count1: 8000 }]);
  // A crash during a call leaves its reservation; the next start settles it at worst case.
  s.reserved.push({ id: "x", run_id: "count1", worst_usd_micro: 5000, t_host_ms: 1 });
  fs.writeFileSync(spendFile, JSON.stringify(s));
  const d = bridge([], { spendFile, opts: { ...opts, runId: "count2" } });
  s = readSpend(spendFile);
  assert.deepEqual([s.spent_usd_micro, s.reserved.length, s.settled_after_crash], [29000, 0, 1]);
  assert.deepEqual(await d.b.plan(PLAN), { ok: false, err: "BUDGET" });
  d.b.close();
  const rep = reportL(path.join(tmp()), { spendFile });
  assert.equal(rep.total_spend.spent_usd, 0.029);
});

test("the run's own pending reservation counts after a crash", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "budget.json"), JSON.stringify({ spent_usd_micro: 1000, pending_usd_micro: 9000, calls: 1, refused: 0 }));
  const b = new LlmBridge({ provider: "scripted", prices: PINNED.prices, dir });
  assert.equal(b.spentMicro, 10000);
  b.close();
});

test("key file: byte-order mark and whitespace removed before the header", async () => {
  assert.equal(readKeyFile(keyFile(true)), FAKE_KEY);
  const { b, seen } = bridge([{ status: 200, body: { id: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } }], { keyFile: keyFile(true) });
  await b.plan(PLAN);
  assert.equal(seen[0].headers["x-api-key"], FAKE_KEY);
  b.close();
});

test("real provider in every kind: pinned model, prices, cap and the one spend file (R2-M1)", () => {
  for (const kind of ["development", "counted", "mock"]) {
    const base = { provider: "anthropic", api_key_file: "k", arms: [...PINNED.counted_arms] };
    assert.throws(() => bridgeOptions({ kind, llm: { ...base, model_id: "claude-opus-5-6" } }), /model must be/);
    assert.throws(() => bridgeOptions({ kind, llm: { ...base, cap_usd: 50 } }), /cap must be 15/);
    assert.throws(() => bridgeOptions({ kind, llm: { ...base, prices: { input_per_mtok_usd: 4, output_per_mtok_usd: 20 } } }), /prices/);
    assert.throws(() => bridgeOptions({ kind, llm: { ...base, spend_file: "C:/elsewhere/spend.json" } }), /may not be changed/);
    assert.equal(bridgeOptions({ kind, llm: base }).spendFile, DEFAULT_SPEND_FILE);
  }
  assert.equal(bridgeOptions({ kind: "mock", llm: { provider: "scripted", spend_file: "C:/t/s.json" } }).spendFile, "C:/t/s.json");
  assert.throws(() => bridgeOptions({ kind: "mock", llm: { provider: "scripted", spend_file: DEFAULT_SPEND_FILE } }), /may not use the real spend file/);
});

test("review 3 minors: reserved and runs validated with the file named; spendInfo.created tells the truth", () => {
  const dir = tmp();
  const f = path.join(dir, "spend.json");
  fs.writeFileSync(f, JSON.stringify({ spent_usd_micro: 0, reserved: {}, runs: {} }));
  assert.throws(() => readSpend(f), /spend file .*spend\.json does not parse \(reserved/);
  fs.writeFileSync(f, JSON.stringify({ spent_usd_micro: 0, reserved: [], runs: [] }));
  assert.throws(() => readSpend(f), /spend file .*spend\.json does not parse \(runs/);
  const g = path.join(dir, "new.json");
  const b = new LlmBridge({ provider: "scripted", prices: PINNED.prices, spendFile: g });
  assert.equal(b.spendInfo.created, true);
  b.close();
  const c = new LlmBridge({ provider: "scripted", prices: PINNED.prices, spendFile: g });
  assert.equal(c.spendInfo.created, false);
  c.close();
});

test("the smaller of the run's cap and the spend file's cap applies", async () => {
  const spendFile = path.join(tmp(), "spend.json");
  spendInit(spendFile, 5_000); // 0.005 USD in the file (below one worst case), 15 USD in the run
  const reply = { status: 200, body: { id: "m", content: [{ type: "text", text: '{"action":"wait"}' }], usage: { input_tokens: 1, output_tokens: 1 } } };
  const { b } = bridge([reply], { spendFile });
  assert.deepEqual(await b.plan(PLAN), { ok: false, err: "BUDGET" });
  b.close();
});

test("missing spend file refuses a real-provider start; spend-init creates it once (R2-M2)", () => {
  const spendFile = path.join(tmp(), "llm_spend", "spend.json");
  const o = { ...bridgeOptions({ kind: "development", llm: { provider: "anthropic", api_key_file: keyFile() } }), spendFile };
  assert.throws(() => new LlmBridge({ ...o, dir: tmp() }), /is missing: a real-provider run never starts from zero/);
  spendInit(spendFile, 15_000_000);
  assert.throws(() => spendInit(spendFile, 15_000_000), /exists; it is never re-created/);
  const b = new LlmBridge({ ...o, dir: tmp() });
  assert.deepEqual([b.spendInfo.spent_usd_micro, b.spendInfo.cap_usd_micro], [0, 15_000_000]);
  b.close();
  // The run driver refuses before any boot when the pinned file is absent (only checked if it is absent here).
  if (!fs.existsSync(DEFAULT_SPEND_FILE)) assert.throws(() => bridgeFactoryFor({ kind: "development", llm: { provider: "anthropic", api_key_file: "k" } }), /spend-init/);
});

test("spend file: a corrupt file is refused by name; one writer at a time; the rename is retried on EPERM", () => {
  const dir = tmp();
  const spendFile = path.join(dir, "spend.json");
  fs.writeFileSync(spendFile, "{not json");
  assert.throws(() => readSpend(spendFile), new RegExp(`spend file .*spend\\.json does not parse.*do not delete it`));
  fs.writeFileSync(spendFile, JSON.stringify({ cap_usd_micro: 15_000_000, spent_usd_micro: 0, runs: {}, reserved: [] }));
  // A live owner (this process) holds the lock: a second taker is refused.
  const release = takeSpendLock(spendFile);
  assert.throws(() => takeSpendLock(spendFile), /is locked by pid \d+/);
  release();
  // A lock whose owner is gone is taken over.
  fs.writeFileSync(spendFile + ".lock", "2147483646\n");
  const r2 = takeSpendLock(spendFile);
  assert.equal(fs.readFileSync(spendFile + ".lock", "utf8").trim(), String(process.pid));
  r2();
  let n = 0;
  writeSpend(spendFile, { cap_usd_micro: 1, spent_usd_micro: 7, runs: {}, reserved: [] }, { rename: (a, b) => { if (++n < 3) throw Object.assign(new Error("busy"), { code: "EPERM" }); fs.renameSync(a, b); } });
  assert.equal(n, 3);
  assert.equal(readSpend(spendFile).spent_usd_micro, 7);
});

test("HTTP 429: waits for retry-after (at most 60 s) and retries twice, then the call counts as failed", async () => {
  const waits = [];
  const ok = { status: 200, body: { id: "m", content: [{ type: "text", text: '{"action":"wait"}' }], usage: { input_tokens: 1, output_tokens: 1 } } };
  const r429 = (s) => ({ status: 429, headers: { "retry-after": String(s) }, body: { type: "error", error: { type: "rate_limit_error" } } });
  const { b } = bridge([r429(3), r429(500), ok, r429(1), r429(1), r429(1)], { opts: { sleep: async (ms) => waits.push(ms) } });
  assert.ok((await b.plan(PLAN)).ok);
  assert.deepEqual(waits, [3000, 60000]);
  assert.equal(b.errorsInRow, 0);
  await b.plan(PLAN);
  assert.equal(b.errorsInRow, 1);
  const L = lines(b).filter((l) => l.ev === "plan");
  assert.equal(L[1].error, "http_429:rate_limit_error");
  assert.equal(L[1].cost_usd_micro, L[1].worst_usd_micro);
  b.close();
});

test("engine: the Anthropic key in the record is found by the scan (fake key)", async () => {
  const cfg = makeCfg("l4key", {
    first_boot: 4,
    schedule_file: BOOT4_SCHEDULE_FILE,
    schedule_overrides: { l_params: { n: 1, period_ms: 10 } },
    reps: 1,
    llm: { provider: "scripted", api_key_file: keyFile(true), script: [{ text: `{"action":"wait"} ${FAKE_KEY}`, usage: { input_tokens: 1, output_tokens: 1 } }] },
  });
  const r = await runCfg(cfg);
  assert.match(r.final.status, /^key_scan/, r.console());
  assert.match(r.console(), /KEY FOUND in boot-4[\\/]llm[\\/]requests\.jsonl/);
});

test("engine: provider errors end the boot with llm_provider_errors", async () => {
  const e = { http: { status: 401, body: JSON.stringify({ type: "error", error: { type: "authentication_error" } }) } };
  const cfg = makeCfg("l4err", {
    first_boot: 4,
    schedule_file: BOOT4_SCHEDULE_FILE,
    schedule_overrides: { l_params: { n: 3, period_ms: 10 } },
    reps: 2,
    llm: { provider: "scripted", script: [e, e, e, e] },
  });
  const r = await runCfg(cfg);
  assert.notEqual(r.final.status, "completed");
  assert.match(r.final.why ?? "", /llm_provider_errors/, r.console());
  const rep = reportL(path.join(r.runDir, "boot-4"));
  assert.equal(rep.plan_calls, 3);
  assert.equal(rep.stopped, "llm_provider_errors");
  assert.deepEqual(rep.provider_errors, { "http_401:authentication_error": 3 });
});
