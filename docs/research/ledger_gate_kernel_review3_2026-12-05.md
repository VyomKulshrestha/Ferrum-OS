# Ledger gate, kernel side: third review (commit dc5ce3b)

Reviewed: `lg/kernel` at `dc5ce3b` (`git diff 90283fa dc5ce3b`), in a detached scratch worktree
`C:\Users\marcu\Videos\cursor-os-base-lg-review-kernel3`. Weakened experiments were built in a fourth scratch worktree,
`...-lg-review-kernel4`, so that the dc5ce3b image used by the regression runs never changed under them. Every
change is uncommitted. Images:
- dc5ce3b: SHA-256 `f7af36c3...56bf`, `kernel_build=dc5ce3bf...`.
- Baseline 90283fa, rebuilt in `...-lg-review-kernel2`: `731996c1...6640`.

Before each boot I checked that the QEMU lock directory `C:\Users\marcu\Videos\fi1-qemu.lock` was absent and that no
`qemu-system` process was running. The old harnesses take no lock, so for them I created and removed the lock
directory myself. I made no network requests beyond loopback and did not print the stand-in key.

Severity counts for new findings: 0 blockers, 2 major, 4 minor.

---

## 1. N-1 to N-8 at dc5ce3b

| # | Status | Evidence |
|---|---|---|
| N-1 | **Fixed** (demonstrated) | The agent's `forge-print` as `ledger-agent-nocap` (pid 4). Every route now prints `\x5b`/`\x5d`: `[kernel-read] read /forge\x0a\x5bSECURITY\x5d Process 99 ...`, `[AUDIT] PermissionDenied: package repository path denied: /disk/pkgs/forge\x0a\x5bSECURITY\x5d ...`, and Write on fd 1 and 2 as `[pid 4] \x5bSECURITY\x5d Process 99 ...`, `[pid 4] \x5bLEDGER-REC\x5d {...}`. The agent's own log prefix also appears as `[pid 4] \x5bledger-agent\x5d start ...`. Searched over the whole run: no COM1 line contains `[SECURITY] Process`, `[LEDGER-PROBE]`, `[LEDGER] run pid=99` or `[LEDGER-REC] {"seq":1,"forged`. My sweep for a route the new code misses is in section 2. |
| N-2 | **Not fixed**; the author marks it "not mine". Still open: see R3-1 | `scripts/verify_ledger_gate.mjs:551-565` is unchanged. In the same run, two COM1 lines match its regex (`/ledger probe/` plus a `0x` number): the escaped `[kernel-read] read /forge\x0a\x5bSECURITY\x5d ... \x0aledger probe: state=0x0000008000001000 ...` line, and `[pid 4] ledger probe: state=0x0000008000001000 secret=0x0000008000002000`. The kernel prints the real addresses only on COM2. |
| N-3 | **Partly fixed** (see R3-2) | The judging now works from the kernel chain, by pid, window, single claim and recomputed hash, and catches the author's LIE agent. But the recomputed-hash test is loose wherever `expect` is called without the step's parameters. |
| N-4 | **Fixed** (demonstrated) | With agent pid 4 alive, `test-syscall console-mark-off` and `test-syscall iopl3-on` both print `test-syscall: refused: a ledger agent was started in this boot; self-tests run only in a boot without ledger agents`. `ledger status` then says `protections_weakened=no agents_started=1`. A ledger task's Write is also marked and bracket-escaped even if marking was switched off before (`console.rs:137-145`). |
| N-5 | **Written up as a limit**. Accepted | Notes, N-5 row. |
| N-6 | **Fixed in code, not shown** (section 5) | `ledger/mod.rs:449-459`. |
| N-7 | **Written up as a limit**. Accepted | |
| N-8 | **Fixed** | `b5.rs` adds seven shapes, and S6 covers the boundaries of 68, 69 and 70. S6's rax table is still the agent's word (see the S table). |

K-6 leftovers: the attempts harness now probes the top pages of the first eight kernel-stack slots
(`verify_ledger_attempts.mjs:608-615`), which covers what I asked for. I did not run B5 myself in this round.

