// Shared helpers for the review-2 tests (tools/ledger/test/review2_*.test.mjs):
// dry runs under their own ids (so they never race the other test files'
// records), record edits on a copy of a loaded record with the hash list
// regenerated, a weakened pins file for the --unpinned cases, and one
// assertion that checks the exit code and the reason text together.
//
// Every dry run is the mock kernel and the mock ledger on loopback port 0,
// with throwaway keys made by the harness; no QEMU, no network.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, sumsFor, verifyRecord } from "../verify_offline.mjs";
import { editor } from "./record_edits.mjs";
import { checkSignedPayment, txIdOfBlob } from "../xrpl.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "..", "..", "..");
export const RUNS_DIR = path.join(REPO, "target", "ledger-runs");

// A dry run under target/ledger-runs/review2-<id>. LEDGER_TEST_REUSE_RUNS=1
// (set by the mutation runners for verifier-only mutations) re-verifies the
// last records instead of running the harness again.
export async function dryRun(id, o = {}) {
  const runId = `review2-${id}`;
  const out = path.join(RUNS_DIR, runId);
  if (process.env.LEDGER_TEST_REUSE_RUNS === "1" && fs.existsSync(path.join(out, "SHA256SUMS"))) {
    return { out, report: verifyRecord(loadDir(out), { allowMock: true }) };
  }
  return runHarness({ mock: true, runId, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, ...o });
}

export const verify = (files, o = {}) => verifyRecord(files, { allowMock: true, ...o });

// The exit code and the reason text, both (the reason is searched in the
// formatted report and in the deviations, which the report may shorten).
export function caught(R, exit, re, msg = "") {
  const text = `${formatReport(R)}\n${(R.deviations ?? []).join("\n")}\n${(R.input_errors ?? []).join("\n")}`;
  assert.equal(R.exit, exit, `${msg} exit ${R.exit}, wanted ${exit}\n${text.slice(0, 4000)}`);
  for (const r of [].concat(re)) assert.match(text, r, `${msg} reason missing\n${text.slice(0, 4000)}`);
}
export const reportText = (R) => `${formatReport(R)}\n${(R.deviations ?? []).join("\n")}\n${(R.input_errors ?? []).join("\n")}`;

// A free-form edit: fn gets a small toolkit over a copy of the files; the hash
// list is regenerated afterwards, so only the semantic checks can notice.
export function edit(base, fn) {
  const files = new Map(base);
  const txt = (n) => files.get(n).toString("utf8");
  const put = (n, s) => files.set(n, Buffer.from(s));
  const jl = (n) => txt(n).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const putJl = (n, rows) => put(n, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const chain = (b) => txt(`${b}/ledger_chain.jsonl`).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ret = fn({ files, txt, put, jl, putJl, chain });
  const { sums, sumsSha } = sumsFor(files);
  files.set("SHA256SUMS", sums);
  files.set("SHA256SUMS.sha256", sumsSha);
  return { files, ret };
}

// One of the record_edits.mjs edits, on a copy.
export function edited(base, name, ...args) {
  const e = editor(base);
  e.apply(name, ...args);
  return e.files;
}

// The decoded validated outgoing transactions of a boot account in a view.
export function ownTxs(h, addr) {
  return (h.transactions || []).filter((t) => t.validated).map((t) => {
    try {
      const c = checkSignedPayment(Buffer.from(t.tx_blob, "hex"));
      return c.accountAddress === addr ? c : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
}
export const txIdOf = (blobHex) => txIdOfBlob(Buffer.from(blobHex, "hex"));

// A record with every piece of mock evidence removed (statuses re-signed with
// the dry run's throwaway key), plus a pins file that names the dry run's
// throwaway signer and its loopback servers: the reviewer's N-B3 setup. The
// pins file is written next to the run's work directory.
export function strippedWithWeakPins(out, kind = "development") {
  const keysFile = path.join(`${out}.work`, "standin_keys.json");
  const e = editor(loadDir(out));
  e.apply("strip-mock-evidence", keysFile, kind);
  const m = JSON.parse(e.txt("manifest.json"));
  const pins = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins.json"), "utf8"));
  const stage = String(m.stage ?? "1");
  pins.signers[stage].did_sha256 = crypto.createHash("sha256").update(e.files.get("signer/did.json")).digest("hex");
  pins.signers[stage].ed25519_hex = m.signer.ed25519_hex;
  pins.testnet_servers = m.testnet_servers;
  const weak = path.join(`${out}.work`, `review2_weak_pins_${kind}.json`);
  fs.writeFileSync(weak, JSON.stringify(pins));
  return { files: e.files, weak, pins, keysFile };
}

export function writePins(out, name, pins) {
  const p = path.join(`${out}.work`, name);
  fs.writeFileSync(p, JSON.stringify(pins));
  return p;
}
