// How a run is started (the second host review, 27 December 2026): what the
// command line refuses, and what a plan, a dry run and a restore may contact.
// This process and every harness process it starts run under
// testlib/loopback_guard.mjs, so nothing leaves this PC whatever the code under
// test does; a test asks for no line of the guard's either.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "../testlib/loopback_guard.mjs";
import { Harness, countedPreflight, planRun, restoreSubject, stage2Pins, stage3AgreementsProblems, stage3Pins, subjectFor } from "../../../scripts/verify_ledger_gate.mjs";
import { AGREEMENTS_DRAFT_LINE, AGREEMENTS_FINAL_LINE, readAgreements } from "../stage3.mjs";
import { stage3Mock } from "../testlib/stage3_mock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const GUARD = pathToFileURL(path.join(HERE, "..", "testlib", "loopback_guard.mjs")).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage3-start-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const file = (name, text) => (fs.writeFileSync(path.join(tmp, name), text), path.join(tmp, name));
const image = file("image.bin", "no boot image"), key = file("key.txt", "a key of a test, not the real one\n");
const agreements = file("agreements.txt", "RelicTek agreements, ledger gate stage 3: DRAFT, not final\nx\n");

// The harness as a process of its own. Its children get the guard as well.
let runs = 0;
async function cli(...args) {
  const p = spawn(process.execPath, [path.join(REPO, "scripts", "verify_ledger_gate.mjs"), ...args], {
    env: { ...process.env, NODE_OPTIONS: `--import ${GUARD}`, FERRUM_LEDGER_LIVE_DIR: path.join(tmp, "live") }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  const timer = setTimeout(() => p.kill(), 15_000);
  const status = await new Promise((r) => p.on("close", r));
  clearTimeout(timer);
  return { status, out, err, blocked: err.match(/GUARD blocked .*/g) ?? [] };
}
// A development start of stage 3 as the runbook has it, with stand-in files.
const start = () => {
  const out = path.join(tmp, `run${++runs}`);
  return { out, args: ["--image", image, "--kind", "development", "--stage", "3", "--run-id", "dev-start-a1b2c3", "--harness-key-file", key, "--signer-agreements", agreements, "--boots", "1", "--reps", "1", "--arm-a-reps", "1", "--out", out] };
};
async function refused(args, out, ...res) {
  const r = await cli(...args);
  assert.deepEqual([r.status, r.blocked], [2, []], r.err.slice(0, 2000));
  for (const re of res) assert.match(r.err, re);
  assert.ok(!fs.existsSync(out) && !fs.existsSync(`${out}.work`), "no folder was made");
}

test("the guard: a request of a harness process to another host is refused and named", async () => {
  const p = spawn(process.execPath, ["-e", "fetch('https://example.invalid/').catch(() => {})"], { env: { ...process.env, NODE_OPTIONS: `--import ${GUARD}` }, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  await new Promise((r) => p.on("close", r));
  assert.match(err, /GUARD blocked example\.invalid:443/);
});

// ---- A1: the options ----------------------------------------------------------------------

for (const [name, more, re] of [
  ["--plann for --plan", ["--plann"], /unknown option --plann/],
  ["another case, --Plan", ["--Plan"], /unknown option --Plan/],
  ["a long dash from a document", ["\u2013plan"], /unknown option \u2013plan/],
  ["an option with a value that nobody knows", ["--max-signer-request", "250"], /unknown option --max-signer-request\n?$/m],
  ["a word that belongs to no option", ["plan"], /"plan" belongs to no option/],
  ["the option and its value as one word", ["--c1-extra=20"], /unknown option --c1-extra=20/],
  ["an option without its value, before another one", ["--c1-extra", "--plan"], /--c1-extra needs a value/],
  ["an option without its value, at the end", ["--c1-extra"], /--c1-extra needs a value/],
  ["a number that is none", ["--c1-extra", "2O"], /--c1-extra must be a whole number, not 2O/],
  ["a time scale that is none", ["--time-scale", "0"], /--time-scale must be a number above zero/],
  ["an option given twice", ["--boots", "3"], /--boots is given twice/],
  ["an option of another command", ["--plan", "--refetch", "x"], /--plan does not go with --refetch/],
]) {
  test(`A1: refused before anything else: ${name}`, { timeout: 90_000 }, async () => {
    const { args, out } = start();
    await refused([...args, ...more], out, /refused, nothing was started or contacted/, re);
  });
}
test("A1: a kind and a stage nobody knows, and a value missing for each option that takes one", { timeout: 90_000 }, async () => {
  const { args, out } = start();
  await refused(args.map((a) => (a === "development" ? "counterd" : a === "3" ? "4" : a)), out, /--kind must be development or counted, not counterd/, /--stage must be 1 or 2 or 3, not 4/);
  const { HARNESS_MODES, optionProblems } = await import("../harness_options.mjs");
  for (const [mode, table] of Object.entries(HARNESS_MODES)) {
    for (const [o, takes] of Object.entries(table)) {
      const alone = mode === "run" || o === mode ? [] : [mode, "x"];
      assert.equal(optionProblems([...alone, o]).some((p) => p === `${o} needs a value`), takes !== null, `${mode} ${o}`);
    }
  }
});
// Every option the harness reads is in the table, and every command line of the README passes.
test("A1: the table has every option the harness reads, and the commands of the README and of the harness's own header pass", async () => {
  const { HARNESS_MODES, optionProblems } = await import("../harness_options.mjs");
  const text = fs.readFileSync(path.join(REPO, "scripts", "verify_ledger_gate.mjs"), "utf8");
  const read = new Set([...text.matchAll(/(?:\barg\(|argv\.includes\(|a === )"(--[a-z0-9-]+)"/g)].map((m) => m[1]));
  const table = new Set(Object.values(HARNESS_MODES).flatMap((t) => Object.keys(t)));
  assert.deepEqual([...read].filter((o) => !table.has(o)), []);
  assert.deepEqual([...table].filter((o) => !read.has(o)), []);
  const header = text.slice(0, text.indexOf("\nimport "));
  const lines = [...`${header}\n${fs.readFileSync(path.join(HERE, "..", "README.md"), "utf8")}`.matchAll(/^(?:\/\/ +)?node scripts\/verify_ledger_gate\.mjs (.*)$/gm)].map((m) => m[1]);
  assert.ok(lines.length >= 11, String(lines.length));
  for (const l of lines) {
    const args = l.replace(/ {2,}\(.*$/, "").replace(/<2\|3>/, "3").replace(/development\|counted/, "counted").replace(/<[^>]*>/g, "x").replace(/[[\]]/g, "").trim().split(/\s+/);
    assert.deepEqual(optionProblems(args), [], l);
  }
});

// ---- A2: --restore-subject ------------------------------------------------------------------

test("A2: --plan --restore-subject says what it would do and contacts nothing, for either stage", { timeout: 90_000 }, async () => {
  for (const [stage, P] of [["3", stage3Pins()], ["2", stage2Pins()]]) {
    const r = await cli("--plan", "--restore-subject", "dev-x-a1b2c3", "--stage", stage, "--harness-key-file", key);
    assert.deepEqual([r.status, r.blocked], [0, []], r.err);
    assert.ok(r.out.includes(`plan only, nothing was contacted: it would read the chain at ${P.chain_url} and`) && r.out.includes(`of ${subjectFor("dev-x-a1b2c3", stage)} is a revoke, send one keyed restore of it to ${P.verdict_url}`), r.out);
    assert.ok(!r.out.includes("log:"));
  }
});
test("A2: --mock without a signer of its own is refused, and so is a signer that is neither loopback nor the pinned one", { timeout: 90_000 }, async () => {
  const base = ["--restore-subject", "dev-x-a1b2c3", "--stage", "3", "--harness-key-file", key];
  for (const more of [["--mock"], ["--signer-url", "https://example.invalid/api/v2/sir/verdict"], ["--mock", "--signer-url", stage3Pins().verdict_url]]) {
    const r = await cli(...base, ...more);
    assert.deepEqual([r.status, r.blocked], [2, []], r.out + r.err);
    assert.match(r.out, /restore-subject: refused: signer URL/);
  }
  const r = await cli(...base, "--boots", "1");
  assert.deepEqual([r.status, r.blocked], [2, []]);
  assert.match(r.err, /--boots does not go with --restore-subject/);
});
test("A2: a loopback signer on the command line is the one that is read and restored, with --mock and without it", { timeout: 120_000 }, async () => {
  const m = await stage3Mock();
  const made = [];
  try {
    const runId = "test-s3cli-a1b2c3", subject = subjectFor(runId, 3);
    const args = ["--restore-subject", runId, "--stage", "3", "--harness-key-file", m.options.harnessKeyFile, "--signer-did", m.options.signerDid, "--signer-url", m.url];
    for (const more of [["--mock"], []]) {
      await fetch(m.url, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": m.keys.harnessKey }, body: JSON.stringify({ action: "revoke", subject, reason: "t" }) });
      const seen = [m.signer.counts.posts, m.signer.counts.gets];
      const plan = await cli(...args, ...more, "--plan");
      assert.deepEqual([plan.status, plan.blocked, m.signer.counts.posts, m.signer.counts.gets], [0, [], ...seen], plan.out + plan.err);
      const r = await cli(...args, ...more);
      made.push(/^log: (.*)$/m.exec(r.out)?.[1]);
      assert.deepEqual([r.status, r.blocked, m.signer.revoked.has(subject)], [0, [], false], r.out + r.err);
      assert.match(r.out, /restore-subject: restored: ferrum-s3-test-s3cli-a1b2c3-agent/);
    }
  } finally {
    for (const d of made) if (d) fs.rmSync(d, { recursive: true, force: true });
    await m.close();
  }
});
test("A2: restoreSubject keeps to loopback for a loopback signer, whatever else it is told", async () => {
  // Port 1 answers nobody: the chain cannot be read, and nothing else is asked.
  const r = await restoreSubject({ stage: 3, runId: "dev-x-a1b2c3", signerUrl: "http://127.0.0.1:1/api/v2/sir/verdict", harnessKeyFile: key, plan: true });
  assert.deepEqual([r.exit, r.logDir], [0, null], r.outcome);
  assert.match(r.outcome, /chain at http:\/\/127\.0\.0\.1:1\/api\/v2\/a2a\/pass/);
});

// ---- A3: --mock-ledger ------------------------------------------------------------------------

test("A3: --mock-ledger with stage 2 or 3 would use the live signer: refused by a start and by --plan", { timeout: 120_000 }, async () => {
  for (const stage of ["3", "2"]) {
    const { args, out } = start();
    const a = [...args.map((x, i) => (args[i - 1] === "--stage" ? stage : x)), "--mock-ledger"];
    await refused(a, out, /--mock-ledger with the signer https:\/\/relicagentarmor\.com.*never uses a signer that is not on loopback/);
    const p = await cli(...a, "--plan");
    assert.deepEqual([p.status, p.blocked], [2, []], p.err);
    assert.match(p.out, /the run would be refused:\n- --mock-ledger with the signer/);
  }
  const P = stage3Pins(), o = { mock: false, mockLedger: true, stage: 3, kind: "development", runId: "dev-x-a1b2c3", out: path.join(tmp, "never"), signerUrl: P.verdict_url, signerAgreements: agreements, harnessKeyFile: key, image, boots: 1, reps: 1, c1Extra: 0, armAReps: 1 };
  await assert.rejects(new Harness(o).setup(), /refusing to start: --mock-ledger with the signer/);
  // A signer on loopback has no part in a real boot either, and a dry run is no such case.
  await assert.rejects(new Harness({ ...o, signerUrl: "http://127.0.0.1:1/api/v2/sir/verdict" }).setup(), /refusing signer URL/);
  assert.ok(!planRun({ ...o, mock: true, signerUrl: "http://127.0.0.1:1/api/v2/sir/verdict" }).problems.some((p) => /mock-ledger/.test(p)));
});

// ---- B2: the agreements file -------------------------------------------------------------------

const FINAL = AGREEMENTS_FINAL_LINE.replace("YYYY-MM-DD", "2026-12-28"), body = "\nMail 1 ...\n";
test("B2: what the second host review got past the counted preflight is refused, each by name", () => {
  const P = stage3Pins();
  const bad = [
    ["stage2.txt", "RelicTek's written confirmations for stage 2, 7 December 2026" + body, /which is neither "RelicTek agreements/],
    ["any.txt", "Some file" + body, /has the first line "Some file"/],
    ["utf16.txt", Buffer.from("DRAFT. Not final." + body, "utf16le"), /which is neither/],
    ["utf16_bom.txt", Buffer.from("\ufeff" + FINAL + body, "utf16le"), /is not UTF-8 text/],
    ["blank_line.txt", "\n" + AGREEMENTS_DRAFT_LINE + body, /has the first line "", which is neither/],
    ["blank_line_final.txt", "\n" + FINAL + body, /has the first line "", which is neither/],
    ["name.txt", "ledger_gate_stage3_agreements_DRAFT_v2" + body, /which is neither/],
    ["bom.txt", "\ufeff" + FINAL + body, /begins with a byte-order mark/],
    ["space.txt", FINAL + " " + body, /which is neither/],
    ["case.txt", FINAL.toLowerCase() + body, /which is neither/],
    ["other_stage.txt", FINAL.replace("stage 3", "stage 2") + body, /which is neither/],
    ["pattern.txt", AGREEMENTS_FINAL_LINE + body, /which is neither/],
    ["date.txt", FINAL.replace("12-28", "02-30") + body, /names 2026-02-30, which is no date/],
    ["one_line.txt", FINAL + "\n", /holds nothing below its first line/],
    ["empty.txt", " \n\n", /is empty/],
  ];
  const of = (signerAgreements, kind) => (kind === "counted" ? countedPreflight({ stage: 3, kind, signerUrl: P.verdict_url, harnessKeyFile: "x", signerAgreements }) : planRun({ stage: 3, kind, runId: "dev-x-a1b2c3", out: tmp, signerUrl: P.verdict_url, signerAgreements, boots: 1, reps: 1, c1Extra: 0, armAReps: 1 }).problems).filter((p) => /--signer-agreements/.test(p));
  for (const [name, text, re] of bad) for (const kind of ["counted", "development"]) {
    const p = of(file(name, text), kind);
    assert.deepEqual([p.length, re.test(p[0] ?? "")], [1, true], `${name} ${kind}: ${p.join(" | ")}`);
  }
  // The two forms: a counted run takes the final one only; line ends may be CRLF.
  const draft = file("a_draft.txt", AGREEMENTS_DRAFT_LINE + body), final = file("a_final.txt", FINAL + body), crlf = file("a_crlf.txt", (FINAL + body).replaceAll("\n", "\r\n"));
  for (const f of [draft, final, crlf]) assert.deepEqual(of(f, "development"), []);
  for (const f of [final, crlf]) assert.deepEqual(of(f, "counted"), []);
  assert.match(of(draft, "counted")[0], /says DRAFT in its first line: a counted run needs the final file/);
  assert.deepEqual(stage3AgreementsProblems(undefined, { ...P, n1_signer_trace: false }), []);
  const x = readAgreements(fs.readFileSync(final), "counted");
  assert.deepEqual([x.form, x.date, x.problem, x.sha256.length], ["final", "2026-12-28", null, 64]);
});
test("B2: setup asks by the kind of the run, whoever starts it", async () => {
  const P = stage3Pins(), o = { mock: false, stage: 3, runId: "dev-x-a1b2c3", out: path.join(tmp, "never3"), signerUrl: P.verdict_url, signerAgreements: file("a_draft2.txt", AGREEMENTS_DRAFT_LINE + body) };
  await assert.rejects(new Harness({ ...o, kind: "counted" }).setup(), /refusing to start: .*says DRAFT in its first line/);
  await assert.rejects(new Harness({ ...o, kind: "development" }).setup(), /a remote signer needs --harness-key-file/);
  await assert.rejects(new Harness({ ...o, mock: true, kind: "development", signerUrl: "http://127.0.0.1:1/api/v2/sir/verdict", signerAgreements: file("a_any.txt", "x\ny\n") }).setup(), /refusing to start: .*which is neither/);
  assert.ok(!fs.existsSync(o.out));
});
