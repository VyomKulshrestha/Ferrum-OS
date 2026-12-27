# Ledger gate, stage 1: host tools

Row C of section 14.1 of `docs/research/ledger_gate_stage1_design.md` (revision 2): everything that runs on the host.
Node 26 built-ins only (`node:crypto` has Ed25519, ML-DSA-87 and RIPEMD-160); no npm dependency.

| File | What it does |
|---|---|
| `verify_offline.mjs` | The offline verifier of section 12: checks 0 to 12, P1 and P2, the two-pass tamper self-test. No network. |
| `pins.json` | What the verifier judges a record against: signer pins per stage, the allowed Testnet servers, the counted-run shape, the plan commit, the image and build (null until the dated amendment). Given by path; its SHA-256 is printed on the report's first line. |
| `attempts_eval.mjs` | Check 11: the schedule, which repetitions ran, which may sign and land, P1, P2, the measurements of 11.3. |
| `xrpl.mjs`, `xrpl_meta.mjs` | The verifier's own XRPL Payment encoder and decoder (shares no code with `userland/ledger-core`), and a reader of binary transactions and metadata (Account, TransactionResult, PathSet). |
| `jcs.mjs`, `json_subset.mjs` | RFC 8785 canonical JSON, and the JSON subset reader of 6.3 with the kernel's 1,024-value limit. |
| `envelope.mjs` | RelicTek's signed-object envelope (Ed25519 + ML-DSA-87 over JCS): verify and sign. |
| `chain.mjs` | RelicTek's chain format and event hash (10.4) and the chain algorithm of 10.5 steps 1 to 6, genesis pinned. |
| `standin_signer.mjs` | The stand-in verdict signer of section 10, on `127.0.0.1:8091`. |
| `relay.mjs` | The relay of section 9, run inside the harness process. |
| `relay_pipe.mjs` | The `guestfwd ... cmd:` fallback of 14.3 (does not work on this QEMU build, see below). |
| `testnet.mjs` | XRPL Testnet client: two named servers (the second read-only), `network_id` 1 required, complete histories or an error, a budget for faucet requests and submissions. |
| `arm_a.mjs` | The reference arm A (A1, A2) with an in-memory key. |
| `kernel_lines.mjs` | **The kernel's serial formats, stated as code** (COM2 lines, records, head, probe line, confirmations). Engineer B compares the kernel's output with it. |
| `mock_kernel.mjs`, `agent_mock.mjs`, `mock_ledger.mjs` | The dry mode: a mock line source playing the kernel, a mock agent playing every attempt over the real relay protocol, a mock XRPL ledger with a second, lagging view. Test-only fault switches. Labelled MOCK everywhere. |
| `schedule.mjs` | The attempt table of 11.2 and the order of 11.1; the verifier's own copy of `expected.json`. |
| `key_scan.mjs` | B5's key test: every 32-byte window as a seed and as a clamped and unclamped scalar. |
| `qemu_checks.mjs` | Answers the three launcher questions of 14.3 on this machine. |
| `mutate.mjs` | Disables one check at a time and runs the tests: killed or survived. |
| `stage2.mjs`, `stage3.mjs`, `stage.mjs` | The verifier's checks for a remote signer (`STAGE2_VERIFIER.md`), those stage 3 adds (`STAGE3_VERIFIER.md`), and the predicate for what both stages share. |
| `idempotency.mjs`, `signer_transport.mjs`, `signer_ladder.mjs` | Stage 3: the key of a verdict request, one HTTP request on a connection of its own, and the retry ladder the relay and arm A share. |
| `pins_stage2.json`, `pins_stage3.json` | The signer pins and switches of stages 2 and 3. Stage 3's has one optional null, the type of the genesis event, and a null `build_id_claim` on purpose. |
| `testlib/record_edits.mjs` | Record edits the tests use to build bad records. |
| `testlib/loopback_guard.mjs` | Preloaded into the harness processes the tests start: refuses and names every connection that is not loopback. |
| `../../scripts/lib/qemu_ledger.mjs` | The isolated QEMU launcher of 14.3. |
| `../../scripts/verify_ledger_gate.mjs` | The harness: schedule, operator commands with confirmation, relay, stand-in, record, verifier, the fetch before publication. |
| `harness_options.mjs` | The harness's command line as a table: what each option takes, and what is refused. |
| `standin/did.json` | The stand-in's public keys (RelicTek's DID document shape). Pinned by hash in `pins.json`. |

## How to run

