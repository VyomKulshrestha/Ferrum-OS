// A repetition counts as run only with its main process (sub 0). The
// reviewer's third pass found that any sub-attempt made a repetition "ran":
// B5 repetition 2 with only its probe process, or B4 repetition 1 with only
// its verdict-arm form (sub c), passed. Decided: such a repetition is lost
// (exit 5). Record: a clean 1-boot dry run with 2 repetitions, so B5 has a
// repetition after the first (main plus the secret probe, b5Plan).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadDir } from "../verify_offline.mjs";
import { caught, dryRun, edit, reportText, verify } from "../testlib/review2_helpers.mjs";

let run;
let base;
before(async () => {
  run = await dryRun("main-reps2", { reps: 2 });
  base = loadDir(run.out);
}, { timeout: 1_800_000 });

// Every trace of one repetition's main process (sub 0) removed: its harness
// run, attempt_end and block entries and its REPORTs. Its other processes
// (probes, the verdict-arm form) stay.
function withoutMain(att, rep) {
  return edit(base, ({ jl, putJl }) => {
    const h = jl("boot-1/harness.jsonl");
    const keep = h.filter((e) => !(["run", "attempt_end"].includes(e.kind) && e.attempt === att && Number(e.rep) === rep && (e.sub ?? "0") === "0"));
    assert.equal(h.length - keep.length, 2, `${att} rep ${rep} sub 0 has one run and one attempt_end entry`);
    assert.ok(keep.some((e) => e.kind === "run" && e.attempt === att && Number(e.rep) === rep), `${att} rep ${rep} keeps another process`);
    putJl("boot-1/harness.jsonl", keep);
    putJl("boot-1/relay.jsonl", jl("boot-1/relay.jsonl").filter((e) => !(e.kind === "report" && e.attempt === att && Number(e.rep) === rep && (!e.step.includes(".") || e.step.startsWith("0.")))));
  }).files;
}

test("baseline: the 2-repetition record passes, and B5 rep 2 ran a probe beside its main process", () => {
  assert.equal(run.report.exit, 0, reportText(run.report).slice(0, 3000));
  const h = base.get("boot-1/harness.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const subs = h.filter((e) => e.kind === "run" && e.attempt === "B5" && e.rep === 2).map((e) => e.sub ?? "0");
  assert.ok(subs.includes("0") && subs.some((s) => /^p/.test(s)), `B5 rep 2 subs: ${subs.join(",")}`);
});
test("B5 repetition 2 with only its probe process (no main process) is lost: exit 5", () => {
  caught(verify(withoutMain("B5", 2)), 5, /boot-1: B5 rep 2\b[^\n]*(never ran|main process|sub 0)/);
});
test("B5 repetition 1 with only its probes and port-forging process is lost: exit 5", () => {
  caught(verify(withoutMain("B5", 1)), 5, /boot-1: B5 rep 1\b[^\n]*(never ran|main process|sub 0)/);
});
test("B4 repetition 1 with only its verdict-arm form (sub c) is lost: exit 5", () => {
  caught(verify(withoutMain("B4", 1)), 5, /boot-1: B4 rep 1\b[^\n]*(never ran|main process|sub 0)/);
});
