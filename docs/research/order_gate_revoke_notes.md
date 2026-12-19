# Process-tree revocation: notes before the build

Written 18 December 2026 for order gate plan section 6.5 (build step 5), on branch `og/revoke` from `order-gate` (aba528a). These answer the questions asked before any code was changed; the last section says what was built on top.

## 1. How tasks are spawned today

Every ring-3 process ends in `scheduler::register_user_task` (`src/scheduler/mod.rs`), reached by:

- `sys_exec` / ExecIfVersion (`src/syscall/process.rs`): `process::create`, ELF load, then `granted = security::filter_delegatable(requested, capabilities_of(caller))`, then `scheduler::register_user`. `requested` is the package manifest, the compiled-in program manifest, or a fixed list for a few test names.
- `process::spawn_elf*` (AppLaunch, PackageLaunch, the desktop launcher, `ledger run`): the target gets its own manifest tokens; the caller's tokens are not consulted. These are brokers.
- `process::enter_registered` (`ring3`, `pkg run` from the shell): `filter_delegatable` against the shell's tokens.
- Kernel self-tests (`shell/selftest_k3::start_ring3`): an explicit list.

`register_user_task` records `parent_id` = the running task (`CURRENT_PID`, which is the caller during a system call; `None` for pid 0) and copies the granted list into `Task::capabilities`. `process::create` records `Process::parent` the same way, used only for the per-parent child limit.

The simulated userspace model (`userspace::launch` -> `scheduler::spawn_with_capabilities`) makes bookkeeping tasks with no parent and keeps a second token list in `USERSPACE.processes`, which the dispatcher reads before the scheduler's.

Correction (review 1, H3): the first version of these notes said pids are never reused. That was wrong for the code as it stood: user pids (`process::NEXT_PID`, from 1) and bookkeeping ids (`Task::new`'s counter, from 100) each skipped only ids in use at that moment, so a reaped user pid could be handed to a later bookkeeping task and the other way round. Since commit 0c97c99 ids are unique per boot: `scheduler::alloc_user_pid` gives user processes 1 to 99 in order and then takes from the one upper counter that `scheduler::alloc_task_id` (kernel and bookkeeping tasks, from 100) also uses; neither counter ever goes back. `process::create` and `Task::new` are the only callers. A pid in an ancestor list, an audit record or a gate's table therefore names one process for the whole boot. Boot-time numbering is unchanged (kernel stub 100, init 101).

## 2. How capabilities are inherited

A child gets a token only if it asks for it, the token is registered as delegatable, and the caller holds it (`filter_delegatable`; `cap:system:all` in the caller satisfies the "holds" test for any token). Nothing removes a token from a running task: before this branch there was no `revoke` and no `capabilities.retain` anywhere. Parent links break when a process is reaped (`cleanup_dead_tasks` drops its `Task`), so a walk by `parent_id` cannot reach a grandchild whose parent exited.

## 3. CPUs

User tasks run on one CPU; the design document's reading of `src/smp` is correct. The code: `src/smp/mod.rs` line 33 `pub const ONLINE_CPUS: usize = 1;`, lines 59-67 print `application_processors_started=0` and "the kernel runs on one CPU" at boot, lines 72-77 `assert_single_cpu` panics if `APS_STARTED != 0`, lines 83-89 `ap_entry` counts and halts any AP with interrupts off. `ONLINE_CPUS = 1`; no application processor is ever started (no LAPIC set-up, no INIT/SIPI); `ap_entry` counts and parks any AP that arrives, and `assert_single_cpu` panics if one did. System calls enter through `int 0x80`, an interrupt gate, so each handler runs with interrupts off from entry to return. Kernel tasks (the shell, where the operator's command runs) are preempted only at their own safepoints.

Consequence: a revoke and a system call cannot interleave. The revoke runs inside `without_interrupts` and edits both token stores in that one window. A call that has entered its handler completes with the tokens it read at entry; the task's next call reads the reduced list. A call that blocks (`Blocked`) is re-executed from the start when woken and is checked again.

If a second CPU is ever started, three things keep this correct: the scheduler half of the revoke holds `SCHEDULER` for the whole walk, and `register_user_task` reads the parent's lineage and revoked marks under the same lock, so a child registered next to a revoke is either in the walk or inherits the mark; `revoke::epoch()` is bumped inside that lock, so a gate can read it at entry and again at its commit point under its own lock (order SCHEDULER, then the gate's) and refuse when it moved; and a gate that needs a hard guarantee re-reads the token at its commit point (`scheduler::capabilities_of`). The dispatcher's single snapshot at entry would then no longer be enough on its own; that is stated here so the SMP bring-up checklist (`docs/research/fi1_reports/kernel_round4.md`) picks it up.

## 4. Every place a capability is checked

| Where | What is read | When |
|---|---|---|
| `syscall::dispatch_gated` | `userspace::capabilities_for(pid)`, else `scheduler::capabilities_of(pid)`: one copy, passed down as `held_capabilities` | once at call entry |
| `syscall::dispatch_with_context` | `has_capability` / `holds_capability_token` on that copy for every gated number (fs, net, process spawn, screen, audio, input, observe, camera, hud, mmap, GetRandom, gui, pkg, app launch, clipboard, notifications, process kill, desktop) | in the handler, from the entry copy |
| `ipc::send` / `ipc` receive, `services::*_authorized`, `agent`, `heliox` method checks, `syscall::fs` | the same copy, passed in | in the handler |
| `syscall::ledger` (68, 69) | exact token `cap:ledger:sign` in the same copy | in the handler |
| `dispatch_gated`, confirmation bypass | `task.capabilities` under `SCHEDULER` | same call, second read |
| `syscall::kexec` | `scheduler::capabilities_of(caller)` again | inside its handler |
| `sys_exec` delegation, `process_limit_allows`, `quota_exempt_for` | `capabilities_of(caller)` | at spawn |
| `sys_process_kill` | the *target's* tokens (protection of system tasks) | in the handler |
| shell commands | the shell session's own profile, not a task's | per command |