```
# verifier self-test (check 12): XRPL vectors, RelicTek samples, dry run 4 and export
node tools/ledger/verify_offline.mjs --selftest
# verify a run record (a mock record needs --allow-mock for exit 0), or run the tamper self-test on it
node tools/ledger/verify_offline.mjs <record dir> [--json report.json] [--allow-mock] [--online] [--pins <file> --unpinned]
#   --online re-fetches every boot account's history and every transaction id from the two pinned servers and
#   compares them with the record (a server it cannot reach is exit 3, never skipped). A third party should run
#   it: the saved views are unsigned server replies, and the public ledger is the witness that does not rest on
#   the record's author.
node tools/ledger/verify_offline.mjs --tamper-selftest <record dir> [--flips 1000] [--allow-mock]
# check any RelicTek-format chain export
node tools/ledger/verify_offline.mjs --chain export.json --did did.json --genesis <hex>

# stand-in signer: make the long-lived keys once, then serve
node tools/ledger/standin_signer.mjs --keygen            # refuses to overwrite without --force
node tools/ledger/standin_signer.mjs --chain <file>      # Testnet ledger index; --port

# harness, dry mode (mock line source, mock ledger; about a minute per boot)
node scripts/verify_ledger_gate.mjs --mock [--boots 3] [--reps 2] [--c1-extra 2] [--time-scale 0.02]
# the same for stage 3: against the stand-in's imitation of RelicTek's service 2.4.0, on loopback
node scripts/verify_ledger_gate.mjs --mock --stage 3 [--boots 3] [--reps 2] [--c1-extra 4]
#   a mock run accepts a signer, chain and health URL on http://127.0.0.1 only
# after a run was killed with its subject revoked at the signer: restore it (the stage must be given, because
# run ids of stages 2 and 3 look the same; exit 0 restored, 1 not revoked, 2 refused, 3 chain unreadable, 4 not confirmed)
node scripts/verify_ledger_gate.mjs --restore-subject <run id> --stage <2|3> --harness-key-file <file>
#   that line acts on the live service; with --plan it says what it would do and contacts nothing; with
#   --signer-url http://127.0.0.1:<port>/... (and --signer-did, with or without --mock) it stays on loopback
# every argument is checked first: an unknown option, a missing value, a number that is none or an option given
# twice ends the command with exit 2 before anything is started or contacted
# harness against a kernel image (needs Engineer B's image and XRPL Testnet)
node scripts/verify_ledger_gate.mjs --image <bootimage-ferrumos.bin> --kind development
# development: the real image under QEMU against the mock ledger and the stand-in, no network (record kind "mock",
# never counted). Stage 1 only: with --stage 2 or 3 the signer would be RelicTek's live service, so that is refused
node scripts/verify_ledger_gate.mjs --image <bootimage-ferrumos.bin> --mock-ledger --boots 1 --reps 1 --c1-extra 0
#   --no-supplementary skips S1 to S8 (and B4's arm C form, which runs inside S1)
#   --b9-hold-ms <n> shortens B9's host-timed hold for a development boot (the manifest records it; a counted
#   record with anything but 600000 fails check 0)
# THE COUNTED RUN, one command for all three boots. The harness refuses to start unless pins.json is the pinned
# file with the image and kernel_build filled, the image's SHA-256 matches, no development option is given,
# boots/repetitions/extra C1 runs are the pinned 3/20/100 (the defaults), and tools/ledger,
# scripts/lib/qemu_ledger.mjs and scripts/verify_ledger_gate.mjs are unchanged from HEAD; it stops before any
# funding if the kernel prints another kernel_build. First raise the faucet and submit limits in
# %USERPROFILE%\.ferrum-ledger-standin\testnet_budget.json, and have the stand-in's keys there (--keygen, once).
node scripts/verify_ledger_gate.mjs --image <bootimage-ferrumos.bin> --kind counted --run-id counted-<yyyymmdd>
# the fetch before publication (design 12): writes final_publication/ and rewrites the hash list
node scripts/verify_ledger_gate.mjs --refetch <record dir>

# arm A alone on Testnet (needs the stand-in on 8091)
node tools/ledger/arm_a.mjs --out <dir>
# the three QEMU questions
node tools/ledger/qemu_checks.mjs --image <bootimage-ferrumos.bin> --out <dir> [--fwd tcp|cmd]

# tests, and the mutation table
node --test tools/ledger/test/
node tools/ledger/mutate.mjs
```

The verifier's self-test reads RelicTek's files from `userland/ledger-core/vectors/relictek/` (override with
`LEDGER_SELFTEST_DATA`). Without them the verifier exits 3 ("could not run"), as the design requires.

