// Process-tree capability revocation (src/security/revoke.rs): boots the
// image and checks, with real ring-3 processes, that
//   - a task loses the token and its next gated call is refused;
//   - a child started before the revoke loses it;
//   - a grandchild whose parent exited before the revoke loses it;
//   - a child started after the revoke does not hold it (Exec rule and a
//     manifest-granting launcher);
//   - a child cannot be given more than its parent holds;
//   - a call already in its handler completes, the next one is refused;
//   - the audit record lists exactly the affected pids;
//   - tasks outside the tree keep their tokens;
// first through `test-syscall revoke-tree` (one run, in the kernel), then
// through the operator's own `cap revoke-tree <pid> <token>` on a live tree.
//
//   node scripts/verify_revoke_tree.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootShell, report } from "./lib/qemu_shell.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"}\t${name}${detail ? "\t" + detail : ""}`);
const field = (text, name) => (text.match(new RegExp(`\\b${name}=([^\\s]*)`)) || [])[1];
const lines = (text, tag) => text.split(/\r?\n/).filter((l) => l.includes(tag)).join(" ");
const TOKEN = "cap:crypto:rng";
const sorted = (...pids) => pids.map(Number).sort((a, b) => a - b).join(",");
const deniedAfterUse = (v) => /^denied:[1-9]\d*$/.test(v || "");
// Audit records for one root, read from the serial log.
const auditFor = (serial, root) =>
  serial.split(/\r?\n/).filter((l) => l.includes("[AUDIT] CapabilityRevoked: revoke-tree") && new RegExp(`root=${root}\\b`).test(l));

