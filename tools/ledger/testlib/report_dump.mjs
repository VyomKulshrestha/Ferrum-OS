// For record tests: when a record's exit code is not the expected one, print
// to the console (not into the assertion message, which node cuts at about
// 4,000 characters) why it failed: the report's first line, the exit code, and
// every input-error, could-not-run, check-failure, P1, P2, P3 and
// pass-failure line in full, then the counts of losses and deviations (CI
// 47623639397 showed only a truncated report head).
import assert from "node:assert/strict";
import { formatReport } from "../verify_offline.mjs";

export function dumpReport(R, label = "record") {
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
  console.log(out.join("\n"));
}

// Assert an exit code; on a mismatch, dump the report first.
export function expectExit(R, want, label) {
  const ok = Array.isArray(want) ? want.includes(R.exit) : R.exit === want;
  if (!ok) dumpReport(R, label);
  assert.ok(ok, `${label}: exit ${R.exit}, wanted ${Array.isArray(want) ? want.join(" or ") : want} (the full failure lines are printed above)`);
}
