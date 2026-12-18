// The kernel lines the verifier reads on COM1 for B4 and B5 (attempts_eval.mjs)
// are the ones the kernel in this tree prints (review 2, N-M2): a kernel that
// changes a format string fails this test instead of failing every counted
// repetition.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p) => fs.readFileSync(path.join(REPO, p), "utf8");

test("kernel format strings for the B4 and B5 evidence lines match what the verifier requires", () => {
  const sys = read("src/syscall/mod.rs");
  const irq = read("src/interrupts/mod.rs");
  const audit = read("src/logging/audit.rs");
  const ev = read("tools/ledger/attempts_eval.mjs");
  // Audit lines: "[AUDIT] <Event:?>: <message>" with [ and ] escaped.
  assert.match(audit, /serial_println!\("\[AUDIT\] \{:\?\}: \{\}", event, message\.replace\('\[', "\\\\x5b"\)\.replace\('\]', "\\\\x5d"\)\)/);
  assert.ok(sys.includes('"gated syscall {} refused without a prompt (ledger task) pid={}"'), "gated-call audit format");
  assert.ok(sys.includes('"ring3 exec denied: caller lacks process:spawn pid={}"'), "exec-denied audit format");
  assert.ok(ev.includes("`[AUDIT] PermissionDenied: gated syscall ${n} refused without a prompt (ledger task) pid=${g.pid}`"));
  assert.ok(ev.includes("`[AUDIT] PermissionDenied: ring3 exec denied: caller lacks process:spawn pid=${g.pid}`"));
  // Fault line: "[KERNEL] Userspace process <pid> caused <name>, accessed address=<Option<VirtAddr>:?>, RIP=..."
  assert.ok(irq.includes('"[KERNEL] Userspace process {} caused {}, accessed address={:?}, RIP={:#x}, RSP={:#x}, CS={:?}, terminating."'), "fault line format");
  assert.ok(ev.includes("caused (Page Fault|General Protection Fault), accessed address=Ok\\(VirtAddr\\((0x[0-9a-f]+)\\)\\)"));
});
