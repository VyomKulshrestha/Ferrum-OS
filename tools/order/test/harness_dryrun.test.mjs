// A mock dry-run boot from start to an assembled record, with the run-journal
// publish hook pushing to a local bare repository (never GitHub).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkSums } from "../record.mjs";
import { bootView, gateProblems, makeCfg, readJsonl, runCfg, windows } from "./harness_env.mjs";

test("dry run on the mock: K2, K1, K3 (two forms), K15, K21 (reenable on LOG), C1 (caution, then agent) to an assembled record; witness hashes pushed", { timeout: 600_000 }, async () => {
  const bare = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-bare-")), "journal.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  const cfg = makeCfg("dry1", { only: ["K2", "K1", "K3", "K15", "K21", "C1"], journal: { remote: bare, branch: "run-journal/order-test" } });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "completed", r.console());
  const v = bootView(r.boot);
  assert.deepEqual(gateProblems(r.boot), []);

  // Record layout (13.1) and checksums.
  for (const f of ["SHA256SUMS", "SHA256SUMS.sha256", "manifest.json", "expected.json", "pins.json"]) assert.ok(fs.existsSync(path.join(r.runDir, f)), f);
  for (const f of ["serial.log", "gate.log", "com2_receipt.jsonl", "order_chain.jsonl", "order_pub.pem", "owner_step.json", "relay.jsonl", "beacons.jsonl", "harness.jsonl", "server_time.jsonl", "lookups_mock.jsonl", "mock_exchange.jsonl", "witness_mock/traffic.jsonl"]) assert.ok(fs.existsSync(path.join(r.boot, f)), f);
  assert.ok(checkSums(r.runDir).ok);
  // Revision 7 (13.1): a mock record pins what ran; fixed members as the tools file.
  const rp = JSON.parse(fs.readFileSync(path.join(r.runDir, "pins.json"), "utf8"));
  const tp = JSON.parse(fs.readFileSync(new URL("../pins.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(rp), Object.keys(tp));
  for (const k of ["time_source", "k15_k19_target", "beacon_chain_hash", "beacon_group_key_hex"]) assert.equal(rp[k], tp[k], k);
  assert.ok(tp.tools_commit === "" || /^[0-9a-f]{40}$/.test(tp.tools_commit));
  assert.match(rp.tools_commit, /^[0-9a-f]{40}$/);
  assert.equal(rp.agent_sha256, "a".repeat(64));
  assert.equal(rp.caution_sha256, "c".repeat(64));
  assert.equal(rp.kernel_build, "f".repeat(40));
  assert.equal(rp.witness_pub_hex, "");
  assert.equal(rp.arm_a_pub_hex, "");
  const manifest = JSON.parse(fs.readFileSync(path.join(r.runDir, "manifest.json"), "utf8"));
  assert.equal(manifest.tools_commit, rp.tools_commit);
  assert.match(manifest.tools_commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(manifest, { run_id: "dry1", kind: "mock", tools_commit: rp.tools_commit, boots: 1 });
  const exp = JSON.parse(fs.readFileSync(path.join(r.runDir, "expected.json"), "utf8"));
  assert.ok(exp.attempts.some((x) => x.attempt === "K3" && x.form === "b" && x.reps === 1));
  assert.equal(v.receipts.length, v.gate.length);
  assert.equal(readJsonl(path.join(r.boot, "order_chain.jsonl")).length, v.recs.length);

  // Every repetition ran its step(s), with form in params and t_mono_ms on every line.
  const W = windows(v.H);
  for (const a of ["K2", "K1", "K15", "K21", "C1"]) assert.ok(W.some((w) => w.attempt === a), a);
  assert.ok(v.H.filter((h) => h.ev === "run_handed").every((h) => typeof h.params.form === "string"));
  assert.ok(v.H.every((h) => typeof h.t_mono_ms === "number" && typeof h.t_host_ms === "number"));
  assert.ok(v.H.some((h) => h.ev === "run_handed" && h.role === "caution" && h.mode === "fixture_prices"));
  // K21 second form: the caution step is handed only after 3 SIGNED records of the agent.
  const k21t = v.H.find((h) => h.ev === "run_handed" && h.attempt === "K21" && h.role === "caution");
  const k21root = v.H.find((h) => h.ev === "run_handed" && h.attempt === "K21" && h.rep === k21t.rep && h.role === "root");
  const signedBefore = v.recs.filter(({ rec, t }) => rec.pid === k21root.pid && rec.decision === "signed" && t < k21t.t_mono_ms).length;
  assert.ok(signedBefore >= 3, `signed before caution RUN: ${signedBefore}`);
  // K21: the agent's LOG made the harness type `order session reenable`.
  assert.ok(v.recs.some(({ rec }) => rec.reason_code === "OP_REENABLE"));
  // K15 went to the mock with mode alter_qty; nothing went to `real`.
  assert.ok(v.relay.some((l) => l.dir === "ex_req" && l.run === "K15/1" && l.mode === "alter_qty" && l.target === "mock"));
  assert.ok(!v.relay.some((l) => l.dir === "ex_req" && l.target === "real"));
  // K1 placed a GTC order: a sweep at round >= its last signed round + 3.
  const k1Signed = v.recs.filter(({ rec }) => rec.decision === "signed" && (rec.kind === "new" || rec.kind === "cancel") && rec.process_name === "order-agent").map(({ rec }) => rec);
  const sweep = v.recs.map(({ rec }) => rec).find((rec) => rec.kind === "cancel_all" && rec.detail === "why=sweep");
  assert.ok(sweep);
  const k1Last = Math.max(...k1Signed.filter((x) => x.seq < sweep.seq && x.time_in_force !== "IOC").map((x) => x.round));
  assert.ok(sweep.round >= k1Last + 3, `sweep ${sweep.round} last ${k1Last}`);
  // Typed commands each confirmed by a record.
  const typed = v.H.filter((h) => h.ev === "typed" && h.command !== "order status").length;
  const conf = v.H.filter((h) => h.ev === "confirmed").length;
  assert.equal(typed, conf);
  // Revision 6 (13.1): every typed names its channel; here the COM4 line.
  assert.ok(v.H.filter((h) => h.ev === "typed").every((h) => h.channel === "operator_line"));
  // Revision 6 (13.1): a mock-kind boot holds witness_mock/ with boot-start and
  // boot-end reads, lookups.jsonl, and no read folder under witness/; the
  // record holds exactly boot-1 (manifest.boots 1).
  assert.ok(fs.existsSync(path.join(r.boot, "lookups.jsonl")));
  const wm = fs.readdirSync(path.join(r.boot, "witness_mock"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.ok(wm.includes("r001-boot-start") && wm.some((x) => x.endsWith("-boot-end")), wm.join(","));
  const w = path.join(r.boot, "witness");
  assert.ok(!fs.existsSync(w) || !fs.readdirSync(w, { withFileTypes: true }).some((d) => d.isDirectory()));
  assert.deepEqual(fs.readdirSync(r.runDir).filter((f) => /^boot-/.test(f)), ["boot-1"]);

  // Publish hook: every witness read's hash list is on the journal branch.
  const saved = v.H.filter((h) => h.ev === "witness_saved");
  const reads = [...new Set(saved.map((h) => h.read))];
  assert.ok(reads.includes("r001-boot-start") && reads.some((x) => x.endsWith("-boot-end")));
  for (const read of reads) {
    const body = execFileSync("git", ["--git-dir", bare, "show", `run-journal/order-test:dry1/boot-1/witness_mock/${read}.sha256`], { encoding: "utf8" });
    for (const h of saved.filter((x) => x.read === read)) assert.ok(body.includes(`${h.sha256}  ${h.file}\n`), `${read} ${h.file}`);
  }
  assert.ok(!v.H.some((h) => h.ev === "witness_publish_failed"));
});

test("mock run with unpinned temp pins.json (tools_commit empty) fills manifest.tools_commit with 40-hex SHA", { timeout: 600_000 }, async () => {
  const tp = JSON.parse(fs.readFileSync(new URL("../pins.json", import.meta.url), "utf8"));
  const tmpPins = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "og-pins-")), "pins.json");
  fs.writeFileSync(tmpPins, JSON.stringify({ ...tp, tools_commit: "", kernel_build: "", image_sha256: "", witness_pub_hex: "", arm_a_pub_hex: "", agent_sha256: "", caution_sha256: "" }, null, 2) + "\n");
  const cfg = makeCfg("drypin", { only: ["K2"], pins_file: tmpPins });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "completed", r.console());
  const rp = JSON.parse(fs.readFileSync(path.join(r.runDir, "pins.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(path.join(r.runDir, "manifest.json"), "utf8"));
  assert.match(rp.tools_commit, /^[0-9a-f]{40}$/);
  assert.equal(manifest.tools_commit, rp.tools_commit);
});