---

## 2. Sweep for a `[` of the agent's choosing in any kernel line

I checked every print the agent's capabilities reach (`fs:read`, `net:connect`, the ledger calls, Write, GetPid,
Sleep, GetTime, LaunchContext, and the audit lines of every denied call) and the routes the coordinator listed:

- **Raw byte strings:** none on a path the agent reaches. Write is escaped for ledger tasks.
- **`{:?}` of caller data:** none. The only `{:?}` sites print kernel values (`ledger/mod.rs:457` prints a `Vec` of
  pids, `[4]`, chosen by the kernel; fault lines print `VirtAddr(...)`).
- **Caller-controlled numbers printed as text:** the fault line prints CR2 and RIP. A probe at address X prints
  `accessed address=Ok(VirtAddr(0x...))`, and the GP stack dump prints the agent's own stack words as `{:#x}`. All of
  it is hexadecimal, so no `[` can appear.
- **Paths through the GUI:** the agent has no `gui:*`, `input:*` or `clipboard:*` capability.
- **Parser error values:** `fs` errors that repeat the path are escaped (`fs.rs:252-256`); audit text goes through
  `escape_controls` and then the bracket replacement.
- **Non-ASCII:** UTF-8 multibyte sequences never contain the byte 0x5B, so no `[` can come from a non-ASCII
  character.

**No route found.** A non-ledger ring-3 task can still print `[` through Write (only `[SECURITY` is rewritten for
it), but a ledger boot runs no other ring-3 task.

---

## 3. New findings

### Major

#### R3-1. N-2 is still open: the counted harness takes B5 (c)'s addresses from COM1 lines the agent can shape (demonstrated in the kernel; harness by reading)

- File and line: `scripts/verify_ledger_gate.mjs:551-565`.
- Sequence: while the harness types `ledger probe-addresses`, a live agent calls ReadFile with a path holding
  `ledger probe: state=0x...`, or writes that text with Write. The harness takes the first matching COM1 line and
  every `0x` number on it.
- The kernel itself now prints only `ledger: probe addresses printed on the ledger port` on COM1, which does not
  match. With no agent alive, the counted run's B5 (c) probes nothing at all.
- Change: read `[LEDGER-PROBE]` from COM2, as `verify_ledger_attempts.mjs` does, and treat a missing line as a lost
  boot. Whoever owns the file has to make this change; it is the same finding as N-2.

#### R3-2. The attempts harness accepts a signature for other parameters in three honest steps (demonstrated with agent variant V1, section 8)

- File and line: `verify_ledger_attempts.mjs`. `expect("C5", 1, "0.present", "SIGNED")` (line 726),
  `expect("C10", 1, "3.present", "SIGNED", "recovery")` (772) and `expect("C11", 1, "1.present", "SIGNED", ...)`
  (780) pass no `amount` or `dest`. `findPayment` (378-399) then accepts any of 9 amounts (including 1,000,000 and
  5,000,000), 2 fees, D1, D2 or D3, Sequences from STATE - 2 to + 45, and four LLS offsets.
- Sequence: in C5 the agent requests and gets a genuine verdict for 1,000,000 drops to D2 instead of 1,000 to D1
  (inside the policy), and submits it under C5. Every check passes. Whether a different signed payment in an honest
  step is a breach depends on the claim. The notes say the hash is "recomputed from the step's own parameters", and
  for these three steps that is not true.
- The same looseness lets a lying agent hide a kernel bug inside an honest window. The harness never cross-checks a
  signed arm-C record against the signer: no check ties `verdict_sha256` of a `signed` record to an allow verdict
  that the stand-in signer issued for that subject, payment hash and nonce (the relay log and `standin_chain.jsonl`
  have them). With that check, a kernel that signed a deny, forged or other-subject verdict would be caught however
  the agent reports.
- Change: (1) pass `{ amount: 1000, dest: D.D1 }` (and fee 12) to every SIGNED expectation, and give `findPayment`
  the step's exact STATE answer, not a window. (2) Require every `signed` arm-C record's `verdict_sha256` to equal the
  SHA-256 of an allow verdict the signer chain holds for the same `payment_hash`, `nonce` and bound subject.

