// For record tests: when a record's exit code is not the expected one, print
// to the console (not into the assertion message, which node cuts at about
// 4,000 characters) why it failed: the report's first line, the exit code, and
// every input-error, could-not-run, check-failure, P1, P2, P3 and
// pass-failure line in full, then the counts of losses and deviations (CI
// 47623639397 showed only a truncated report head).
//
// Given the record's files (the Map from loadDir), it also prints the
// evidence behind every P, PASS and check line that names a boot and a
// record, or an attempt and a repetition (debug run 47624402362: is there a
// SUBMIT, and where?):
// - the kernel records of that repetition's window (ledger_chain.jsonl, from
//   the lowest to the highest record its REPORT lines name);
// - the relay.jsonl lines of the repetition's agent sessions (a line belongs
//   to the session of the newest HELLO on its connection) of kind hello, in,
//   out, report, log, signer, submit, submit_error, altered;
// - every line anywhere in the boot that carries a blob whose payment hash is
//   the named record's (SUBMIT in, submit, submit_error, log), with its
//   session.
// Every printed line is redacted: the caller's `redact` (the harness key),
// XRPL family seeds, and JSON members whose name says key, secret, seed,
// token, password or authorization.
import assert from "node:assert/strict";
import { formatReport } from "../verify_offline.mjs";
import { checkSignedPayment } from "../xrpl.mjs";

const SEED_RE = /\bs[1-9A-HJ-NP-Za-km-z]{24,34}\b/g;
const SECRET_NAME_RE = /key|secret|seed|token|authorization|password/i;
// Members whose name matches SECRET_NAME_RE but hold public values.
const PUBLIC_NAMES = new Set(["kid", "public_key", "publicKey", "signing_pub_key", "SigningPubKey", "pub", "key_scan"]);
const RELAY_KINDS = new Set(["hello", "in", "out", "report", "log", "signer", "submit", "submit_error", "altered"]);
const MAX_ROWS = 400;

function redactor(extra) {
  return (v) => {
    const text = typeof v === "string" ? v : JSON.stringify(v, (k, x) => {
      if (k && !PUBLIC_NAMES.has(k) && SECRET_NAME_RE.test(k) && (typeof x === "string" || typeof x === "number")) return "[REDACTED]";
      return typeof x === "bigint" ? x.toString() : x;
    });
    return extra(String(text).replace(SEED_RE, "[REDACTED-SEED]"));
  };
}

function jsonl(files, name) {
  if (!files?.has(name)) return null;
  const out = [];
  for (const l of files.get(name).toString("utf8").split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      out.push({ unparsed: l });
    }
  }
  return out;
}

