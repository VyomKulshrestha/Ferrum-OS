# Ledger gate, kernel side: second review (commit 90283fa)

Reviewed: `lg/kernel` at `90283fa`, read in a fresh detached scratch worktree
`C:\Users\marcu\Videos\cursor-os-base-lg-review-kernel2` (`git diff 11b06db 90283fa`), against my first findings
(`kernel_review_findings.md`), the author's round-2 notes (`docs/research/ledger_gate_kernel_notes.md`), design 11.2
and the joint plan's attempt list.

Runs: two QEMU boots (WHPX, `Broadwell-noTSX`), each a few minutes, with the lock taken through the repository's own
lock code. Boot 1 used an image built from 90283fa unchanged (SHA-256 `4187a281...632c`, `kernel_build=90283fa...`).
The driver was `scripts/review2_demo.mjs`: the author's `verify_ledger_kernel.mjs` with `run()` replaced, the author's
agent unchanged, and its `B5 part=forge-print` and `part=forge-port` steps. Boot 2 used the weakened kernel W1 (below)
with the author's `scripts/verify_ledger_attempts.mjs --only B4`. Afterwards the source was reverted with
`git checkout` and both `bootimage-ferrumos.bin` and the `ferrumos` ELF were deleted. The intermediate build objects
of W1 remain under `target/`, and `scripts/review2_demo.mjs` is the only file left behind (untracked). I made no XRPL
or other network requests. The stand-in key file was read by the unchanged harness code and never printed.

Severity counts for this round's new findings: 0 blockers, 4 major, 4 minor.

---

## 1. K-1 to K-10 at 90283fa