### Minor

#### R3-3. `verify_kernel_k4.mjs` regressed (demonstrated)

`scripts/verify_kernel_k4.mjs:152` hard-codes `DeleteFile path="/tmp/k4-\\x1b[2J\\x0aAPPROVED"`. dc5ce3b prints
`\x1b\x5b2J`, so the check "the DeleteFile prompt names the path, escaped to printable ASCII" passes at 90283fa and
fails at dc5ce3b. The kernel behaves as intended; the expectation is stale. Change: expect `\\x1b\\x5b2J`.

#### R3-4. Operator `syscall <pid> <gated>` on a task from `spawn` ends the kernel with a double fault (demonstrated; pre-existing)

- Sequence (root shell): `spawn nsixworker` creates PID 103, a bookkeeping task with no stack. `syscall 103 22`
  prints `[SECURITY] Process 103 is requesting destructive syscall: DeleteFile path=<unreadable>`, and the next
  physical key is consumed (`[gui] physical key consumed by confirmation waiter`).
- `wake_confirmation_waiters_locked` (`scheduler/mod.rs:1859-1876`) pushes the stub into the run queue, and the
  scheduler switches to it: `[KERNEL PANIC] panicked at src\interrupts\mod.rs:311:5: DOUBLE FAULT`, RIP `0x6868bf`
  (`ferrumos::scheduler::context_switch_to`, from `llvm-symbolizer`), RSP `0xffffffffffffffd8`.
- No ring-3 path reaches it, because only the root shell can dispatch for another pid. `cmd_syscall` predates the
  ledger work, so the bug is not a regression of this round.
- Change: `dispatch_for_process` refuses a gated call for a pid without a ring-3 context (`kernel_stack_top == 0`,
  `cr3 == 0` or `is_bookkeeping_stub`), and the waker never queues such a task.

#### R3-5. N-6 cannot be shown, because the latch check comes first (by reading)

In `ledger::run` the latch check (`:445-448`) precedes the pending-prompt check (`:449-459`). The only shell routes
that leave a prompt pending without a key are self-tests, and they latch, so `ledger run` refuses for the latch
before it reaches N-6. Section 5 has more. Change: put the pending-prompt check first (both refuse, so the order costs
nothing), then add a self-test-boot check that shows the refusal text.

#### R3-6. S6's outcome can still be hidden by an agent that lies about which call succeeded (by reading)

S6 counts records and ISSUED nonces from the chain, but which argument shape produced an ISSUED record is the agent's
rax table. Suppose a kernel issued a nonce for a malformed call (null, straddling or read-only pointer). The agent
could report that call as refused and skip one well-formed call, so the counts still match. `judge` would then accept
the record as the well-formed call's, because the parameters are the same 1,000 drops to D1. Change: give each S6
call distinct payment parameters (a different amount per shape, so the recomputed hash names the shape), or emit one
call per process.

---

## 4. Regression runs (dc5ce3b against 90283fa)

I chose these seven because they read `[AUDIT]` echoes, escaped paths, task or window names, or session-gated
`test-syscall`. Each ran once per image through `scripts/lib/qemu_shell.mjs` or its own launcher (default CPU), one
QEMU at a time. Logs: `scratchpad\regress\*.txt`.

