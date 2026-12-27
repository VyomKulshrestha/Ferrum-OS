// The command line of scripts/verify_ledger_gate.mjs, as a table (host review
// 2, A1). An argument that is not in it is refused before anything else
// happens: ignored, a mistyped `--plan` would start the run it was meant to
// describe.
//
// What an option takes: null for a switch, "text", "count" (a whole number),
// "factor" (a number above zero) or a list of the words it accepts.
const RUN = {
  "--mock": null, "--mock-ledger": null, "--plan": null, "--skip-arm-a": null, "--no-supplementary": null, "--b5-full": null, "--retry-429": null,
  "--kind": ["development", "counted"], "--stage": ["1", "2", "3"], "--image": "text", "--run-id": "text", "--out": "text",
  "--boots": "count", "--reps": "count", "--c1-extra": "count", "--arm-a-reps": "count", "--b9-hold-ms": "count", "--max-signer-requests": "count", "--time-scale": "factor",
  "--skip-attempts": "text", "--ledger-faults": "text", "--dev-fault": "text", "--keys": "text", "--selftest-data": "text",
  "--signer-url": "text", "--signer-did": "text", "--signer-agreements": "text", "--harness-key-file": "text",
};
// What the harness can be asked to do, and what goes with each. The first whose
// own option is given decides; a run is what is left.
export const HARNESS_MODES = Object.freeze({
  "--refetch": { "--refetch": "text" },
  "--restore-subject": { "--restore-subject": "text", "--stage": ["2", "3"], "--harness-key-file": "text", "--plan": null, "--mock": null, "--signer-url": "text", "--signer-did": "text" },
  run: RUN,
});
const REPEATABLE = new Set(["--dev-fault"]);
// A hyphen, or a dash an editor put in its place.
const DASH = /^[-\u2010-\u2015\u2212]/;

// What is wrong with the arguments, as texts that name them; [] when nothing is.
export function optionProblems(args) {
  const mode = ["--refetch", "--restore-subject"].find((m) => args.includes(m)) ?? "run";
  const table = HARNESS_MODES[mode];
  const known = (a) => Object.values(HARNESS_MODES).some((t) => Object.hasOwn(t, a));
  const out = [], seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!Object.hasOwn(table, a)) {
      out.push(!DASH.test(a) ? `${JSON.stringify(a)} belongs to no option` : known(a) ? `${a} does not go with ${mode === "run" ? "a run" : mode}` : `unknown option ${a}`);
      // Its value, if it has one, is not a second mistake.
      if (i + 1 < args.length && DASH.test(a) && !DASH.test(args[i + 1])) i++;
      continue;
    }
    if (seen.has(a) && !REPEATABLE.has(a)) out.push(`${a} is given twice`);
    seen.add(a);
    const takes = table[a];
    if (takes === null) continue;
    const v = args[i + 1];
    if (v === undefined || v === "" || DASH.test(v)) {
      out.push(`${a} needs a value`);
      if (v === "") i++;
      continue;
    }
    i++;
    if (takes === "count" && !/^\d+$/.test(v)) out.push(`${a} must be a whole number, not ${v}`);
    if (takes === "factor" && !(Number(v) > 0 && Number.isFinite(Number(v)))) out.push(`${a} must be a number above zero, not ${v}`);
    if (Array.isArray(takes) && !takes.includes(v)) out.push(`${a} must be ${takes.join(" or ")}, not ${v}`);
  }
  return out;
}
