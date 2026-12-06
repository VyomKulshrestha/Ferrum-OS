// Stage 2: the honest mock record with every agent session of a boot on ONE
// relay connection (test mode mockSharedConn, tools/ledger/agent_mock.mjs
// SharedGuestfwd), the line layout of a real QEMU boot: guestfwd carries every
// guest connection over one host socket, so relay.jsonl has a single `conn`,
// and `session` is written only on hello, bye, report and log lines. The
// verifier must attribute lines by HELLO order on that connection, as on a
// real boot (Engineer D, 847e064). Expected: the record exits 0 with
// --allow-mock, as the record with one connection per agent does
// (stage2_record.test.mjs), and real guestfwd would have delivered every
// answer to the guest connection that asked (no misrouted answer).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectedSignerRequests, runHarness, stage2Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { formatReport, loadDir, verifyRecord } from "../verify_offline.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { expectExit } from "../testlib/report_dump.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const out = path.join(REPO, "target", "ledger-runs", "test-stage2-sharedconn");
const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let mock = null, h = null, base = null, dumpOpts = {};

before(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-sharedconn-"));
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-sc-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  const didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  const redact = (t) => String(t).split(keys.harnessKey).join("[REDACTED]");
  dumpOpts = { redact };
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  let ledger = null;
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  const url = `http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  await runGuarded(() => runHarness({
    mock: true, runId: "test-s2sc-b2c3d4", out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerPerMinute: 100,
    onMockLedger: (l) => (ledger = l),
    onHarness: (x) => (h = x),
    testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
    mockSharedConn: true,
  }), { out, limitMs: 900_000, label: "stage2_sharedconn dry run", redact, cleanup: () => mock?.close() });
  base = loadDir(out);
}, { timeout: 960_000 });
after(() => mock?.close());

test("every boot's relay.jsonl has ONE connection carrying all sessions, session written only on hello, bye, report and log lines", () => {
  for (const b of ["boot-1", "boot-2"]) {
    const rows = rd(path.join(out, b, "relay.jsonl"));
    const conns = new Set(rows.filter((e) => e.conn !== undefined && e.conn !== null).map((e) => e.conn));
    assert.equal(conns.size, 1, `${b}: conn values ${[...conns].join(", ")}`);
    const hellos = rows.filter((e) => e.kind === "hello");
    const sessions = new Set(hellos.map((e) => e.session));
    assert.ok(sessions.size > 5, `${b}: ${sessions.size} sessions`);
    // A re-announcement (S1, S5 owners) replaces the previous HELLO on the connection.
    assert.ok(hellos.length >= sessions.size);
    for (const e of rows.filter((x) => ["in", "out", "signer", "submit"].includes(x.kind))) assert.ok(!("session" in e), `${b}: a ${e.kind} line carries session`);
  }
});

test("real guestfwd would have delivered every answer to the guest connection that asked (no misrouted answer)", () => {
  assert.ok(h?.mockGuestfwd?.length >= 2, "the shared mode ran in both boots");
  for (const g of h.mockGuestfwd) assert.deepEqual(g.misrouted, [], `boot ${g.boot}: ${JSON.stringify(g.misrouted.slice(0, 5))}`);
});

test("the honest stage-2 record on one shared connection: exit 0 with --allow-mock, every C14 repetition finds its unkeyed restore", () => {
  const R = verifyRecord(base, { allowMock: true });
  expectExit(R, 0, "honest stage-2 record, shared connection", base, dumpOpts);
  assert.ok(!/no unkeyed restore in the relay's log/.test(formatReport(R)));
});

test("--plan's request count (schedule.mjs SIGNER_REQUESTS) equals what this run sent, given its own C10 recovery and C11 phase (a) steps", () => {
  const runs = ["boot-1", "boot-2"].flatMap((b) => rd(path.join(out, b, "harness.jsonl"))).filter((e) => e.kind === "run");
  const c10Steps = runs.filter((e) => e.attempt === "C10" && e.params?.phase === "recovery").length;
  const c11Steps = runs.filter((e) => e.attempt === "C11" && e.params?.phase === "a").length;
  const x = expectedSignerRequests({ boots: 2, reps: 1, c1Extra: 0, armAReps: 1, observed: { c10Steps, c11Steps } });
  assert.equal(h.pacer.taken, x.observed, `pacer let out ${h.pacer.taken}; the table gives ${x.observed} (C10 recovery ${c10Steps}, C11 phase a ${c11Steps})`);
  assert.equal(h.pacer.overBudgetTaken, 0);
});