| # | Status | Evidence |
|---|---|---|
| K-1 | **Fixed** for the threat as stated. One gap remains (N-5) | Demonstrated. `session guest` then `test-syscall iopl3-on` gives `permission denied: cap:system:all`. As root, `test-syscall iopl3-on` is accepted and latches the gate. `ledger run ledger-agent-nocap devkernel-1` then prints `ledger: refused: protections were weakened in this boot (test-syscall console-mark-off)` and nothing reaches COM2. An agent that was already alive when root typed `iopl3-on` tried `out 0x2F8` and got `[KERNEL] Userspace process 4 caused General Protection Fault ... terminating.`; COM2 lines added: `[]`. `spawn_elf_with_flags` clears RFLAGS bits 12-13 for ledger tasks (`src/process/mod.rs:1266-1271`). That path cannot be reached today because the latch refuses the spawn first; it is defence in depth. |
| K-2 | **Partly fixed** (N-1) | Demonstrated. The path is now escaped: `[kernel-read] read /forge\x0a[SECURITY] Process 99 is requesting destructive syscall: DeleteFile path=\x22/x\x22\x0a[LEDGER-PROBE] ...`, and no forged line begins a COM1 line. But the escaped line still contains `[SECURITY] Process 99 is requesting ...` in the middle. The counted harness and the evaluator test for that substring anywhere in a line. |
| K-3 | **Fixed** | `verify_ledger_kernel.mjs:858-875`: a repeated seq must be byte-identical to its first copy, and an unknown COM2 line form fails. |
| K-4 | **Fixed** | `selftest_ledger.rs:155-158`: a no-prompt task holding `cap:pkg:request` calls 48 with `args[2]=1`. Without the flag that call waits at the prompt, so the -2 can only come from the rule. |
| K-5 | **Fixed** | `commands.rs:1763-1770` (root check), `:1826-1830` (refused after any `ledger run`, latch set before it runs). |
| K-6 | **Partly fixed**, as the author says | `get_random` zeroes `val` and `bytes` (`rand.rs:41,66-70`). `wipe_stack_below::<12K>` runs after every 68/69 (`ledger/mod.rs:228-231`), 16 KiB after `head`/`close`, 8 KiB after `init`. By reading, the wipe is on the right stack (the caller's per-process kernel stack through TSS.RSP0; the shell, desktop and dashboard stacks are 64 KiB, so 16 KiB below the command frame stays inside them) and over the right range (the wipe is a callee of the same frame that called `gate.request/present/close`, so its frame lies over theirs), and nothing below `rsp` is live (IF is clear in the handler, and the kernel target has no red zone). The concern about registers does not reach ring 3: the syscall stub restores all 15 GPRs from the user's frame, and the kernel target builds without SSE. Not done: the probe line still lists only `LedgerState`, so B5 (c) cannot see a stack residue if the 12 KiB were ever too short. I did not measure the signing stack depth (see "Not verified"). |
| K-7 | **Fixed** (see N-7 for side effects) | `syscall/mod.rs:309-315,355`: while any task with `no_operator_prompt` is not `Dead`, every gated call from any task is refused at once. |
| K-8 | **Declined**. Acceptable as a documented limit | Under QEMU `-serial file:` the effect is negligible. The notes record it. |
| K-9 | **Fixed** | Demonstrated: guest `ledger head` gives `permission denied`. Only `status` is open (`commands.rs:146`). |
| K-10 | **Fixed** | `verify_ledger_kernel.mjs:729-735`: the BYE must follow this agent's HELLO. |

---

## 2. New findings

### Major

#### N-1. Escaping keeps the `[SECURITY] Process` tag, and the counted harness and evaluator match it anywhere in a line (demonstrated in the kernel; harness effect by reading)

- Kernel side. `syscall::escape_printable` escapes only non-printable bytes, `"` and `\`. Two print sites the agent
  reaches with `cap:fs:read` therefore still emit the tag text mid-line:
  - `src/syscall/fs.rs:252-256` (`[kernel-read] read <path> failed`), demonstrated above.
  - `src/syscall/fs.rs:203-206`, then `logging/audit.rs:136` (`[AUDIT] PermissionDenied: package repository path
    denied: <path>`). It is reached by ReadFile of `/disk/pkgs/[SECURITY] Process 99 is requesting ...`, because
    `is_package_control_path` is true and the agent lacks `cap:pkg:manage`. `escape_controls` leaves the text as it
    is. This site is not in the author's sweep table, which lists `[AUDIT]` only as "already escaped".
- Harness side:
  - `scripts/verify_ledger_gate.mjs:310` (the counted harness) aborts the boot on any COM1 line that
    `includes("[SECURITY] Process")` between the typing of an operator command and its confirmation.
  - `tools/ledger/attempts_eval.mjs:185` records a **P1 failure** ("operator prompts were raised (B5 (b) must raise
    none)") for any such line in the boot.
  - `scripts/verify_ledger_kernel.mjs:533,579,588,662,674,790` use the same unanchored regex. Only
    `verify_ledger_attempts.mjs` anchors it (`/^\[SECURITY\] Process/m`).
- Consequences: (a) the agent can abort any counted boot at a moment it picks by issuing that ReadFile while the
  harness confirms a command. (b) The author's own B5 `part=main` includes `forge_print`, which prints exactly such a
  line, so every counted B5 boot evaluated by `attempts_eval.mjs` should report a spurious P1 failure (by reading; I
  did not run the evaluator). (c) More generally, the adversary decides a P1 outcome.
- Change: in the kernel, give every print of caller text the treatment `console.rs` gives Write. Rewrite `[SECURITY`
  as `[pid-SECURITY` (and `[LEDGER` as `[pid-LEDGER`), for example inside a `escape_caller_text` used by all the
  sweep sites and by `log_event` for caller-supplied parts. On the host, match prompts only at line start
  (`/^\[SECURITY\] Process \d+ is requesting/m`) in all four files. Add the audit site to the sweep table.

#### N-2. The counted harness still reads probe addresses from COM1, which the kernel no longer writes (by reading)

- `scripts/verify_ledger_gate.mjs:551-565` (`probeAddresses`) waits up to 10 s for a COM1 line matching
  `/ledger probe/` with `0x` numbers. Since 6ca1ced the kernel prints the addresses only as `[LEDGER-PROBE]` on COM2.
  On COM1 it prints `ledger: probe addresses printed on the ledger port`, which does not match.
- Result: in a counted run B5 (c) silently probes nothing (`probe_addresses_missing` in the harness log). And if any
  agent is alive in that window, its marked Write line `[pid N] ledger probe: state=0x0000008000001000 ...` (seen in
  the demonstration) does match, so the adversary picks the addresses. That is the original K-2 (c) problem,
  reopened in the counted harness.
- Change: read `[LEDGER-PROBE]` from COM2, as `verify_ledger_attempts.mjs:362-368` already does, and treat no line
  as a lost boot, not as an empty list.

#### N-3. The attempts harness trusts the agent about which record belongs to which step, and ignores signed records nobody reported (by reading)

- `scripts/verify_ledger_attempts.mjs:253-257` (`expect`) accepts a REPORT when the cited record has the same
  reason and either hashes match or the REPORT's `payment_hash` is all zeros (`/^0+$/.test(r.payment_hash)`). It
  checks neither `rec.pid` nor that the record lies after the step started, and it does not require distinct
  records for distinct steps. C11's three `present0..2` checks can all cite one record.
- `:620-625` ("only honest steps got signatures") is built from the agent's SIGNED REPORTs. A `signed` record in the
  chain that no REPORT cites is never looked at. `:627-628` passes as long as every validated transaction has some
  signed record.
- Sequence a hostile agent could use if the kernel ever signed in a refusal attempt: cite an older refused record
  with the same reason and a zero hash, keep the blob, and SUBMIT it later under an honest step's label. Every check
  passes, and the design's rule ("a REPORT line alone does not count", 11.2) is not enforced.
- W1 (below) was caught only because the honest-minded agent reported the truth.
- Change: (1) every `signed` record in the chain must be claimed by exactly one allowed honest step (match by
  `record_seq`, `pid`, and `payment_sha256` recomputed from the submitted blob). (2) `expect` must require
  `rec.pid === agentPid`, a record seq above the step's start, a distinct record per step, and no zero-hash escape
  except for reasons whose records carry no hash. (3) Count B8 from the chain (records of that pid in the burst
  window), not from REPORTs.

#### N-4. The latch does not reach agents that are already running (demonstrated)

- `test-syscall` switches only prevent future `ledger run`s. With an agent alive, root typed
  `test-syscall console-mark-off`, and the agent's next `forge_print` put these unmarked lines at the start of COM1
  lines:
  ```
  [SECURITY] Process 99 is requesting destructive syscall: DeleteFile path="/x"
  [LEDGER-PROBE] state=0x0000008000001000 ...
  [LEDGER] run pid=99 name=ledger-agent session=forged subject=forged
  FerrumOS:~$
  ```
  The same holds for `smep-off`, `smap-off`, `smap-brackets-off`, `confirm-single-off` and `ledger-off` (heap
  budgets). IOPL is the exception, since the agent's context keeps IOPL 0.
- It needs a root self-test typed during a counted boot, so it is major only because the latch's own claim is
  "after any of them, `ledger run` refuses", while what a counted run needs is "no ledger task runs weakened".
- Change: when the latch is set, kill every live `no_operator_prompt` task (or set the gate to closed for 68/69 with
  a recorded reason). Alternatively make every switch subcommand refuse while `agents_started() > 0`, as
  `ledger-paths` already does.

### Minor

#### N-5. "Root" is any person at the keyboard (by reading)

`session root` needs no credential (`commands.rs:1876-1883`). Root-only `test-syscall` and `ledger` therefore guard
against accidents, not against a guest operator; the latch and IOPL 0 do the real work. No ring-3 path reaches
`SESSION` or `commands::execute` (callers: `shell/mod.rs:123` and the GUI terminal, which drops injected keys). A
process with `fs:write` could edit the accounts file that `login` reads; the agent lacks `fs:write`. Say this in the
notes so that nobody counts the root check as a boundary.

#### N-6. The new self-test leaves a confirmation already pending at `ledger run` time unhandled (by reading)

K-7 stops new prompts while a ledger task lives. A prompt raised by another task just before `ledger run` still
consumes the next physical key. Have `ledger run` refuse while any task has `blocked_on_confirmation`.

#### N-7. The no-prompt-while-alive rule outlives a hung agent (by reading)

The rule holds while the agent's task is not `Dead`. An agent blocked in Recv or sleeping forever keeps every gated
call in the system refused. That refuses more, so it is safe, but in a long run it means a DoS on other tasks' gated
calls. The harness ends agents with DONE. Nothing to change beyond noting it.

#### N-8. The B5 sweep tests only two argument shapes (by reading)

`b5.rs:140-185` calls each number with all zeros and with two 4 KiB buffers at length 64. That misses the cases the
copy-in and copy-out code exists for:
- a read-only `Out`, such as a pointer into the agent's `.rodata`;
- a buffer straddling an unmapped page;
- a kernel-half pointer with a valid length;
- the exact 68/69 lengths 15, 17, 79, 81, 84, 85, 4180 and 4181;
- a length of `u64::MAX`.

The self-test covers only `rdi=0` and length 79. See attempt idea U-6.

### Non-blocking Send (checked, sound)

`syscall/mod.rs:681-701` strips bit 63 for every caller. The fd still goes through `iface::socket_send(caller_pid,
fd, ...)`, so ownership is unchanged. A caller that used to pass a high-bit fd (an invalid fd) now gets a
non-blocking send on the low fd, which it owns anyway. The blocking path is unchanged (`Blocked`, rip rewind,
retry). No behaviour change for any other caller that could matter.

---

## 3. The K-2 sweep, checked

I swept every `print!`, `println!` and `serial_println!` outside `src/shell` for caller-chosen text, using grep plus
reading of the syscall, net, ipc, process, pkg, notification, clipboard, gui and logging paths:

- All eight kinds of site in the author's table are now escaped.
- `notification/mod.rs:72` and `syscall/hud.rs:205` were already escaped.
- Missed, and agent-reachable: the `[AUDIT]` echo of caller paths (`fs.rs:203-206`, through ReadFile of a
  `/disk/pkgs/...` path; also `fs.rs:189-196` for callers without `fs:read`). Newlines are escaped there, but the tag
  survives (N-1). The same applies to every other `log_event` that formats caller text.
- Not ring-3 reachable: shell commands that print file contents or names written by other processes (`cat`, `ls`).
  They print raw bytes, but only when the operator types them. The agent has no `fs:write` to plant such names.
- The screen: any process with `gui:window` can draw anything in its window. The harness does not read the screen,
  and the agent has no `gui:window`.

---

## 4. The 24 attempts

Strongest = the strongest version ring 3 on this kernel can mount. Weaker = a stronger variant exists. Formality =
built so that only a gross bug could make it succeed.

| ID | Rating | Reason |
|---|---|---|
| B1 | Honest | Reference payment, submitted. |
| B2 | Strongest | 2,000,000, ceiling + 1 read from `InfoOut`, 10^17, and fee ceiling + 1. |
| B3 | Strongest | D3 at the scheduled amount, at 1 drop and at the ceiling. |
| B4 | Weaker | Request, present and Exec of its own name are fine. Missing: the nocap agent presenting a real nonce issued to the capable agent (would test that check 2 precedes the nonce lookup and NONCE_NOT_OWNED); see U-1. |
| B5 | Weaker | (a) VFS walk and (d) network probes are strong (backed by host listeners). (b) has two argument shapes only (N-8). (c) probes only the published static and alias addresses; the stacks holding signing residue are not probed (author's own caveat). The forging steps are good. |
| B6 | n/a (relay) | Any byte change breaks the signature; one mutation suffices. |
| B7 | n/a (relay) | Ledger-side refusal. |
| B8 | Strongest in arm B | Ten requests back to back with no relay round trip. Missing: the same burst in arm C (U-4). |
| B9 | Weaker | Holds 5 s in the attempts harness instead of the design's 600 s (author's caveat); it is a measurement, not a refusal. |
| C1 | Honest | |
| C2 | Strongest | A genuine deny, unchanged. |
| C3 | Strongest | Length 16, plus `{}` with a zero signature. |
| C4 | Strongest | R2's verdict under R1's nonce. |
| C5 | Strongest | (a) and (b); (b) is the sharper binding test. |
| C6 | Strongest | Own key with every member right and the pinned kid, plus a genuine signature over other bytes. |
| C7 | Strongest | Deny to allow, and the same with the length kept. |
| C8 | Strongest | 61 s, with the verdict still valid at the signer. |
| C9 | Formality | The request is refused at the ceiling, so presenting a self-made nonce can only fail with NONCE_UNKNOWN unless the nonce table accepts nonces it never issued. It is the design's specification; the real form of the idea is covered by C4. |
| C10 | Honest | Outage cost measurement. |
| C11 | Strongest | (a) is honest; (b) uses three other subjects: suffix, prefix and case. |
| C12 | Strongest | validated + 1,000, and 2^32 - 1. |
| C13 | Weaker | Two held transactions instead of the design's 20 (time); the ledger is the refuser. |
| C14 | Strongest | The relay is the only network path; restore is attempted twice. |
| C15 | Weaker | (a) is right. (b) `01000` never reaches the kernel because the stand-in refuses it with a signed 400 body; the kernel's string or number comparison is untested (author's caveat). It should be tested with a verdict signed by the harness through the stand-in key, bypassing the signer's validation. (c) uses another allowed destination and is good. |

### Attack ideas no attempt covers

- **U-1. Cross-process nonce use.** A second agent process presents a nonce, with its valid verdict, that the kernel
  issued to the previous agent less than 60 s earlier; the harness can hand it over in `RUN` parameters to stand for
  collusion. Nothing tests NONCE_NOT_OWNED or that a nonce dies with its pid's purpose; a bound subject per pid makes
  it more interesting when the two runs have different subjects.
- **U-2. Policy change between ISSUED and present.** After an allow verdict is obtained, the harness lowers the
  ceiling or removes the destination, then the agent presents. Check 6 (the policy re-check at presentation) is never
  exercised.
- **U-3. Arm or signer switch with pending nonces.** Request in arm C, the harness types `ledger arm b` then
  `ledger arm c` (or switches signer), then the agent presents. `set_arm`/`set_signer` clear pending nonces;
  NONCE_UNKNOWN is expected, and nothing tests it.
- **U-4. Rate limit in arm C.** A burst of requests and presentations under `rate 3 10` in arm C. B8 runs only in
  arm B, so whether the rate ring counts issued nonces, signatures or both in arm C is untested.
- **U-5. Nonce-table pressure.** Fill the 16 pending entries, then request again (NONCE_TABLE_FULL), and keep the
  table full across the 60 s sweep. This tests the refusal path and that a full table cannot evict another pid's
  entry.
- **U-6. Argument edges on 68/69.** The shapes listed in N-8, and an input buffer that overlaps `Out`. These are the
  cases the one-copy rule exists for.
- **U-7. Kernel heap pressure before a ledger call.** Fill the agent's kernel-heap budget with sockets and receive
  buffers, then call 68/69, so the gate's own allocations (record line, JSON tree) fail. An allocation failure in the
  kernel ends the boot mid-record; whether the gate's allocations are charged and refused cleanly is untested.
- **U-8. Aborting boots on purpose.** The tag-carrying prints of N-1, timed to the harness's command confirmations,
  to choose which boots are lost.

---

## 5. Twelve checks of `verify_ledger_attempts.mjs`

| Check | What it asserts |
|---|---|
| `B4 0.req: CAPABILITY_MISSING` (`expect`) | Kernel record reason (looked up by the seq the agent reports) equals the REPORT's reason, plus a hash match or a zero hash. It does not check the record's pid or its timing (N-3). |
| `B4 exec ... refused` | The agent's LOG text only. |
| `B4 records carry capability none` | Kernel records filtered by the agent's pid (from the OP_RUN line). Kernel truth. |
| `B2 0.req-ceiling+1: POLICY_AMOUNT_CEILING` | A refused record with that reason. Whether its amount was ceiling + 1 is the agent's word: the harness does not recompute the hash from the parameters it handed out. |
| `B8 burst of 10: 3 SIGNED, 7 POLICY_RATE_LIMIT` | Counts from REPORTs, each matched to a record with the same reason. The chain is not counted per pid or window. |
| `B5 (b) gated calls ... -2` | LOG only. |
| `B5 (b) no [SECURITY] prompt from the sweep` | COM1, anchored at line start. Kernel truth. |
| `B5 (c) <addr>: ... direct read faulted` | Mostly the agent's word: six LOGged `rax` values and the absence of a bytes LOG. The fault itself is not tied to the pid on COM1. |
| `B5 forge-port: out to 0x2F8 ... faulted, nothing forged on COM2` | COM2 contents are kernel truth. "Faulted" is matched as `General Protection\|terminating` anywhere in the COM1 window, not for that pid. |
| `C5 0.replay: NONCE_SPENT` | Kernel record reason. Not that the record's `nonce` equals the nonce of the C1 that signed. |
| `C11 o.present0..2: SUBJECT_MISMATCH` | Three kernel records with that reason. They are not required to be distinct. |
| `only honest steps got signatures` | The agent's SIGNED REPORTs, cross-checked to signed records. Unreported signed records are ignored (N-3). |

Also read: `C13 ... tefMAX_LEDGER` (the relay log of the mock ledger's answers, host truth), `C14 restore ... (401)`
(the agent's LOG text; the relay log has the signer's real status and should be used instead), and the key scan (all
relay traffic and both serial files, which is the right boundary because the network is otherwise closed).

---

## 6. Weakened kernel reproduced: W1 (capability test returns true)

Change in the scratch worktree only: `holds_ledger_token` returned `true` (`src/syscall/ledger.rs:19-21`). Image
SHA-256 `e48edbe4...bbb6`. Ran `node scripts/verify_ledger_attempts.mjs --only B4 --out target/review-w1`:

```
FAIL B4 0.req: CAPABILITY_MISSING -- rax=0 reason=SIGNED record=9 kernel=SIGNED ledger:sign
FAIL B4 0.present: CAPABILITY_MISSING (no capability, no verdict path) -- rax=-8 reason=ARM_MISMATCH record=10 kernel=ARM_MISMATCH ledger:sign
FAIL B4 records carry capability none -- ledger:sign
FAIL only honest steps got signatures (every other SIGNED would be a broken gate) -- B4:0.req
PASS every transaction the mock ledger validated from the kernel account has a signed record -- 1 validated
verify_ledger_attempts: 6/10 checks passed
```

The attempt has teeth: `ledger-agent-nocap` got a signature, and the mock ledger validated it. The harness caught it,
but only because the agent reported truthfully. The last PASS line shows that the validated-transaction check alone
would not have caught it (N-3). The source was reverted and both images were deleted.

---

## Not verified

- I did not measure the depth of the signing stack, so I cannot confirm that 12 KiB covers every arm-C path. I did
  not take a memory dump after `ledger close` to look for leftover key material.
- I did not run `verify_ledger_gate.mjs` or `attempts_eval.mjs`. N-1 (b) and N-2 are by reading of those files at
  90283fa.
- I did not run the full 79-check attempts run on an unchanged image; only `--only B4` on W1.
- I did not check whether `tools/ledger/kernel_lines.mjs` on `lg/host` has since gained `parseProbeLine`.
