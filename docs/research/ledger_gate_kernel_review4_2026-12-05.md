# Ledger gate, kernel side: fourth review (b48d244, `reap_dead` in `ledger run`)

**Verdict: this image can be pinned for the counted run.** All six points are sound. I found no blocker and no
major finding. The two minor notes below need no change before the run.

Scope: `git diff ef81aa3 b48d244` (one kernel call, `src/ledger/mod.rs:490`, plus the P1500 step of the attempts
harness). I read everything at b48d244 with `git show`, without a new worktree. I did not boot: the run engineer
holds QEMU, and every point could be settled from the code. The author's 120-run boot and the P1500 checks are their
evidence, not mine; I did not reproduce them.

## 1. Process ids: sound

- A ring-3 pid comes only from `NEXT_PID` in `process::create` (`src/process/mod.rs:877`, `:978-991`). The counter
  starts at 1, skips any id currently in use by the scheduler or the model registry, and stores `pid + 1`. It is never
  decremented.
- `drop_by_pid` (`process/mod.rs:1031-1077`) removes the process record, launch context, IPC state, heap-ledger entry,
  sockets and windows. `cleanup_dead_tasks` (`scheduler/mod.rs:1237-1256`) removes the scheduler entry and its SIMD
  area. Neither touches `NEXT_PID`, and nothing hands out an id from a free list.
- The bookkeeping counter `Task::new` (from 100) is separate and unchanged. Its ids never run ring-3 code, so they can
  never make a ledger call.
- The author's P1500 asserts strictly increasing pids over the run.

## 2. The gate's state for a dead pid: sound

- `reap_dead` does not touch `LEDGER` (`ledger/mod.rs`). Bound subjects, pending nonces, the spent ring, the
  per-pid limit of 16 and the global limit of 64 all stay keyed by pid in the gate.
- Since pids are never reused, no later process can own a dead process's pending nonce. A presentation from another
  pid still gets `NONCE_NOT_OWNED`, and P1500 checks exactly that at process 11 and at the last process.
- The dead pid's pending entries expire at the normal 60 s sweep. Until then they count toward the global 64, as
  before the change.
- Lookups by pid after a reap:
  - `no_operator_prompt(pid)`, `capabilities_of(pid)` and `task_name(pid)` now return false or None instead of the
    Dead entry's values. Nothing calls them for a dead pid: syscalls use `CURRENT_PID`, which is never a dead pid.
  - The rule "no prompts while a ledger task is alive" (`syscall/mod.rs`, `state != Dead`) treated a Dead entry as
    not alive before, and a missing entry is not alive either, so it behaves the same.
  - `agents_started` and the latch are counters in `ledger/mod.rs` and are unaffected.
  - Audit lines carry pids that are never reused, so they still name one process each.

## 3. What `reap_dead` reaps: sound

- `dead_pids` selects only `TaskState::Dead` (`scheduler/mod.rs:1202-1210`). Blocked tasks (on confirmation, sleep,
  IPC or waitpid), the bookkeeping stub (pid 100, state Running) and the kernel tasks are never Dead, so they are never
  reaped.
- A task becomes Dead only through `exit_current`, `kill`, a fault kill or a quota kill, and each drains it from the
  run queues. A Dead ring-3 task never resumes, and its kernel stack is not in use. The kernel is preempted only from
  ring 3 or at a kernel task's own safepoint, so the shell cannot run `ledger run` while the CPU is still on a dying
  agent's stack.
- The shell runs on its static stack. If the CPU is still on the dead agent's page tables (a kernel task keeps the
  last CR3), `drop_by_pid` calls `leave_address_space` first (`process/mod.rs:1052-1054`).
- This is the same reap the shell's `kill` already performed from the same context.
- Agents have no parent, so the `DEFERRED_REAPS` path never queues them. A later `reap_deferred` of a pid that is
  already gone returns false.

## 4. `flush_to_disk` on every `ledger run`: sound

- `audit.rs:266-320` uses `try_lock` (returns at once if the log is busy) and writes only new entries to
  `/disk/heliox/audit.log`.
- The counted launcher attaches only the boot image (`scripts/lib/qemu_ledger.mjs:108`). It holds no ext2 file
  system, so `/disk` is not mounted and the flush fails in microseconds. The halving loop then gives up after at most
  about 7 tries.
- It does not touch COM2. Its only serial output is the existing `[AUDIT] flush failed: ...` line on COM1, with
  `escape_controls` applied, and only when even 1 KiB does not fit. Nothing in any harness matches that line.
- The same flush already runs about once a second from the syscall path (`FLUSH_PENDING`, `scheduler/mod.rs:826-827`).
  It runs in the shell with interrupts on and adds no interrupt-off time.

## 5. Heap growth: sound and bounded

- About 1.2 KiB per run is the gate's record ring: one `OP_RUN` record per `ledger run`, kept with its line, capped
  at `RECORD_RING = 1024` (`ledger-core/src/chain.rs:22`), so about 1.2 to 1.5 MiB at most on the 12 MiB heap.
- The bound-subject table (`LedgerState.subjects`) grows by about 60 B per `ledger run ledger-agent` and is never
  pruned. Only the operator can add to it (about 6 KiB over 100 runs).
- Other bounded structures: `EXIT_CODES` (128), the spent ring (1024), the pending table (64). The reaper frees the
  dead process's heap-ledger entry, launch context, SIMD area and IPC state.
- What an agent can grow: records, through its own refused calls, capped by the ring and by the syscall quota. Nothing
  unbounded is reachable.

## 6. Coverage: sound

- Only `ledger run` starts ledger agents (`spawn_elf_with_flags` with the flag), and in a ledger boot no other ring-3
  process exists. The reap sits after all refusal checks and just before the spawn, so every successful run reaps
  first.
- In a self-test boot the latch refuses `ledger run` before the reap, and the self-test's own ring-3 tasks are
  handled by its run-until-dead helper, so nothing there needs this path.

## Minor notes (no change needed for the run)

- **m-1.** Each reap prints a `[process-reaper] reaped pid=N ...` line on COM1. Other harnesses never match it
  (`auditFor` needs the `[AUDIT] ` prefix, fault lines are anchored on `[KERNEL] Userspace process`, and prompts on
  `[SECURITY] Process`). Nothing goes to COM2, so no record is affected.
- **m-2.** The last agent of a boot is never reaped, and its socket and frames stay held until the boot ends. That is
  harmless. Reaping also closes each dead agent's relay socket, which before this change stayed open until the end of
  the boot. P1500 shows later agents still reach HELLO through `KeepOpenRelay`. Whether Engineer C's own relay in
  `verify_ledger_gate.mjs` behaves the same is worth one look before the run; it is not a kernel change.

## Not verified

- No boot of b48d244 by me. P1500 and the author's 120- and 300-run results are the evidence for points 1 and 5 in
  practice.