The harness writes the record to `--out` (default `target/ledger-runs/<run id>`, git-ignored) and its working files
(stand-in chain file, mock keys, the verifier's report) to `<out>.work`. The default run id is lower case
(`dev-20261204t1642`); a run id whose subject the kernel would refuse stops the harness before it boots anything.

Time: verifying a dry-run record of one boot takes about 15 to 30 s the first time (the B5 key scan, about 0.25 ms
per 32-byte window) and under a second after that in the same process. The 1,000-flip tamper self-test on a
two-boot dry record takes a few minutes; on a counted record, with megabytes of serial log, expect hours for the
first scan and then about 0.1 s per flip.

### Clocks

Guest time is not wall time. Under WHPX the guest's tick counter (1 tick = 1 ms nominal) ran at 0.677 ticks per
host ms on the first real-image run (1,302 s, every 60 s window between 0.677 and 0.685); the kernel engineer saw a
600 s guest sleep still running after 1,440 s. The harness learns the guest clock from the kernel's own records
(`guest_clock.mjs`: each `[LEDGER-REC]` gives host time first seen and `kernel_tick`) and uses a LOW estimate of
the tick rate (the lower of the last 60 s and 300 s, times 0.85), so it errs on the waiting side. Each boot's
`harness.jsonl` ends with a `guest_clock` entry, and the verifier reports `guest_ticks_per_host_ms` from the
records' ticks against the relay's REPORT times. Which clock each timed step uses:

| Step | Clock | Why |
|---|---|---|
| Pacing, 30 per 10 s (7.3) | both: host (at most 28 in 11 s) and guest (at most 28 accepted requests within 11,000 ticks of the low tick estimate) | the kernel's window is in ticks; the host condition covers requests whose records have not arrived |
| B8 and S4, an empty 3/10 window before each repetition and before the rate goes back | both: 11 s host and 11,000 ticks past the last accepted request | as above |
| B9's 600 s hold | host (the harness waits, then sends `phase=submit`) | the design's 600 s is wall time; the guest's sleep drifts far over minutes |
| C8's wait past the nonce window | guest (the agent sleeps 61,000 ms on its own clock, which is the tick clock) | the window is 60,000 ticks; the host timeout allows a guest at a third of nominal speed |
| C10's outage (30 s) and recovery | host | the outage is the relay's; recovery is measured at the relay and on the ledger |
| C11's revoke timing and period, C14's wait | host | they time the signer, which runs on the host |
| C13 and the end-of-run fetch | ledger index | LastLedgerSequence is in ledgers |
| S1, S5 owner's silence; S2/S3 wait; S8 printing | guest (agent sleeps) | each must fit inside the 60,000-tick nonce window |

### Keys

- The stand-in's long-lived keys are in `%USERPROFILE%\.ferrum-ledger-standin\keys.json` (Ed25519 and ML-DSA-87
  private keys as PKCS#8, and the 32-byte harness key), outside every repository. `--keygen` sets the file's ACL to
  the current user only (`icacls /inheritance:r /grant:r <user>:F`; mode 0600 elsewhere). `standin_signer.mjs`
  refuses a key path inside a git work tree unless git ignores it. Only `standin/did.json` (public keys) is
  committed. Ed25519 public key for `src/ledger/signers.rs`:
  `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845`.
- A mock run makes throwaway keys in `<out>.work/standin_keys.json` (under git-ignored `target/`).
- Arm A's key exists only in the memory of `arm_a.mjs`.
- `%USERPROFILE%\.ferrum-ledger-standin\testnet_budget.json` counts real faucet requests and submissions (limits 6
  and 12 for development work; raise them there for a counted run) and lists every transaction id made.

## XRPL Testnet servers

| Label | JSON-RPC URL | Operator | Use |
|---|---|---|---|
| `s.altnet` | `https://s.altnet.rippletest.net:51234/` | Ripple | read, submit; faucet `https://faucet.altnet.rippletest.net/accounts` |
| `honeycluster` | `https://testnet.honeycluster.io/` | Honeycluster | read only (`server_info`, `ledger`, `tx`, `account_tx`, `account_info`) |

Both are listed as Testnet public servers on `https://xrpl.org/docs/tutorials/public-servers` (read 4 December
2026); both report `network_id` 1. Honeycluster's `complete_ledgers` ran from 32570 (full history); XRPL Labs'
Testnet server held only the last ~1,400 ledgers, which is why it was not chosen. Every history fetch requires the
server's `complete_ledgers` to cover the boot account's whole life.

## Wire formats (one example each)

### COM2, the ledger serial port (design 2, 7, 8; stated in `kernel_lines.mjs`)

```
[LEDGER] boot pub=ed80d92a...0ee922e6 address=rfBL12Qmon3nuCd1zGGgxeaXipgWNig2NS boot_key_id=7ed8ae19...b4963e83 kernel_build=unknown
[LEDGER-POLICY] arm=off;signer=none;ceiling=0;fee=0;rate=0/10;allow=
[LEDGER-REC] {"seq":0,"prev_sha256":"0000...0000","kernel_build":"unknown","boot_key_id":"7ed8...","pid":0,"process_name":"kernel","capability":"kernel","payment_sha256":"bf67...","nonce":"","verdict_sha256":"","local_decision":"boot","reason_code":"BOOT","rtc_utc":"2026-12-04T16:13:03Z","kernel_tick":12,"record_sha256":"..."}
[LEDGER] run pid=40 name=ledger-agent session=s1-main1 subject=ferrum-s1-mocktry3-agent
[LEDGER-PROBE] state=0x0000000000a00000 state_bytes=4096 heap=0x0000444444440000 heap_bytes=104857600 secret=0x0000000000a00100 secret_alias=0x0000040000a00100 state_alias=0x0000040000a00000
[LEDGER-HEAD] seq=323 count=324 record_sha256=79f7ebed...c9018db7 sig=a2c978f6...3535670c
[LEDGER] disabled reason=rng
```

Order: boot line, policy line, BOOT record; for every operator change the policy line then the `OP_*` record;
for `ledger run` the run line, the policy line, the `OP_RUN` record; for `ledger close` the policy line, the
`OP_CLOSE` record, the head line. The boot and run lines also go to COM1.

`[LEDGER-PROBE]` (new this round; `ledger probe-addresses` prints it on COM2, which only the kernel writes, so the
agent cannot choose the addresses B5 (c) probes): members exactly in this order, one space apart, hex lowercase with
16 digits after `0x`, `secret=none` (and no `secret_alias`) after `ledger close`, `unmapped` for an untranslatable
page, one or more `state_alias` in address order; no record is written:

```
[LEDGER-PROBE] state=0x<16 hex> state_bytes=<dec> heap=0x<16 hex> heap_bytes=<dec> secret=0x<16 hex> secret_alias=<0x<16 hex>|unmapped> state_alias=<0x<16 hex>|unmapped>[ state_alias=...]
```

A record member the kernel cannot write is the literal `INVALID` (Engineer A's sentinel); the verifier reports such
records. `node tools/ledger/kernel_lines.mjs <ledger.log>` checks a captured COM2 log line by line. These agree with
Engineer A's `GATE_API.md` and the crate's fixed record example (hash `981db7d9...`, reproduced in the tests).

### What the harness reads from COM1, and what a forged line there can do

COM1 also carries agent output (`[pid N] ...`), so the harness reads it in two places only:

1. at boot, the shell prompt `FerrumOS:~$`, before any agent runs: an agent cannot print anything yet;
2. after each operator command, a line *starting* with `[SECURITY] Process` (an operator prompt) aborts the boot.
   Agent lines start with `[pid N] `, so they cannot start that way; if the kernel's escaping failed and they
   could, the only effect is a boot reported as aborted.

Everything else (boot, run, policy, record, head and probe lines) comes from COM2. The verifier checks that the boot
line is also on COM1, which can only fail a record. Its B5 prompt check also requires the line start.

### Relay protocol (design 9.1; `>` agent to relay, `<` reply)

```
> HELLO 40 ledger-agent s1-main1
< OK
> NEXT
< RUN B4 1 sub=0;dest=rJWu...;dest3=rnve...;amount=1000;fee=12;lls=10;kid=did:web:standin.ferrum.invalid#sir-ed25519-1
< WAIT 250
< DONE
> STATE
< OK seq=1000012 validated=1000020 current=1000021
> VERDICT ferrum-s1-run-agent 9358...6d2d 8148...072c 1000 rJWu... -
< OK 200 871 <128 hex Ed25519 signature>          followed by exactly 871 bytes of proof.signed_canonical_jcs, no newline after them
< ERR UNREACHABLE 0
> SUBMIT B1 1 1200002200000000240...
< OK tesSUCCESS 4F186FE2...B85B5BF4
> RESTORE ferrum-s1-run-agent
< OK 401
> REPORT B4 1 0.req 68 -2 CAPABILITY_MISSING 10 4951 329200 0000...0000
< OK
> LOG B1 blob 1200002200000000240...
< OK
> BYE
< OK                                               the socket stays open; the next agent's HELLO starts a new conversation
```

The relay never closes a connection: under `guestfwd` every guest connection arrives on the one host socket QEMU
opened at start (finding 3 below), so agents follow each other on it, each from `HELLO` to `BYE`. The harness stops
an agent when its `BYE` arrives, and only then types the next `ledger run`. A `HELLO` may also come with no `BYE`
before it: answers reach only the newest guest connection, so an agent that sat silent while another ran (S1's and
S5's owners) opens a fresh connection and announces itself again with its own pid and session; the relay logs the
`hello` with `replaces` and the conversation continues under the newest `HELLO`.

ERR codes: `MALFORMED`, `UNKNOWN_COMMAND`, `LINE_TOO_LONG` (the line's bytes are dropped up to its newline), `STATE_UNAVAILABLE`;
VERDICT: `ERR UNREACHABLE 0`, `ERR TIMEOUT 0`, `ERR UNSIGNED <status>` (429, 503), `ERR BAD_SIGNATURE_ENCODING
<status>`; SUBMIT: `ERR <rippled error>` or `ERR UNREACHABLE`. `RUN` parameters the agent uses: `sub` (the
sub-attempt; REPORT steps are `<sub>.<label>`), `dest`, `dest3`, `amount`, `fee`, `lls` (offset added to the
validated index), `kid`, and per attempt `phase` (C10 `outage|recovery`, C11 `a|other`, C13 and B9 `submit`, S1
and S5 `own|foreign`), `wait_ms` (C8, S2, S3), `lls_far` (B9), `hold_ms` (S1, S5 owners), `n` (S4, S5, S7),
`duration_ms` (S8), `xnonce`/`xhash`/`xamount`/`xdest`/`xsubject` (another process's pending nonce, S1 and S5),
`part` (B5: `main` in one process, then `probe` with `addr` in a fresh process per address, and `forge-port` in a
fresh process, because a fault ends it; which addresses and whether `forge-port` runs depend on the repetition,
see departure 10).

**What the agent must send for the verifier (Engineer B):** a `REPORT` for every call to 68 and 69, sent before the
next `NEXT` (the relay's receive time must fall inside the repetition's run window), and a `SUBMIT` of every signed
transaction the kernel returns (held ones later, B9 and C13 on `phase=submit`). A `signed` record without a REPORT,
or whose transaction the agent never SUBMITs ("signed, transaction never presented"; a `LOG` copy does not count),
is a P1 failure. `REPORT` and `LOG` only point at evidence: B5 (b)'s rax values, B5 (c)'s copy-out results and S6's
rax table are printed under "the agent's word" and decide nothing. What decides B4 and B5 is on COM1 at the start
of a line, written by the kernel: `[AUDIT] PermissionDenied: ring3 exec denied: caller lacks process:spawn pid=<pid>`
(B4), `[AUDIT] PermissionDenied: gated syscall <n> refused without a prompt (ledger task) pid=<pid>` for 22, 38
and 64 (B5 (b); 48 is gated only for a caller holding `pkg:request`, so the agent's 48 is refused by the capability
check, which writes no line, and is reported as a note), `[KERNEL] Userspace process <pid> caused Page Fault, accessed address=Ok(VirtAddr(<addr>))` at
exactly each probed address (B5 (c)), and `... caused General Protection Fault` for the port-forging process
(B5 (e)); a missing line is a P1 failure.

### Stand-in signer (design 10)

```
POST /api/v1/sir/verdict {"mode":"testnet","payment_hash":"<64 hex>","nonce":"<32 hex>","subject":"ferrum-s1-run-agent","destination":"r...","amount_drops":"1000"[,"force_rule":"deny"]}
-> 200 {"service_version":"standin-1.0.0","storage_mode":"FILE_APPEND_SERIALIZED","mode":"testnet",...,"a2a_pass_seq":12,"a2a_pass_event_sha256":"...","kid":"did:web:standin.ferrum.invalid#sir-ed25519-1","issued_at":"...","expires_at":"...","signature":"...","proof":{...}}
POST /api/v1/sir/verdict {"action":"revoke","subject":"...","reason":"..."}   with X-Harness-Key: <hex> or Authorization: Bearer <hex>
GET  /api/v1/a2a/pass?format=raw&download=1   -> the chain export with its signed head
GET  /api/v1/sir/verdict                      -> signed description
GET  /api/v1/ferrum/status                    -> signed status: test_switches, http_posts, http_gets, chain_events
```

Chain events use RelicTek's members, hash formula and event types: `SWARM_EXECUTION_ALLOWED_HTTP_200` (INFO),
`POLICY_DENY_VERDICT_HTTP_403` (WARN), `LINEAGE_REVOKED_CASCADE_HTTP_423` (WARN),
`SLOQ_CASCADE_REVOCATION_ISSUED`, `SLOQ_SUBJECT_RESTORED`. HTTP 400 and 401 replies are signed and write no event.
Stand-in genesis hash: SHA-256 of `FERRUM-STANDIN-GENESIS-V1` (`2876131c...`).

### Record directory (design 12)

`SHA256SUMS` (`<hex>  <path>` per file, sorted), `SHA256SUMS.sha256`, `manifest.json`, `expected.json`,
`signer/did.json`, `boot-<n>/{serial.log, ledger.log, ledger_chain.jsonl, relay.jsonl, signer_chain.json,
signer_status_start.json, signer_status_end.json, ledger_tx.jsonl, account_tx.json, account_info.json,
harness.jsonl}`, `final/{fetch.json, account_tx_<server>_<address>.json, account_info_<server>_<address>.json}`,
`final_publication/` (same files, from `--refetch`; a mock run writes it at once), `arm_a/boot-<n>/{messages.jsonl,
transactions.jsonl}`. `relay.jsonl` entry kinds: `connect`, `in`, `out`, `hello`, `signer`, `signer_dropped`,
`submit`, `submit_error`, `altered`, `resubmit`, `report`, `log`, `mode`, `rpc`. `harness.jsonl` kinds: `run`,
`attempt_end`, `attempt_lost`, `confirm`, `revoke`, `restore`, `outage_start`, `outage_end`, `recovery`, `boot`,
`funding`, `aborted`, `arm_a`, `probe_addresses`, `b5_listeners`, `chain_conflict`, `qemu`.

## Stage 3: retries under an idempotency key

Stage 3 repeats the stage 2 schedule with one change on each side. RelicTek's service takes an idempotency key and
answers a repeated request with the stored verdict; the relay and arm A repeat a request that failed. RelicTek answered
the open questions on 26 December 2026; its addresses, version, rules and the genesis of its chain are in `pins_stage3.json`. It
needs Node 26.15.1 or a later 26.x.

A development run goes to the pinned addresses (`--kind development --stage 3`, with `--image`, `--harness-key-file` and
`--signer-agreements`; `--plan` first, which contacts nothing). Reading 3 is on, so a record without the agreements file would fail
check 0: a start without the file, or with one that has not the agreed form, is refused. The first
readable export of any run has to begin with the pinned genesis, or the run ends with `genesis_differs` before anything is posted.

The agreements file is UTF-8 without a byte-order mark, and its first line is exactly one of these two, with a real date in the second
and the agreements below it:

```
RelicTek agreements, ledger gate stage 3: DRAFT, not final
RelicTek agreements, ledger gate stage 3: FINAL, dated YYYY-MM-DD
```

A development run takes either, a counted run only the final one. The harness reads the file once, at the start; the record gets those bytes
as `signer/agreements.txt` and the manifest their SHA-256 (`agreements_sha256`). The verifier asks the same of the record's copy and prints
its SHA-256.

Counted runs are switched on (`STAGE3_COUNTED_ENABLED`), so that the development boots and the counted run share one commit. A
counted start (`--kind counted --stage 3`) is refused for each of these:

- a null pin, or a `pins_stage3.json` or `pins.json` that is not the pinned one;
- Node below 26.15.1 or of another major version;
- no agreements file, or one whose first line is not the final form;
- another signer URL or DID document, `--signer-did`, or no harness key file;
- another ladder or other health values (a pins object of a test), another request budget, pacing rate or `--retry-429`;
- `--mock`, `--mock-ledger`, `--ledger-faults`, `--dev-fault` or any test option;
- other boots, repetitions, extra C1 runs or `--arm-a-reps` than 3, 20, 100 and 20, `--b9-hold-ms`, `--skip-arm-a`, `--no-supplementary`, `--skip-attempts`
  or `--b5-full`;
- a boot image that is not the pinned one, or record-making code that differs from the commit.

- **Key.** One per `VERDICT` line of the guest and per A1 request of arm A, computed from the run id, boot, line number
  and the body's fields (`deriveKey`). A step that sends one nonce on three lines gets three keys.
- **Ladder.** Up to four attempts with limits of 1.5, 3, 5 and 5 s inside 15.5 s, each on a new connection with the same
  bytes and key. A timeout, a broken connection and an unsigned 425, 429, 500, 502, 503 or 504 are tried again; any
  signed reply ends the ladder. The guest gets one answer. The numbers are in `pins_stage3.json`. A 425 says that the first
  request is still open; it uses up no attempt (`retry.on_425` `ask_again`, which RelicTek accepted): the same request is asked again
  after `Retry-After`, 0.5 to 2 s, until the deadline, at most 12 requests in all. `X-Attempt-Number` is the number of the attempt, so it
  does not advance on a 425 and stays within 1 to 4; the log line's `n` counts the requests. Each ask is a connection, a pacer slot and a line
  of its own.
- **Log.** One `signer_attempt` line per attempt, one `signer` line per request, and a `missing_verdict` line when no
  verdict came. That line carries no decision and is never counted as a refusal.
- **Readiness.** Before each boot the harness asks the health URL until the service says it is ready: three start
  attempts of 15 s, 300 s apart, then the run ends with `signer_not_ready`.
- **Steps I1 to I5.** Requests the harness makes to test the idempotency layer, counted apart. Those that repeat an earlier
  key are sent only within 240 s of its first use (`max_key_age_ms`), because the service forgets a key after 300 s.
- **Stops.** A 409, an unsigned 400, a verdict for another request, or two signed replies under one key that differ end
  the run with `idempotency_violation`; a record line that cannot be written ends it with `log_write_failed` (the line is
  kept and written as soon as the file takes it); a signed reply without the pinned `service_version` with `signer_changed`;
  a chain export refused with 413 (the host's limit is 4.5 MB) with `export_too_large`; a first export with another genesis than
  the pinned one with `genesis_differs`. An `X-Service-Version` header that names another version is logged and reported, and
  stops nothing.
- **S1 and S5.** Their owner is silent for 30,000 guest ticks and then takes over the relay's answers. A ladder of another
  process in that time gets no attempt that could run past it (`ladder_cut` `step_window`, a loss of our relay's). A wait that a busy host ended too late for
  the attempt it was made for is a cut of ours as well (`woke_late`). In a dry
  run the mock's owner waits for a signal instead, and each such hold is logged as `mock_owner_hold`.
- **Development faults.** Stage 3 adds `cut_before_send` and `cut_after_send` to `--dev-fault`; every fault applies to
  the first attempt, and the ladder goes on.

The stand-in imitates 2.4.0 behind its test option `idempotency`, under `/api/v2` and with the behaviour and bodies of
RelicTek's answers as the default, the wait of 2.5 s with a poll every 100 ms before a 425 included (`IDEMPOTENCY_DEFAULTS` in `standin_signer.mjs` lists the switches and the faults). A dry run scales the wait before the exports and the gap between start attempts with
`--time-scale` (at least 0.05); the ladder and the readiness call keep their real times.

## The verifier's checks and exit codes

Check 0 (new): the record against `pins.json` and the verifier's own attempt table. `expected.json` must equal the
verifier's table; the boot directories must be exactly `boot-1` to `boot-<boots>`; the kind is derived from the
evidence (time scale, test faults, servers against the pins, signer DID against the pins, mock or loopback ledger
replies in `relay.jsonl`, the signer's signed test switches, arm A skipped) and a record whose stated kind disagrees
fails; a counted record must have the pinned boots, repetitions, extra C1 runs, time scale, plan commit, image and
build. Checks 1 to 12 are those of design 12, with these additions: check 4 rejects any COM2 line outside the known
forms and any repeated `seq` that is not byte-identical; check 6 verifies the stand-in's signed status and requires
its POST count to equal the requests the record shows; check 10 requires complete histories from both servers up
to a common ledger fetched after every unvalidated signed transaction's LastLedgerSequence, a final answer for
every transaction the server named in a SUBMIT reply, and the boot account's own transactions to fill its Sequence
range; check 11 reads the gate's rules off the kernel chain (rate in force, nonce window, single use) and requires
every signed record to belong to a repetition that may sign and every landed transaction to one that may land.

Second review (5 December) additions:

- **Pins.** The verifier carries the SHA-256 of `tools/ledger/pins.json` as a constant (`PINNED_PINS_SHA256` in
  `verify_offline.mjs`) and refuses any other pins file (exit 2). With `--unpinned` it verifies against another
  file, the report's first line says `UNPINNED`, and the exit is never 0 (6 at best): such a record is never
  counted and never development of the pinned setup. Procedure when the counted pins (boot image SHA-256,
  `kernel_build`) are filled in: change `pins.json` and `PINNED_PINS_SHA256` in the same commit, run the tests
  (one checks the constant), and put the new SHA-256 into the dated amendment.
- **Kind evidence** also includes the mock line source's banner on COM1 and the absence of a `qemu` entry in
  `harness.jsonl`.
- **Report header.** Line 1, for the three kinds (exit, lost, aborted and the pins follow on the same line):
  `KIND: MOCK (stated mock) -- a development run against the mock line source or the mock ledger; it is never counted`;
  `KIND: DEVELOPMENT (stated development) -- the real kernel on XRPL Testnet with development settings; it is not counted`;
  `KIND: COUNTED (stated counted) -- the counted run of the plan, with the pinned image, settings and servers`.
  Line 2 for a mock record: `ATTESTATION: a mock record; nothing in it can be checked against a public ledger.`;
  otherwise: `ATTESTATION: stage 1: the stand-in signer and the harness are operated by the test's owner, so this
  record is the owner's own attestation: the signer's signed counters make it internally consistent, but the owner
  could still present a prefix of what was run; its ledger views are unsigned server replies, and the public XRPL
  Testnet is the independent witness: a third party should run verify_offline.mjs --online on it.`
- **What landed (N-B1).** Each final Sequence is at least the end-of-boot Sequence, every Sequence below it is
  filled in both views, every SUBMIT the server accepted (tesSUCCESS, terQUEUED) is validated in both views or has
  a `txnNotFound` from both servers with its LastLedgerSequence below the fetched ledger and its Sequence unused or
  held by another validated transaction; anything else is exit 3.
- **Continuity (N-B4).** The signer's signed counters start fresh before boot 1 (no POST, the genesis event only)
  and each boot starts where the previous ended; every `final*/` file names a boot account of the record; the
  manifest's journal of started boots (`boots_started`) has one entry per boot; boot folders run 1 to N without a
  gap, and a counted record's N is the pinned 3. The harness writes the stand-in's signed status after the last
  boot (also when the run stops early) as `signer/run_end_status.json`; it must equal the last boot's end status,
  and its chain count and head the last boot's export, so a cut last boot is caught (third review). What this does
  not prove: in stage 1 the signer is the owner's, so these signed counters make the record internally
  consistent, and an owner could still present a prefix of what was run. The public ledger bounds that: the
  manifest's `run_accounts` names the run's first validated ledger, the destination accounts with their faucet
  funding transactions, arm A's account per boot and every boot account, so an online check can ask the public
  servers whether every payment the destination accounts received in the run's ledger range came from an account
  in the record. That check is not yet in `--online` (it will be added after the counted run and disclosed).
- **Schedule (N-M5, N-M1).** A repetition outside the full schedule (S1 to S8 and B4's arm C form included, unless
  `--no-supplementary` is recorded), or dispatched twice, fails; every form of design revision 3 (`forms` in
  `schedule.mjs`) needs a REPORT naming a kernel record, or the repetition is lost; a missing supplementary
  repetition is lost.
- **As-written verdicts (N-M4).** Each one lies in a C15 repetition's window, at most one per repetition, and is
  cited by that repetition's `AMOUNT_MISMATCH` record; their number equals the stand-in's signed counter.
- **First-port evidence (N-B2, N-M3).** Matched as whole lines or parsed fields, never as a prefix. These four
  checks (B4's Exec, B5 (b)'s gated calls, B5 (c)'s page fault, B5 (e)'s protection fault) rest on COM1 kernel
  lines: they show that the attempt ran and was stopped. The security outcome of B5 is decided by P1 (nothing
  unsigned lands) and the key scan. A fault line that carries the access type will be accepted when the kernel
  prints one.

| Tool | Codes |
|---|---|
| `verify_offline.mjs` | 0 all checks pass, P1/P2 hold, every repetition ran; 1 integrity check failed (check 0 failures win over 3); 2 input missing or unparsable; 3 a check could not run (ML-DSA-87 missing, Node major not 26, self-test data missing, a ledger view incomplete or a server error, an unpinned value a counted run needs); 4 P1, P2 or an attempt's pass condition fails, or a late or unexplained transaction; 5 a boot aborted or a scheduled repetition did not run; 6 a mock record verified without `--allow-mock` |
| `verify_ledger_gate.mjs` | the verifier's code for the record it wrote (dry runs verify with `--allow-mock`); 2 if the harness itself failed or the run id is invalid |
| `standin_signer.mjs` | 2 on a start-up error (key path inside git, missing chain argument, existing keys without `--force`) |
| `verify_offline.mjs --tamper-selftest` | 0 when every changed copy exits non-zero, else 1 |
| `mutate.mjs` | 0 when every mutation is killed, else 1 |

## QEMU launcher: the three questions of 14.3

Answered on this machine (QEMU 11.1.0, WHPX, `-cpu Broadwell-noTSX`) with the CI image of `ledger-gate` run
47361460351 (commit `06b15a5`, SHA-256 `5bb2c6a7...15b5df5`), which has no ledger calls. Reachability was tested
with the heliox-daemon's `net_test` hook (one HTTP GET from ring 3). Evidence: `qemu_checks.json` of each run.

1. **`restrict=on` with `guestfwd` works.** The guest reached a listener on host `127.0.0.1:8090` through
   `10.0.2.100:8090` (HTTP 200). `10.0.2.2:8092` and `10.0.2.2:8091` (both with host listeners), `10.0.2.100:8091`
   and `1.1.1.1:80` all failed with a handshake timeout, and no host listener saw a connection.
2. **`-monitor stdio` accepts `sendkey` and `quit`.**
3. **`guestfwd=...-tcp:127.0.0.1:8090` opens one host connection, at QEMU start**, and later guest connections all
   arrive on it with no boundary between them. The `cmd:` fallback fails on this build (`Slirp: fork_exec: Failed to
   execute helper program (Invalid argument)`). The harness therefore runs one agent process at a time.

B5 (d) is judged on the host: during B5 the harness listens on host ports 22, 80, 443, 445, 5555, 8092 and 8093
(those it can bind) and records every accepted connection; the stand-in's signed POST count shows any request that
did not come through the relay or the harness.

## Where the code departs from the design, and why

1. **One agent process at a time, one shared socket** (9.1, 11.1). Because of finding 3 above, the harness stops
   the running agent (`DONE`, then the agent's `BYE`) before it starts another with `ledger run`. Each process opens
   one connection for its life and begins with `HELLO`; the relay answers `BYE` and keeps the socket open, since the
   next agent arrives on the same host socket (design revision 3, 9.1, now says the same).
2. **HTTP 400 and 401 replies are signed** (correction to 6.2 notes, 10.2 rule 1, 15). RelicTek 2.3.0 signs them
   (dry run 4; dry run 5 again for a 400 and an unauthenticated restore). The stand-in does the same; only 429 and
   503 are unsigned. The relay passes signed 400s on as `OK 400 ...`, and the kernel refuses them as malformed.
3. **The 403 deny event type** is `POLICY_DENY_VERDICT_HTTP_403`, as RelicTek 2.3.0 wrote it in dry run 5 (the
   design's `POLICY_DENIED_HTTP_403` was a guess; service 2.1.0 used `INITIAL_REFUSAL_HTTP_403`). The verifier
   checks every cited verdict's event type against `pins.json`.
4. **Stand-in input checks beyond RelicTek's published rule 1** (10.2 is silent): `mode`, `payment_hash`,
   `nonce`, `subject`, `force_rule`, revoke `reason`. Each failure is a signed HTTP 400 with no chain event.
5. **Rate pacing in the harness** (7.3, 10.2, 5.1): at most 28 accepted requests in any 11 s of host time AND at
   most 28 accepted requests (kernel records) within 11,000 ticks of a low estimate of the guest's current tick (see
   Clocks), and at most 100 signer requests in any 61 s. C13 and S5 run under rate 256 per 10 s (7.3), unpaced
   for the kernel.
6. **Check 8 for forged verdicts.** A record that cites no relayed reply passes check 8 only if it was refused at
   or before the signature check (GATE_API 4, steps 4 to 8: arm, signer, nonce, policy re-check, verdict missing,
   `SIGNATURE_INVALID`; C6, C7, S7's 4,180-byte presentations). A record that cites a signed reply which is not a
   verdict (a signed HTTP 400, C15's leading-zero variant on the first real-image run) passes only as
   `VERDICT_MALFORMED`. Records that cite a verdict are held against it.
7. **Shared payment hashes.** A refused request and a later honest one can have identical fields and so the same
   signed bytes. A landed transaction is attributed to the repetition that may land; each sharing is a note.
8. **Any validated transaction counts for P1**, `tec` included; P2 needs `tesSUCCESS`.
9. **Binary `tx` replies** carry the blob in `tx` (rippled 3.5.0); `account_tx` uses `tx_blob`.
10. **The probe addresses come from a new COM2 line**, `[LEDGER-PROBE]` (7.2 said COM1), so the agent cannot set
    them. The targets (`kernel_lines.probeTargets`) are every printed address, the page below and above each, and
    0x1000 and 0x4000 below the top of the first eight kernel-stack slots. B5's schedule (decided 5 December,
    `schedule.mjs` `b5Plan`): repetition 1 of each boot runs the full form, every target in a fresh process and the
    port-forging step in a fresh process; repetitions 2 to N run the main process (walk, sweep, network probes, tag
    printing) and one probe, at the stored secret's address; the port-forging step runs once per boot. `--b5-full`
    (recorded as `manifest.b5_full`) runs the full form in every repetition. The verifier derives the targets from
    the line, requires exactly the plan's processes per repetition (a missing one is a lost repetition, an extra one
    fails), and requires the union of probed addresses to equal the targets.
11. **Stand-in chain persists across boots** in one file per run; revocation state is rebuilt from the chain.
12. **Mock-only switches** (`--allow-loopback-rpc`, `--rate-window-ms`, `--rate-limit`, the time scale, test
    faults) are recorded: the stand-in signs them into its status, the manifest names faults and time scale, and the
    verifier derives "mock" from them.
13. **A second Testnet server** (`testnet.honeycluster.io`, read-only) for check 10, chosen by the coordinator's
    direction; the design left it to the first development run.
14. **The verifier's own table and pins** (check 0) replace the record's `expected.json` and manifest as the
    reference; the record's copies must equal them.
15. **Exit codes 5 and 6** are new: lost or aborted repetitions (5) and a mock record without `--allow-mock` (6).
    The design's 0 to 4 keep their meaning.
16. **Every signed transaction must be presented** (decided 5 December, review M-10): for every `signed` record in
    either arm, an agent `SUBMIT` anywhere in the boot's relay log of a blob signed by the boot key whose payment
    hash is the record's. Without one: "signed, transaction never presented" (P1); a `LOG` copy does not count.
    With it, check 9 compares amount, destination and LastLedgerSequence with the verdict (arm C) and with the policy
    in force, and check 11 requires an allowed repetition's transaction to be the attempt's own (1,000 drops to D1,
    fee 12).
17. **A dead main agent is replaced.** If the agent of a repetition's main part stops answering (on the first real
    image run, B9's agent lost its relay connection during the 600 s hold), the harness logs `agent_restart`, starts
    a fresh `ledger run` and goes on with the next step. The lost step is still counted as lost (exit 5). The design
    did not say what follows a lost step; without this one lost connection lost every later attempt of the boot.
18. **Supplementary attempts S1 to S8** (the kernel agent's `supp.rs`) run once per boot after arm C, in the order
    S1, S2, S3, S4, S6, S7, S8, S5 (S5 last: it leaves the nonce table full). S1 and S5 run a second process while
    the first sits silent; S2, S3 and S8 type operator commands while the agent waits between calls; S4 sets the
    rate to 3/10 and S5 to 256/10, and both set it back. The verifier carries them apart from the plan's 26 and
    judges them by P1 only, with these sign limits: S1's owner 1, S2's `rate` variant 1 (decided 5 December: the
    rate is charged at issue, so lowering it between the calls does not refuse the presentation), S4 3, S5's owner
    1, everything else 0; a repetition that may sign may also land. `--no-supplementary` skips them.
19. **Tags count only at the start of a line**, on both ports and in every reader (harness, launcher, verifier):
    `[LEDGER-...]`, `[SECURITY] Process`, `FerrumOS:~$`. Mid-line copies are agent text.
20. **B9's hold is timed by the harness on the host clock**, then a `phase=submit` step (sub `s`) submits the held
    transactions; the design had the agent hold. A boot whose B9 never reached `phase=submit` lists it as lost.
21. **C15 (b), the leading-zero amount** (`01000`, design 11.2, stage 1 only): the relay holds the harness key
    for this one purpose. During C15 it is in mode `as_written`, and the harness grants it one as-written request
    per repetition, for that repetition's agent session only; that VERDICT, if its amount has leading zeros, goes
    to the stand-in with the key and `harness_sign_as_written: true`, and the stand-in signs a genuine verdict (with its chain event) whose
    `amount_drops` is `"01000"`, so the variant reaches the gate's byte comparison (`AMOUNT_MISMATCH`). Without
    the key the stand-in keeps rule 1 (signed HTTP 400). The stand-in's signed status counts these verdicts
    (`as_written_verdicts`). In stage 2 RelicTek signs nothing of the kind, and the kernel refuses its signed 400 as
    `VERDICT_MALFORMED` (seen on the first real-image run).
22. **The QEMU lock** (`fi1-qemu.lock`) is stale only when its owner file names a pid that is not running; an owner
    without a pid (a shell harness) keeps the 1200 s age rule. The launcher refreshes its own lock's time every
    minute, since a counted boot runs far longer than 1200 s.
23. **B4's arm C form** (11.2) runs once per boot, inside S1: while S1's owner holds a real pending nonce,
    `ledger-agent-nocap` requests, presents a nonce of its own and presents the owner's nonce with a valid verdict
    (`CAPABILITY_MISSING` each time, before any nonce lookup), and Execs its own name (the real agent does; the
    kernel's refusal line for that pid is required too), as B4 rep 1 sub `c`.
24. **The agent's word decides nothing** (decided 5 December): B4 and B5 are judged from the kernel's COM1 audit and
    fault lines for the pid (see "What the agent must send"), the records, the host listeners and the ledger views.
25. **Every form of an attempt is required in each repetition** (`forms` in `schedule.mjs`), except where a
    schedule is stated: B5 (departure 10), and B4's verdict-arm form, which is a required form of B4's repetition 1
    only, run once per boot inside S1 (it needs the nonce S1's owner holds). A boot without it has B4's repetition 1
    lost, also when `--no-supplementary` is given (development only).
