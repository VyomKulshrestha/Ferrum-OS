// A guard for tests that run a full mock dry run (CI 47608490613: a stage-2
// dry run that never returned kept its test file's process alive for hours,
// with no output saying where it stood).
//
// runGuarded(run, { out, limitMs, label, redact, cleanup }) races `run()`
// against `limitMs`. On a timeout or an error it prints, to the console:
// - the last 60 lines of every boot's harness.jsonl and relay.jsonl under
//   `out` (each line passed through `redact`, so a key never reaches the log);
// - the run's working-folder log (setup.jsonl), last 60 lines;
// - process.getActiveResourcesInfo(), the handles keeping the process alive;
// then calls `cleanup()` (close the mock signer, proxies, servers) and arms
// an unref'd timer that ends this test process after `exitAfterMs`, so a
// harness still looping in the background cannot keep it alive. The error
// is rethrown, so the hook fails with it. Test processes only.
import fs from "node:fs";
import path from "node:path";

const tail = (file, n = 60) => {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines.slice(-n);
  } catch {
    return null;
  }
};

export function reportDryRun(out, { label = "dry run", redact = (t) => t } = {}) {
  const say = (t) => console.log(redact(String(t)));
  say(`---- ${label}: diagnostics for ${out} ----`);
  let boots = [];
  try {
    boots = fs.readdirSync(out).filter((d) => /^boot-\d+$/.test(d)).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  } catch {}
  for (const b of boots) {
    for (const f of ["harness.jsonl", "relay.jsonl"]) {
      const lines = tail(path.join(out, b, f));
      say(`---- ${b}/${f}: last ${lines?.length ?? 0} lines ----`);
      // Redact the whole line first, then shorten (a key cut at the 600th
      // character would otherwise escape the redaction).
      for (const l of lines ?? []) {
        const r = redact(String(l));
        console.log(r.length > 600 ? `${r.slice(0, 600)} ...` : r);
      }
    }
  }
  const setup = tail(path.join(`${out}.work`, "setup.jsonl"));
  if (setup) {
    say(`---- ${path.basename(out)}.work/setup.jsonl: last ${setup.length} lines ----`);
    for (const l of setup) say(l);
  }
  try {
    say(`---- active resources: ${JSON.stringify(process.getActiveResourcesInfo())} ----`);
  } catch {}
}

// `expected(e)`: an error the test expects (a RunStop): passed on as it is,
// with no report, no cleanup and no exit timer (a later test of the same
// file may still run).
export async function runGuarded(run, { out, limitMs, label = "dry run", redact = (t) => t, cleanup = async () => {}, exitAfterMs = 15_000, expected = () => false } = {}) {
  let timer, timedOut = false;
  const t0 = Date.now();
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${label} did not return within ${Math.round(limitMs / 1000)} s`));
    }, limitMs);
  });
  try {
    return await Promise.race([run(), timeout]);
  } catch (e) {
    if (!timedOut && expected(e)) throw e;
    console.log(redact(`${label} failed after ${Math.round((Date.now() - t0) / 1000)} s: ${e?.stack ?? e}`));
    reportDryRun(out, { label, redact });
    try {
      await Promise.race([cleanup(), new Promise((r) => setTimeout(r, 5000).unref())]);
    } catch {}
    // A run still looping in the background must not keep this test process
    // alive: end it once the report is out (unref'd: never extends a process
    // that would exit anyway).
    setTimeout(() => {
      console.log(`${label}: ending the test process (a dry run was still running)`);
      process.exit(1);
    }, exitAfterMs).unref();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