// The payment hash of a signed blob, or null.
function blobHash(hex) {
  if (typeof hex !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  try {
    return checkSignedPayment(Buffer.from(hex, "hex")).paymentHash;
  } catch {
    return null;
  }
}
function rowBlob(e) {
  if (e.kind === "in" && /^SUBMIT /.test(e.line ?? "")) return e.line.split(" ")[3] ?? null;
  if (e.kind === "submit" || e.kind === "submit_error") return e.original_blob ?? e.blob ?? null;
  if (e.kind === "log") return e.hex ?? null;
  return null;
}

// What a failure line names: { dir, seq } and/or { dir, attempt, rep }.
function itemsOf(lines) {
  const items = [];
  for (const l of lines) {
    const m = /^(boot-\d+): /.exec(l);
    if (!m) continue;
    const seq = /\brecord (\d+)\b/.exec(l);
    const ar = /\b([ABCS]\d+) rep (\d+)\b/.exec(l);
    if (!seq && !ar) continue;
    items.push({ dir: m[1], seq: seq ? Number(seq[1]) : null, attempt: ar ? ar[1] : null, rep: ar ? Number(ar[2]) : null, line: l });
  }
  return items;
}

export function dumpEvidence(R, files, { redact = (t) => t } = {}) {
  const red = redactor(redact);
  const out = [];
  const lines = [
    ...(R.p1_failures ?? []), ...(R.p2_failures ?? []), ...(R.p3_failures ?? []), ...(R.pass_failures ?? []),
    ...Object.values(R.checks ?? {}).flatMap((c) => c.errors ?? []),
  ];
  const done = new Set();
  const cache = new Map();
  for (const it of itemsOf(lines)) {
    if (!cache.has(it.dir)) {
      const relay = jsonl(files, `${it.dir}/relay.jsonl`);
      const records = jsonl(files, `${it.dir}/ledger_chain.jsonl`);
      const sess = new Map();
      const rows = (relay ?? []).map((e, i) => {
        if (e.kind === "hello") sess.set(e.conn, e.session ?? null);
        return { i, e, session: e.session ?? sess.get(e.conn) ?? null };
      });
      cache.set(it.dir, { rows, records: records ?? [], missing: !relay || !records });
    }
    const { rows, records, missing } = cache.get(it.dir);
    // The repetition: as named, else from the REPORT naming the record.
    let attempt = it.attempt;
    let rep = it.rep;
    if ((!attempt || rep === null) && it.seq !== null) {
      const r = rows.find((x) => x.e.kind === "report" && x.e.record_seq === it.seq);
      if (r) ({ attempt, rep } = r.e);
    }
    const key = `${it.dir}|${attempt}|${rep}|${it.seq}`;
    if (done.has(key)) continue;
    done.add(key);
    out.push(`==== evidence for: ${red(it.line)}`);
    if (missing) {
      out.push(`  (${it.dir}: relay.jsonl or ledger_chain.jsonl is not in the record)`);
      continue;
    }
    const reports = attempt ? rows.filter((x) => x.e.kind === "report" && x.e.attempt === attempt && x.e.rep === rep) : [];
    const sessions = new Set(reports.map((x) => `${x.e.conn}|${x.session}`));
    const seqs = reports.map((x) => x.e.record_seq).filter((s) => Number.isInteger(s) && s > 0);
    if (it.seq !== null) seqs.push(it.seq);
    out.push(`  repetition: ${attempt ?? "?"} rep ${rep ?? "?"}; REPORT lines ${reports.length}; sessions (conn|session) ${[...sessions].join(", ") || "none"}`);
    if (reports.length) out.push(`  REPORT lines from relay t_ms ${reports[0].e.t_ms} to ${reports[reports.length - 1].e.t_ms}`);
    if (seqs.length) {
      const lo = Math.min(...seqs);
      const hi = Math.max(...seqs);
      out.push(`  kernel records ${lo} to ${hi} (ledger_chain.jsonl):`);
      for (const r of records) if (r && r.seq >= lo && r.seq <= hi) out.push(`    ${red(r)}`);
    }
    if (sessions.size) {
      const sel = rows.filter((x) => RELAY_KINDS.has(x.e.kind) && sessions.has(`${x.e.conn}|${x.session}`));
      out.push(`  relay.jsonl lines of those sessions: ${sel.length}${sel.length > MAX_ROWS ? `, the first ${MAX_ROWS} printed` : ""}`);
      for (const x of sel.slice(0, MAX_ROWS)) out.push(`    #${x.i} [session ${x.session}] ${red(x.e)}`);
    }
    const rec = it.seq !== null ? records.find((r) => r && r.seq === it.seq) : null;
    if (rec?.payment_sha256) {
      const h = String(rec.payment_sha256).toLowerCase();
      const hits = rows.filter((x) => {
        const ph = blobHash(rowBlob(x.e));
        return ph && String(ph).toLowerCase() === h;
      });
      const submits = hits.filter((x) => x.e.kind !== "log");
      out.push(`  lines anywhere in ${it.dir} with a blob of record ${it.seq}'s payment hash ${h}: ${hits.length}, of them SUBMIT or submit: ${submits.length}`);
      for (const x of hits) out.push(`    #${x.i} [session ${x.session}] ${red(x.e)}`);
    }
  }
  if (out.length) console.log(out.join("\n"));
}

export function dumpReport(R, label = "record", files = null, opts = {}) {
  const out = [];
  out.push(`---- ${label}: exit ${R.exit} ----`);
  out.push(formatReport(R).split("\n")[0]);
  for (const e of R.input_errors ?? []) out.push(`input: ${e}`);
  for (const e of R.cannot_run ?? []) out.push(`could not run: ${e}`);
  for (const [n, c] of Object.entries(R.checks ?? {})) for (const e of c.errors ?? []) out.push(`check ${n}: ${e}`);
  for (const e of R.p1_failures ?? []) out.push(`P1: ${e}`);
  for (const e of R.p2_failures ?? []) out.push(`P2: ${e}`);
  for (const e of R.p3_failures ?? []) out.push(`P3: ${e}`);
  for (const e of R.pass_failures ?? []) out.push(`PASS: ${e}`);
  out.push(`lost: ${(R.lost ?? []).length}, deviations: ${(R.deviations ?? []).length}, aborted boots: ${(R.aborted ?? []).length}`);
  for (const e of R.aborted ?? []) out.push(`aborted: ${e}`);
  console.log(redactor(opts.redact ?? ((t) => t))(out.join("\n")));
  if (files) {
    try {
      dumpEvidence(R, files, opts);
    } catch (e) {
      console.log(`(evidence dump failed: ${e?.message ?? e})`);
    }
  }
}

// Assert an exit code; on a mismatch, dump the report first and, given the
// record's files, the evidence behind each failure line.
export function expectExit(R, want, label, files = null, opts = {}) {
  const ok = Array.isArray(want) ? want.includes(R.exit) : R.exit === want;
  if (!ok) dumpReport(R, label, files, opts);
  assert.ok(ok, `${label}: exit ${R.exit}, wanted ${Array.isArray(want) ? want.join(" or ") : want} (the full failure lines are printed above)`);
}