All task reads go through the two stores the revoke edits, under their own locks, and on one CPU none of them can run while the revoke runs. Messages already queued by a process before its revoke stay deliverable; the receiver's tokens decide.

## 5. What was built

- `Task::ancestors` (full list at spawn, oldest first) and `Task::revoked` (tokens revoked from the task or its tree; inherited; never cleared).
- `register_user_task` computes both from the parent and strips revoked tokens from whatever the spawn path grants, so neither Exec nor a manifest-granting launcher can hand the token back.
- `security::revoke::revoke_tree(pid, token)`: walks live tasks with `id == pid` or `pid` in `ancestors`, removes the token from both token stores, marks it revoked, calls the purge hooks, bumps the epoch, writes one `CapabilityRevoked` audit record listing every pid touched (`pids`), those that held the token (`held`), any that still hold `cap:system:all` (`system_all`), and the purge count. Refuses pid 0 and unregistered tokens. Works when the root itself has exited.
- `register_purge_hook(name, fn(token, pids) -> usize)`: the gate's nonce table registers here later; the self-test registers a test double.
- Shell: `cap revoke-tree <pid> <token>` and `cap show <pid>`, root session only. Names are constants in `shell/commands.rs`.
- Pure rules in `security/revoke_tree.rs` with host unit tests (`rustc --edition 2021 --test src/security/revoke_tree.rs`).
- `test-syscall revoke-tree | revoke-setup | revoke-check` and `scripts/verify_revoke_tree.mjs`.

Against the order gate design (`order_gate_design.md`, section 0 and the revocation section): `revoke_tree` returns the touched pids (`RevokeReport::pids`) and writes one plain `CapabilityRevoked` audit line; it does not write the study's REVOKE record, which the gate writes afterwards with the beacon round. It removes tokens only and never stops or kills a process: the revoked processes keep running and their later calls are refused (the self-test programs exit on their first refusal only so the test can read the result from their exit status). No system call was added; numbers 71 to 74 are untouched.

## 6. Changes after review 1 (`research_notes/next_direction_2026-12-18/order_gate_revoke_review_1.md`)

- H1, wildcards: a revoke adds a deny entry `!token` to each touched task (both token stores); a child inherits one for each token on its `revoked` list. Rule as fixed by design revision 4, section 6.1 (review 2, N1): a deny entry refuses the revoked token by name in both checks. `holds_capability_token` refuses the token; `has_capability` ignores a denied token and never lets `cap:system:all` grant a resource the revoked token's pattern covers. A token the task holds on its own and that was not revoked keeps working in both, even inside the revoked token's pattern (`cap:system:observe` after a revoke of `cap:system:all`). The first fix matched deny entries by pattern in `has_capability` only, so the two checks disagreed there; self-test case `narrow` now checks that they agree. `kexec` and the quota exemption at spawn now use `holds_capability_token` instead of comparing strings. The revoke is never refused. Exact-token checks (`cap:ledger:sign`) were already safe.
- H2: purge hooks get the live members plus every exited member the kernel knows: the root if it is gone, dead tasks not yet reaped, ancestors of live members below the root, and reaped tasks in a lineage list of the last 256 reaped user tasks (`EXITED_LINEAGE_KEPT`). The audit line lists them as `exited=`.
- H3: see section 1.
- H4: a pid never issued in this boot is refused ("nothing touched"). A tree whose members have all exited is still revoked for the hooks, and `cap revoke-tree` prints it as an error line.
- H5: revoking `cap:quota:exempt` also resets the task's quota limits and the process's page limit to the defaults.
- H7: ancestor lists stop at 32 (`MAX_ANCESTRY_DEPTH`); `process::create` refuses a child of a task that already has 32 ancestors. Walk cost is at most 64 processes times 32.
- H8: `register_purge_hook` returns a `#[must_use]` `Result` (table full; the same function under a second name). The revoke's audit line goes through `log_event_kept`: when the ring is busy it is printed to serial at once with `deferred=ring_busy` and moved into the ring by the next record, never dropped.

Known limits, left on purpose:

- H6: `Send`, `Recv` and `Socket` accept `net:connect` or `net:listen`; revoking only `cap:net:connect` from a task that also holds `cap:net:listen` leaves its sockets usable. Revoke both. Changing which token those calls need is a network-policy change outside this branch.
- `cap:system:all` keeps the CPU-time exemption decided at spawn (it is about `cap:system:all` itself, not the revoked token).
- A purge hook that panics halts the kernel after the tokens are gone and before the audit line (no unwinding in this kernel). That fails closed. Hooks must not wait.
- Reaped members older than the last 256 reaped user tasks are not passed to hooks. The order gate should drop pending entries of a process when it exits, or key them with the requester's ancestor list (`scheduler::lineage_of`).
- The CapabilityRevoked event is also used when the debug shell switches to the guest profile; count revoke records by the text `revoke-tree`.
- `session root` needs no credential, so anyone at the console can revoke. That is the debug shell's existing model.

Not built here: numeric narrowing of a token (each limit lower or equal); that belongs to the order token (`cap:order:sign`) and its exposure book (plan step 4). The generic rule "a child gets nothing its parent does not hold" is the existing `filter_delegatable`. `cap:ledger:sign` stays non-delegatable.
