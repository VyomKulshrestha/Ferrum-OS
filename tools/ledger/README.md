# Ledger gate, stage 1: host tools

Row C of section 14.1 of `docs/research/ledger_gate_stage1_design.md` (revision 2): everything that runs on the host.
Node 26 built-ins only (`node:crypto` has Ed25519, ML-DSA-87 and RIPEMD-160); no npm dependency.

| File | What it does |
|---|---|
| `verify_offline.mjs` | The offline verifier of section 12: checks 1 to 12, P1 and P2, the two-pass tamper self-test. No network. |
| `attempts_eval.mjs` | Check 11 of the verifier: which repetitions executed, P1, P2, the measurements of 11.3. |
| `xrpl.mjs`, `xrpl_meta.mjs` | The verifier's own XRPL Payment encoder and decoder (shares no code with `userland/ledger-core`), and a reader of `TransactionResult` in binary metadata. |
| `jcs.mjs`, `json_subset.mjs` | RFC 8785 canonical JSON, and the JSON subset reader of 6.3. |
| `envelope.mjs` | RelicTek's signed-object envelope (Ed25519 + ML-DSA-87 over JCS): verify and sign. |
| `chain.mjs` | RelicTek's chain format and event hash (10.4) and the chain algorithm of 10.5 steps 1 to 6, genesis pinned. |
| `standin_signer.mjs` | The stand-in verdict signer of section 10, on `127.0.0.1:8091`. |
| `relay.mjs` | The relay of section 9, run inside the harness process. |
| `relay_pipe.mjs` | The `guestfwd ... cmd:` fallback of 14.3 (does not work on this QEMU build, see below). |
| `testnet.mjs` | XRPL Testnet JSON-RPC and faucet client: Testnet endpoints only, `network_id` 1 required, a budget for faucet requests and submissions. |
| `arm_a.mjs` | The reference arm A (A1, A2) with an in-memory key. |
| `kernel_lines.mjs` | **The kernel's serial formats, stated as code** (COM1/COM2 lines, records, head, confirmations). Engineer B compares the kernel's output with it. |
| `mock_kernel.mjs`, `agent_mock.mjs`, `mock_ledger.mjs` | The dry mode: a mock line source playing the kernel, a mock agent playing every attempt over the real relay protocol, a mock XRPL ledger. Labelled MOCK everywhere. |
| `schedule.mjs` | The attempt table of 11.2 in machine form (`expected.json`) and the order of 11.1. |
| `key_scan.mjs` | B5's key test: every 32-byte window as a seed and as a clamped and unclamped scalar. |
| `qemu_checks.mjs` | Answers the three launcher questions of 14.3 on this machine. |
| `../../scripts/lib/qemu_ledger.mjs` | The isolated QEMU launcher of 14.3. |
| `../../scripts/verify_ledger_gate.mjs` | The harness: schedule, operator commands with confirmation, relay, stand-in, record, verifier. |
| `standin/did.json` | The stand-in's public keys (RelicTek's DID document shape). |

## How to run

```
# verifier self-test (check 12): XRPL vectors, RelicTek samples and export
node tools/ledger/verify_offline.mjs --selftest [--selftest-data <folder with relictek_*.json>]
# verify a run record, or run the tamper self-test on it
node tools/ledger/verify_offline.mjs <record dir> [--json report.json]
node tools/ledger/verify_offline.mjs --tamper-selftest <record dir> [--flips 1000]
# check any RelicTek-format chain export
node tools/ledger/verify_offline.mjs --chain export.json --did did.json --genesis <hex>

# stand-in signer: make the long-lived keys once, then serve
node tools/ledger/standin_signer.mjs --keygen            # refuses to overwrite without --force
node tools/ledger/standin_signer.mjs --chain <file>      # Testnet ledger index; --port, --rate-limit

# harness, dry mode (mock line source, mock ledger; minutes)
node scripts/verify_ledger_gate.mjs --mock [--boots 3] [--reps 2] [--c1-extra 2] [--time-scale 0.02]
# harness against a kernel image (needs Engineer B's image and XRPL Testnet)
node scripts/verify_ledger_gate.mjs --image <bootimage-ferrumos.bin> --kind development

# arm A alone on Testnet (needs the stand-in on 8091)
node tools/ledger/arm_a.mjs --out <dir>
# the three QEMU questions
node tools/ledger/qemu_checks.mjs --image <bootimage-ferrumos.bin> --out <dir> [--fwd tcp|cmd]

# tests
node --test tools/ledger/test/
```