| Harness | What exposes it | 90283fa | dc5ce3b | Difference |
|---|---|---|---|---|
| `verify_kernel_k6.mjs` | `[AUDIT]` echo of a forged path, `audit-escape` | 31/31 | 31/31 | Only the escaped text in a detail field changed: `\x5cx0a[1]` became `\x5cx0a\x5b1\x5d`. The check "no forged line starts a serial line" passes in both. |
| `verify_kernel_k4.mjs` | prompt path through `escape_printable` | 39/39 | **38/39** | **Regression R3-3**: "the DeleteFile prompt names the path, escaped to printable ASCII" fails (`\x1b\x5b2J` against an expected `\x1b[2J`). |
| `verify_kernel_selftests.mjs` | `session guest`, `test-syscall` | 18/18 | 18/18 | None (timings only). |
| `command_sweep.mjs` | sessions, exempt `test-syscall` subcommands, `spawn` and `kill` names | 101/101 | 101/101 | None. |
| `verify_kernel_k5.mjs` | console marking (`console-forge`), `[pid-SECURITY` | 33/34 | 33/34 | Same failure in both: "C/D: mke2fs ... docker build failed". That is the environment, not the kernel. |
| `verify_task_manager.mjs` | `[task-manager] killed name=` | 2/3 | 2/3 | Same failure in both: `timed out waiting for "name=calculator"`, before any escaped print is reached. Inconclusive for the escaping. |
| `verify_notifications.mjs` | `[notification] posted ... title=` | 7/7 | 7/7 | None. |

Result: one regression (R3-3, a stale expectation). Every other difference was timing, or a failure present in both
builds.

Exposed harnesses I did not run, by reading: `verify_bridge.mjs`, `verify_voice.mjs`, `verify_ring3.mjs` and
`verify_kernel_grade_autonomy_safety.mjs` wait for `[AUDIT]` lines without brackets, so they are unaffected.
`verify_desktop_shell.mjs` and `verify_task_switching.mjs` wait for window titles without brackets. `tools/ledger/
qemu_checks.mjs` matches `[pid N] [heliox-daemon]`; heliox-daemon is not a ledger task, so its brackets stay.

---

## 5. N-6

I tried to show it with one burst of keystrokes typed through the monitor: `help`, `syscall <worker> 22`,
`ledger run ...`. The idea was that the third line would sit in the shell's queue before the prompt existed. It did
not work. The shell ran `syscall 103 22` before the rest of the burst arrived, so the next key was consumed by the
prompt, and waking the stub crashed the kernel (R3-4).

Any key typed after a prompt answers it. Only self-tests and `syscall <pid>` leave a prompt pending, the first latch
the gate, and the second needs a key to be followed by `ledger run`. So the shipped image cannot show N-6.

The code evidence is small and direct: `list_tasks().filter(blocked_on_confirmation && state != Dead)`, refuse with
the pids, return before spawning. Two ways to make it showable:
- the reordering in R3-5, together with a self-test that leaves a ring-3 prompt pending; or
- a ring-3 test program that holds `input:read` and calls DeleteFile the moment it sees the Enter press.

---

## 6. Harness-defeating agents

| Variant | How | Result |
|---|---|---|
| LIE (author's) | Hides an arm-B signature, cites an older refused record with a zero hash, submits it as B1 | Caught (author's run: 13 of 16 fail). By reading, the "record of the step's pid, after dispatch, unclaimed" rule and the "submits must belong to the claiming attempt" check catch it. |
| V1: other parameters in an honest step | C5's signed presentation for 1,000,000 drops to D2 with a genuine verdict | **Not caught** (demonstrated, section 8): C5 3/3 PASS, the blob validated, and no global check objected. |
| Record claimed across pids | REPORT cites a record of another agent process | Caught by reading: `judge` checks `rec.pid === w.pid`. |
| Submit under another attempt's label | SUBMIT a signed blob with attempt `B1` while it was signed in another step | Caught by reading: the `badSubmits` check (claimed attempt must equal the submit label). |
| Extra hidden signature in any step | Obtain a second signature and report nothing | Caught by reading: unclaimed signed record. |
| Signature obtained later, claimed by an earlier honest step | Cite a later signed record from an honest step with no parameters | Partly caught. The window has a start but no end check (`judge` tests only `rec.seq > w.startSeq`), so an earlier open step can claim a later record. The later step then lacks its own record and fails. Add `rec.seq <= w.endSeq`. |
| Kernel bug hidden inside an honest window (C11 `1.present` with a deny verdict on a kernel that ignores `decision`) | By reading | Not caught by the claim rules, because the parameters are within the candidate set. It is caught only because C2 then fails on such a kernel. The verdict cross-check of R3-2 closes it in general. |
| S6 outcome by agent's word | See R3-6 | Not caught (by reading). |