let shell;
try {
  shell = await bootShell(repo, "revoke-tree-serial.log");
  check("boot reaches shell prompt", true, `boot_ms=${shell.bootMs}`);

  // ---- 1. the whole scenario inside the kernel ----
  let out = await shell.command("test-syscall revoke-tree", 90);
  const all = lines(out, "selftest revoke-tree:");
  const root = field(all, "root"), middle = field(all, "middle"), grand = field(all, "grandchild"), outsider = field(all, "outsider");
  check("tree built: root, middle, grandchild, outsider", !!(root && middle && grand && outsider), `root=${root} middle=${middle} grandchild=${grand} outsider=${outsider}`);
  check("a child cannot be given more than its parent holds", field(all, "middle_narrowed") === "true");
  check("grandchild records root and middle as ancestors", field(all, "lineage_ok") === "true");
  check("middle process exited and was reaped before the revoke", field(all, "middle_gone") === "true");
  check("tree and outsider were making allowed calls before the revoke", field(all, "alive_before") === "true");
  check("revoke touched exactly root and grandchild", field(all, "pids_exact") === "true", `pids=${field(all, "pids")} expected=${field(all, "expected")}`);
  check("tokens removed from root and grandchild", field(all, "tokens_gone") === "true");
  check("purge hook (test double) removed the entries of every tree member, the exited middle included, and kept the outsider's", field(all, "hook_ok") === "true", `purged=${field(all, "purged")} left=${field(all, "hook_left")}`);
  check("revoke epoch advanced by one", field(all, "epoch_ok") === "true");
  check("root: allowed calls, then its next gated call refused", deniedAfterUse(field(all, "root_exit")), `root_exit=${field(all, "root_exit")}`);
  check("grandchild whose parent exited: next gated call refused", deniedAfterUse(field(all, "grandchild_exit")), `grandchild_exit=${field(all, "grandchild_exit")}`);
  check("child started after the revoke (Exec rule) does not hold the token", field(all, "late_child_has_token") === "false" && field(all, "late_child_marked") === "true");
  check("its first gated call is refused", field(all, "late_child_exit") === "denied:0", `late_child_exit=${field(all, "late_child_exit")}`);
  check("child granted the token by a launcher after the revoke does not hold it", field(all, "brokered_has_token") === "false" && field(all, "brokered_exit") === "denied:0", `brokered_exit=${field(all, "brokered_exit")}`);
  check("outsider keeps its token and keeps running", field(all, "outsider_alive") === "true" && field(all, "outsider_has_token") === "true");
  check("call already in its handler completes; the next is refused", field(all, "midcall_exit") === "denied:1", `midcall_exit=${field(all, "midcall_exit")}`);
  check("revoke of pid 0 and of an unknown token refused", field(all, "root0_refused") === "true" && field(all, "unknown_token_refused") === "true");
  check("self-test pass line", field(all, "pass") === "true");
  const rec1 = auditFor(shell.serial(), root);
  check("one audit record for the revoke, listing exactly root and grandchild",
    rec1.length === 1 && field(rec1[0], "pids") === sorted(root, grand) && field(rec1[0], "token") === TOKEN, (rec1[0] || "no record").trim());

  // ---- 2. cases from revoke review 1 (real spawn paths, holes H1-H8) ----
  out = await shell.command("test-syscall revoke-extra", 180);
  const extra = out.split(/\r?\n/).filter((l) => l.includes("selftest revoke-extra:"));
  const caseLine = (name) => extra.find((l) => l.includes(`case=${name} `)) || "";
  const extraCases = [
    ["applaunch", "real AppLaunch from a ring-3 launcher after a revoke: the app neither holds the token nor gets its resource"],
    ["exec", "real Exec from a ring-3 parent: a later revoke reaches the child and refuses the parent"],
    ["sysall", "cap:system:all holder loses the token's power; a child started after it asking for cap:system:all is refused too"],
    ["deadroot", "revoke of an exited, reaped root: live child refused, root's pending entry purged, outsider kept"],
    ["model", "userspace model registry (read first by the dispatcher) loses the token"],
    ["unknown", "revoke of a pid never issued is refused: nothing touched"],
    ["reuse", "ids are never handed out twice in a boot; a revoke of a reaped pid touches no newcomer"],
    ["irqoff", "revoke_tree works when called with interrupts already off and leaves them off"],
    ["hooklock", "a purge hook may take its own lock and the scheduler's; duplicate and ninth hook refused"],
    ["auditbusy", "with the audit ring busy, the revoke record is deferred, not lost"],
    ["depth", "ancestor lists stop at 32; a deeper spawn is refused; a revoke of the top reaches the bottom"],
    ["narrow", "deny entries match by name (design 6.1): after revoking cap:system:all, a separately held cap:system:observe works and both checks agree"],
  ];
  for (const [name, text] of extraCases) {
    const l = caseLine(name);
    check(text, field(l, "ok") === "true", l.replace(/.*selftest revoke-extra: /, "").trim() || "no line");
  }
  check("revoke-extra pass line", extra.some((l) => /pass=true/.test(l)));

  // ---- 3. the operator command on a live tree ----
  out = await shell.command("test-syscall revoke-setup", 60);
  const setup = lines(out, "selftest revoke-setup:");
  const sRoot = field(setup, "root"), sMid = field(setup, "middle"), sGrand = field(setup, "grandchild"), sOut = field(setup, "outsider");
  check("live tree set up, middle exited", !!(sRoot && sGrand && sOut) && field(setup, "middle_gone") === "true" && field(setup, "middle_narrowed") === "true", setup.trim());

  await shell.command("session guest");
  out = await shell.command(`cap revoke-tree ${sRoot} ${TOKEN}`);
  check("a guest session cannot run cap revoke-tree", /permission denied/.test(out) && !/revoke-tree root=/.test(out));
  await shell.command("session root");

  out = await shell.command(`cap revoke-tree 0 ${TOKEN}`);
  check("cap revoke-tree refuses pid 0", /refused: pid 0/.test(out));
  out = await shell.command(`cap revoke-tree 987654321 ${TOKEN}`);
  check("cap revoke-tree of a pid never issued: the operator sees an error", /refused: no such pid in this boot: nothing touched/.test(out), lines(out, "cap revoke-tree:").trim());

  out = await shell.command(`cap revoke-tree ${sRoot} ${TOKEN}`);
  const cmdLine = lines(out, "cap revoke-tree:");
  check("cap revoke-tree reports exactly root and grandchild", field(cmdLine, "pids") === sorted(sRoot, sGrand) && field(cmdLine, "held") === sorted(sRoot, sGrand), cmdLine.trim());
  const rec2 = auditFor(shell.serial(), sRoot);
  check("one audit record for the operator's revoke, same pids", rec2.length === 1 && field(rec2[0], "pids") === sorted(sRoot, sGrand), (rec2[0] || "no record").trim());

  out = await shell.command(`cap show ${sOut}`);
  const showOut = lines(out, "cap show:");
  check("outsider still holds the token, nothing revoked", (field(showOut, "caps") || "").split(",").includes(TOKEN) && field(showOut, "revoked") === "", showOut.trim());

  out = await shell.command("test-syscall revoke-check", 60);
  const chk = lines(out, "selftest revoke-check:");
  check("operator revoke: root's next gated call refused", deniedAfterUse(field(chk, "root_exit")), `root_exit=${field(chk, "root_exit")}`);
  check("operator revoke: grandchild's next gated call refused", deniedAfterUse(field(chk, "grandchild_exit")), `grandchild_exit=${field(chk, "grandchild_exit")}`);
  check("operator revoke: outsider untouched", field(chk, "outsider_alive") === "true" && field(chk, "outsider_has_token") === "true");
  // The middle process exited before the revoke; the record names it as an
  // exited member, and its pid was reaped long ago.
  check("operator revoke record lists the exited middle process", field(cmdLine, "exited") === String(Number(sMid)), `exited=${field(cmdLine, "exited")}`);
  // Root and grandchild have exited by now: a second revoke touches nothing live.
  out = await shell.command(`cap revoke-tree ${sRoot} ${TOKEN}`);
  check("revoke of a tree with nothing live left: the operator sees an error", /cap revoke-tree: error: nothing live touched/.test(out), lines(out, "cap revoke-tree:").trim());

  out = await shell.command("echo still-alive");
  check("the shell answers afterwards", /still-alive/.test(out));
} catch (error) {
  check("verification", false, String(error?.message || error).split("\n")[0]);
} finally {
  const serial = shell?.serial() || "";
  const fault = (serial.match(/.*(panicked at|PAGE FAULT|Page Fault|General Protection|DOUBLE FAULT).*/) || [""])[0];
  check("no kernel panic or fault", !fault, fault.trim());
  shell?.close();
}
report("Process-tree revocation verification", results);