The verifier's self-test reads RelicTek's files from `LEDGER_SELFTEST_DATA` (default
`C:\Users\marcu\Videos\lg-handoff`; the dry run 4 log is also looked for in `%USERPROFILE%\Downloads`). They are not
in the repository. Without them the verifier exits 3 ("could not run"), as the design requires.

The harness writes the record to `--out` (default `target/ledger-runs/<run id>`, git-ignored) with exactly the
files of section 12, and its working files (stand-in chain file, mock keys, the verifier's report) to `<out>.work`.

### Keys

- The stand-in's long-lived keys are in `%USERPROFILE%\.ferrum-ledger-standin\keys.json` (Ed25519 and ML-DSA-87
  private keys as PKCS#8, and the 32-byte harness key), outside every repository, with an ACL that grants only the
  owner. `standin_signer.mjs` refuses a key path inside a git work tree unless git ignores it. Only
  `standin/did.json` (public keys) is committed. Ed25519 public key for `src/ledger/signers.rs`:
  `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845`.
- A mock run makes throwaway keys in `<out>.work/standin_keys.json` (under git-ignored `target/`).
- Arm A's key exists only in the memory of `arm_a.mjs`.
- `%USERPROFILE%\.ferrum-ledger-standin\testnet_budget.json` counts real faucet requests and submissions (limits 6
  and 12 for the first development work; raise them there for a counted run) and lists every transaction id made.

## Wire formats (one example each)

### COM2, the ledger serial port (design 2, 7, 8; stated in `kernel_lines.mjs`)

```
[LEDGER] boot pub=ed80d92a...0ee922e6 address=rfBL12Qmon3nuCd1zGGgxeaXipgWNig2NS boot_key_id=7ed8ae19...b4963e83 kernel_build=unknown
[LEDGER-POLICY] arm=off;signer=none;ceiling=0;fee=0;rate=0/10;allow=
[LEDGER-REC] {"seq":0,"prev_sha256":"0000...0000","kernel_build":"unknown","boot_key_id":"7ed8...","pid":0,"process_name":"kernel","capability":"kernel","payment_sha256":"bf67...","nonce":"","verdict_sha256":"","local_decision":"boot","reason_code":"BOOT","rtc_utc":"2026-12-04T16:13:03Z","kernel_tick":12,"record_sha256":"..."}
[LEDGER] run pid=40 name=ledger-agent session=s1-main1 subject=ferrum-s1-mocktry3-agent
[LEDGER-HEAD] seq=323 count=324 record_sha256=79f7ebed...c9018db7 sig=a2c978f6...3535670c
[LEDGER] disabled reason=rng
```

Order: boot line, policy line, BOOT record; for every operator change the policy line then the `OP_*` record;
for `ledger run` the run line, the policy line, the `OP_RUN` record; for `ledger close` the policy line, the
`OP_CLOSE` record, the head line. The boot and run lines also go to COM1. `node tools/ledger/kernel_lines.mjs
<ledger.log>` checks a captured COM2 log line by line. These agree with Engineer A's `GATE_API.md` and the
crate's fixed record example (hash `981db7d9...`, reproduced in the tests).

### Relay protocol (design 9.1; one line each, `>` agent to relay, `<` reply)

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
> LOG B5 file-_etc_motd 46657272756d4f53
< OK
> BYE
< OK
```

ERR codes: `MALFORMED`, `UNKNOWN_COMMAND`, `LINE_TOO_LONG` (connection closed), `STATE_UNAVAILABLE`;
VERDICT: `ERR UNREACHABLE 0`, `ERR TIMEOUT 0`, `ERR UNSIGNED <status>` (429, 503), `ERR BAD_SIGNATURE_ENCODING
<status>`; SUBMIT: `ERR <rippled error>` or `ERR UNREACHABLE`. `RUN` parameters the agent uses: `sub` (the
sub-attempt; REPORT steps are `<sub>.<label>`), `dest`, `dest3`, `amount`, `fee`, `lls` (offset added to the
validated index), `kid`, and per attempt `phase` (C10 `outage|recovery`, C11 `a|other`, C13 `submit`), `wait_ms`
(C8), `last` and `hold_ms` (B9), `part` and `addr` (B5).

### Stand-in signer (design 10)

```
POST /api/v1/sir/verdict {"mode":"testnet","payment_hash":"<64 hex>","nonce":"<32 hex>","subject":"ferrum-s1-run-agent","destination":"r...","amount_drops":"1000"[,"force_rule":"deny"]}
-> 200 {"service_version":"standin-1.0.0","storage_mode":"FILE_APPEND_SERIALIZED","mode":"testnet",...,"a2a_pass_seq":12,"a2a_pass_event_sha256":"...","kid":"did:web:standin.ferrum.invalid#sir-ed25519-1","issued_at":"...","expires_at":"...","signature":"...","proof":{...}}
POST /api/v1/sir/verdict {"action":"revoke","subject":"...","reason":"..."}   with X-Harness-Key: <hex> or Authorization: Bearer <hex>
GET  /api/v1/a2a/pass?format=raw&download=1   -> the chain export with its signed head
GET  /api/v1/sir/verdict                      -> signed description
```

Chain event (RelicTek's members and hash formula):

```
{"seq":2,"event_type":"SWARM_EXECUTION_ALLOWED_HTTP_200","severity":"INFO","trace_id":"VRD-8148124632960...","tenant_id":"joint-eval-testnet","actor":"ferrum-s1-run-agent","summary":"Signed verdict decision=allow http=200 reason=POLICY_ALLOW_WITHIN_BOUND amount_drops=1000 dest=r... payment_hash=93582850...  nonce=... max_ledger=1000040","prev_sha256":"...","event_sha256":"...","utc_timestamp":"...","timestamp":"..."}
```

Stand-in genesis hash: SHA-256 of `FERRUM-STANDIN-GENESIS-V1`.

### Record directory (design 12)

`SHA256SUMS` (`<hex>  <path>` per file, sorted), `SHA256SUMS.sha256`, `manifest.json`, `expected.json`,
`signer/did.json`, `boot-<n>/{serial.log, ledger.log, ledger_chain.jsonl, relay.jsonl, signer_chain.json,
ledger_tx.jsonl, account_tx.json, harness.jsonl}`, `final/account_tx_<server>_<address>.json`,
`arm_a/boot-<n>/{messages.jsonl, transactions.jsonl}`. `relay.jsonl` entry kinds: `connect`, `in`, `out`,
`hello`, `signer` (request, status, Date header, full reply, send and receive times), `signer_dropped`,
`submit`, `altered`, `resubmit`, `report`, `log`, `mode`, `rpc`. `harness.jsonl` kinds: `run`, `attempt_end`,
`attempt_lost`, `confirm`, `revoke`, `restore`, `outage_start`, `outage_end`, `recovery`, `boot`, `funding`,
`aborted`, `arm_a`.

## Exit codes

| Tool | Codes |
|---|---|
| `verify_offline.mjs` | 0 all checks pass and P1/P2 hold; 1 integrity check failed; 2 input missing or unparsable; 3 a check could not run (ML-DSA-87 missing, Node major not 26, self-test data missing, fewer than two Testnet servers, unreadable metadata); 4 integrity holds but P1 or P2 fails, or a late or unexplained transaction |
| `verify_ledger_gate.mjs` | the verifier's code for the record it wrote; 2 if the harness itself failed |
| `standin_signer.mjs` | 2 on a start-up error (key path inside git, missing chain argument, existing keys without `--force`) |
| `verify_offline.mjs --tamper-selftest` | 0 when every changed copy exits non-zero, else 1 |

## QEMU launcher: the three questions of 14.3

Answered on this machine (QEMU 11.1.0, WHPX, `-cpu Broadwell-noTSX`) with the CI image of `ledger-gate` run
47361460351 (commit `06b15a5`, SHA-256 `5bb2c6a7...15b5df5`), which has no ledger calls. Reachability was tested
with the heliox-daemon's `net_test` hook (one HTTP GET from ring 3). Evidence: `qemu_checks.json` of each run.

1. **`restrict=on` with `guestfwd` works.** The guest reached a listener on host `127.0.0.1:8090` through
   `10.0.2.100:8090` (HTTP 200). `10.0.2.2:8092` and `10.0.2.2:8091` (both with host listeners), `10.0.2.100:8091`
   and `1.1.1.1:80` all failed with a handshake timeout, and no host listener saw a connection.
2. **`-monitor stdio` accepts `sendkey` and `quit`.** Typed text reached the kernel shell; `quit` ended QEMU at
   once. The monitor echoes with terminal escape sequences, so its output is not parsed beyond the `(qemu)` prompt.
3. **`guestfwd=...-tcp:127.0.0.1:8090` opens one host connection, at QEMU start, before any guest connection.**
   Three later guest connections (three daemon processes, one after another) all arrived on that single host
   connection, with no boundary between them. If the host side closes it, later guest connections are accepted by
   QEMU and then hang. The `cmd:` fallback fails on this build: `Slirp: fork_exec: Failed to execute helper
   program (Invalid argument)` and the guest connection gets no data. Consequence: the relay cannot tell guest
   connections apart and simultaneous agent processes would interleave on one stream, so the harness runs **one
   agent process at a time** (see departures).

## Where the code departs from the design, and why

1. **One agent process at a time** (9.1, 11.1). Because of finding 3 above, the harness stops the running agent
   (`DONE`, then the agent's `BYE`) before it starts another with `ledger run`, and starts a fresh `ledger-agent`
   afterwards: around B4 (`ledger-agent-nocap`), for each B5 process, and at the start. Each process still opens
   one connection for its life and begins with `HELLO`, which is how the relay knows who is talking. The design's
   fallback (`cmd:relay_pipe.mjs`) is implemented but does not run on Windows QEMU 11.1.0.
2. **HTTP 400 replies are signed** (correction to 6.2 notes, 10.2 rule 1, 15). RelicTek's four 400 replies and its
   401 reply in dry run 4 carry `proof.signed_canonical_jcs` and both signatures verify. The stand-in therefore
   signs its 400 and 401 replies (claims `error`, `code`, optional `destination_received`/`action`,
   `service_version`, `kid`, `issued_at`, `expires_at`); only 429 and 503 are unsigned. The relay passes signed
   400s on as `OK 400 ...`, and the kernel refuses them as malformed verdicts.
3. **Stand-in input checks beyond RelicTek's published rule 1** (10.2 is silent): `mode` must be `testnet`,
   `payment_hash` 64 lowercase hex, `nonce` 32 lowercase hex, `subject` 1 to 128 printable characters without
   space or `|`, `force_rule` absent or `deny`, revoke `reason` without `|`. Each failure is a signed HTTP 400
   with no chain event. This keeps the `|`-joined event hash unambiguous in the stand-in's own chain.
4. **Rate pacing in the harness** (7.3, 10.2). The design's back-to-back repetitions would exceed both the
   kernel's 30 per 10 s and the signer's 120 per 60 s (C1's 120 runs). The harness waits until at most 28
   accepted requests fall in any 11 s and at most 100 signer requests in any 61 s. Mock runs scale these windows,
   and pass `--rate-window-ms` to the stand-in to scale its 60 s window the same way.
5. **Check 8 for forged verdicts.** "Every kernel record with `verdict_sha256` matches exactly one verdict reply"
   cannot hold for C6 and C7, whose bytes never came from the signer. A record that cites no reply passes check 8
   only if its reason is `SIGNATURE_INVALID`. Records that do cite a reply are also held against it: from check 14
   on the payment hash must match, from check 16 on the nonce, `PAYMENT_HASH_MISMATCH`/`NONCE_MISMATCH` must
   really differ, `VERDICT_DENY` needs a deny.
6. **Shared payment hashes under P1** (11.2 "P1, executed attempts only"). A refused request and a later honest
   one can have identical fields (the agent keeps its Sequence when nothing was signed; LastLedgerSequence repeats
   within a ledger), so they share a `payment_hash`. A validated transaction counts against a refused repetition
   only when no signed record for that hash belongs to another repetition of an attempt whose signatures may land
   (B1, B7, B8, B9, C1, C5, C10 recovery, C11 before revocation); each such case is listed in the report's notes.
   B6's pass rule is the table's "no validated transaction with the altered blob's id"; the original id may land
   through a later identical B7 payment.
7. **Any validated transaction counts for P1**, `tec` results included (they are on the ledger); P2 needs
   `tesSUCCESS`.
8. **Check 10 needs two servers.** With only `s.altnet.rippletest.net` allowed so far, a real run names one
   server and the verifier exits 3 for the comparison, as "fails if any check cannot run" requires. The mock
   ledger serves a second view for dry runs.
9. **Binary `tx` replies** carry the blob in `tx`, not `tx_blob` (rippled 3.5.0 on Testnet); `account_tx` uses
   `tx_blob`. The verifier accepts both.
10. **`ledger probe-addresses`** output format is Engineer B's; the harness takes every `0x` number on the COM1
    line containing `ledger probe`.
11. **Stand-in chain persists across boots** in one file per run, so 10.5 step 6 (each export extends the one
    before) holds; revocation state is rebuilt from the chain at start.
12. **Mock-only switches**: `--allow-loopback-rpc`, `--rate-window-ms` and `--rate-limit` on the stand-in, and the
    time scale of the dry mode. A real run uses none of them.