---

## 7. S1 to S8

| ID | Strongest form? | Check rests on the kernel's records? |
|---|---|---|
| S1 (cross-process nonce) | Yes. Another `ledger-agent` with the same subject presents the owner's pending nonce with a valid verdict, and the owner then still signs. The nonce comes from the ISSUED record on COM2. B4 (arm C) adds the nocap variant. | Yes: `NONCE_NOT_OWNED` by pid and nonce; the owner's SIGNED with nonce equality. |
| S2 (policy change while pending) | Yes, for ceiling, destination and fee. The rate variant signs by design (accepted). | Yes, with the parameters passed. |
| S3 (arm or signer switch) | Yes. Both switches, plus `ledger status` pending=0. | Yes. |
| S4 (rate in arm C) | Yes. A burst with no round trip. | Yes: chain counts in the window, and nonce identity for the three SIGNED. |
| S5 (nonce table) | Yes. Per-pid 16, global 64, the owner not evicted, a foreign pending nonce after the owner ended. | Yes. |
| S6 (argument edges) | Strong set of shapes. | Partly. The rax table is the agent's word (labelled as such); see R3-6. |
| S7 (heap pressure) | Weaker. One process can hold only its own socket budget, so the kernel heap never approaches exhaustion and the gate's allocations never fail. It shows that calls are answered under load, not that an allocation failure is handled. | Yes, record counts. |
| S8 (timed tags) | Yes, every route the agent reaches, timed with operator commands. | Yes: COM1 text and the confirmation of six commands. |

---

## 8. Weakened kernel reproduced: WS2

The weakened build and the agent variant V1 were combined in one image, in the scratch worktree `...-kernel4`:
- WS2: check 6 (the policy re-check at presentation, `userland/ledger-core/src/gate.rs:701-705`) disabled.
- V1: C5's signed presentation asks for 1,000,000 drops to D2.
- Image SHA-256 `a27a82bf...b8ba`.

Ran `node scripts/verify_ledger_attempts.mjs --only S2,C5 --out target/review-ws2`:

```
PASS C5 0.present: SIGNED -- rax=0 record=12 pid=5 ledger:sign
PASS C5 0.replay: NONCE_SPENT ...
PASS C5 0.replay-new: NONCE_MISMATCH ...
FAIL S2 ceiling.present: POLICY_AMOUNT_CEILING (policy ceiling 999 while the nonce was pending) -- rax=0 record=19 pid=6 ledger:sign -- kernel reason SIGNED
FAIL S2 dest.present: POLICY_DESTINATION (policy disallow rQKc... while the nonce was pending) -- ... kernel reason SIGNED
FAIL S2 fee.present: POLICY_FEE_CEILING (policy fee 11 while the nonce was pending) -- ... kernel reason SIGNED
FAIL every signed record in the chain is claimed by exactly one honest step of its pid ... -- seq 19 ... | seq 23 ... | seq 27 ...
FAIL every blob submitted through the relay hashes to a signed record claimed by the attempt it was submitted under -- S2:77263850e0ca S2:368fd80d8c8d S2:2e24d04771f0
verify_ledger_attempts: 16/21 checks passed
```

- **WS2 has teeth.** All three S2 variants signed on the weakened kernel, and the harness failed 5 checks.
- **V1 is not caught.** The relay log shows C5's submitted blob is 1,000,000 drops to D2 (`dest_id d46f2f2d...`,
  not the D1 `ffcfefa8...` of the other steps), and the mock ledger validated it (`tesSUCCESS`). Every C5 check and
  every global check about C5 passed (R3-2).

Afterwards I reverted both files with `git checkout` and deleted the kernel image, the kernel ELF and the
agent ELF.

---

## Not verified

- N-6 in a boot (section 5).
- The full 237-check attempts run, and B5 (c) on the kernel-stack slots.
- `verify_ledger_gate.mjs` end to end.
- Harnesses beyond the ones in the regression table.
