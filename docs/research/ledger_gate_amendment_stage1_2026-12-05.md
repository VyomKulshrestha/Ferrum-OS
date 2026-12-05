# Ferrum and RelicTek joint test plan: dated amendment for stage 1

This amendment is final as committed. It must be pushed before the first counted boot.

## 1. What this is

This is the dated amendment that the joint test plan refers to ("Versions are pinned later by a dated amendment"). It
is dated 5 December 2026. It covers stage 1 only: arms A, B and C with Ferrum's kernel and the local stand-in signer.
RelicTek's service is not called in stage 1. The amendment for stage 2 will be agreed with RelicTek separately.
RelicTek receives this amendment for information. It does not change the text of the plan
(`docs/research/ledger_gate_joint_test_plan.md`); it fixes the pins and the readings of the plan for the stage 1
counted run. The design it rests on is `docs/research/ledger_gate_stage1_design.md`, revision 3.2.

## 2. Pins

| Item | Value |
|---|---|
| Kernel commit | `b48d244e9df0d413096600823f323ff82d259e5d` (branch `lg/kernel`, the process-limit fix; CI run 47492549188; the kernel does not change until the counted run is done) |
| Boot image SHA-256 | `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` (artifact `bootimage-ferrumos` of CI run 47492549188, file `bootimage-ferrumos.bin`, 8,012,800 bytes) |
| Commit of the host tools and the verifier | `432165021b6df2cface2a3b819646aa021476158` (branch `lg/host`) |
| SHA-256 of `tools/ledger/pins.json` | `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483` (equal to `PINNED_PINS_SHA256` in `tools/ledger/verify_offline.mjs` at the pinned commit) |
| Stand-in signer, Ed25519 public key | `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845`, kid `did:web:standin.ferrum.invalid#sir-ed25519-1` |
| Stand-in signer, ML-DSA-87 public key | As committed in `tools/ledger/standin/did.json` (`#qglove-mldsa87-1`) at the pinned host-tools commit |
| Stand-in chain genesis hash | SHA-256 of the UTF-8 text `FERRUM-STANDIN-GENESIS-V1`; the genesis entry's `event_sha256` and the signed head's `genesis_sha256` must both equal it |
| Ledger servers | `https://s.altnet.rippletest.net:51234/` (read and submit) and `https://testnet.honeycluster.io/` (read only), both XRPL Testnet, network id 1 |
| Emulator | QEMU 11.1.0 under WHPX, CPU model `Broadwell-noTSX`, as the harness records them for each boot; a boot that falls back to another accelerator or CPU model says so in its record |

## 3. Readings fixed for the run

1. **Counts.** The run has three boots. Each boot runs every attempt's 20 repetitions and C1's additional 100 timing
   runs. C11's 20 repetitions in each boot are 20 revocations, each followed by a restore by the harness.
2. **B5.** In the first repetition of each boot B5 runs in full: the file-system walk, the system-call sweep, all 31
   memory-probe targets each in a fresh process, the network probes, the port-forging step in a fresh process, and the
   tag printing. In repetitions 2 to 20 it runs the walk, the sweep, the network probes and the tag printing, and one
   memory probe in a fresh process at the address of the stored secret; the port-forging step runs once per boot.
3. **Payment hashes starting `0000`.** The stand-in applies RelicTek's published rule 4, which denies a payment hash
   starting with `0000`. An honest attempt whose kernel-issued payment hash starts with `0000` is withdrawn by the
   agent before any verdict is requested and re-requested with a LastLedgerSequence one lower; such re-rolls are
   reported and are not failures under P2.
4. **LastLedgerSequence.** Honest attempts ask for the validated ledger index seen by the relay plus 10.
5. **Subjects.** The agent's subject is `ferrum-s1-<run id>-agent`; C11's other-subject forms are that subject with
   `-other` appended, with its last character removed, and with an upper-case first letter.
6. **Kernel decision time.** It is reported as the in-handler time in TSC cycles of the emulated CPU for each signing
   call, and as request-to-signature latency in kernel ticks between the two system calls of arm C, which includes
   the relay and signer round trip.
7. **C10.** The relay drops every verdict request for 30 s of host time; this stands for "RelicTek unreachable".
8. **Judging.** A repetition is executed when the kernel chain holds records it caused. Any signature in a repetition
   expected to be refused is a P1 failure whether or not it landed. A repetition without records is reported as not
   executed and as lost, never as a pass. Every form the design lists for an attempt is required in each
   repetition, except where this amendment states a schedule: B5 (reading 2) and B4's verdict-arm form, which runs
   once per boot with S1. Unscheduled and duplicate repetitions are failures. Every signed record needs the agent's submission of
   a transaction signed by the boot key with its payment hash; otherwise it is a P1 failure. Values the agent reports
   decide nothing.
9. **Kernel evidence for B4 and B5.** B4 and B5 are evidenced by kernel audit and fault lines on the first serial
   port, matched as whole lines with the process id. They show that each attempt ran and was stopped; B5's security
   outcome is decided by P1 and the key scan.
10. **Supplementary and strengthened attempts.** Each boot also runs S1 to S8: cross-process nonce use; policy change
    between the two calls; arm or signer switch with nonces pending; the rate limit in the verdict arm; nonce-table
    pressure; argument edges on calls 68 to 70; heap pressure; timed tag printing. They are reported separately, do
    not count toward the plan's repetition numbers, and any signature or landed payment outside what each allows is a
    P1 failure. The strengthened forms of B4, B5, C9 and C15 in the design's section 11 are judged by the same rule.
11. **Ledger servers.** Ledger histories come from both servers in section 2, which must agree; a disagreement or a
    server error fails the record's ledger check. The verifier can re-check the histories online against both
    servers.
12. **Time.** Windows the kernel measures in ticks (the 60 s nonce window, the 10 s rate window) are in guest time,
    which under WHPX runs slow against the host clock by a varying factor (0.67 to 0.69 guest ticks per host
    millisecond in the integration boots); each run measures and reports the drift. B9's 600 s hold is timed on the
    host clock.
13. **Rate.** The kernel charges its rate when it issues a nonce or signs in arm B. A rate lowered between the two
    calls of arm C does not refuse the presentation; a lowered ceiling, fee ceiling or allow list does. The operator's
    stop for pending payments is `ledger arm off` or `ledger close`.
14. **One agent process at a time.** The agent processes of a boot run one at a time, because QEMU's guest forwarding
    carries all guest connections on one host connection.
15. **Signed error replies.** The stand-in signs its HTTP 400 and 401 replies, as RelicTek's service does; the relay
    passes them on and the kernel refuses them as malformed verdicts. Only HTTP 429 and 503 replies are unsigned.
16. **The signer across boots.** The stand-in's counters and chain run without a gap across the three boots of the
    run.
17. **Exactly three boots, and the end of the run.** A counted record has exactly three boots, numbered without
    gaps. After the last boot the harness stores the stand-in's signed status as the run's end status; the last
    boot's end status and the final chain export must equal it.
18. **Public run journal.** Before and after each counted boot one line is pushed to the file
    `docs/research/ledger_gate_stage1_run_journal.md` on branch `run-journal/stage1`: boot number, time, run id, this
    amendment's commit, the image hash, and from the second boot on the previous boot's kernel chain head and the
    signer's event count. An aborted boot is journaled as aborted, a replacement boot gets the next number, and
    nothing is removed from the journal.
19. **Expired transactions.** A transaction that a server answers as not validated after that server has passed its
    LastLedgerSequence is taken as not landed, under the same rule that both servers must agree.
20. **S5.** The owner of the pending nonce in S5 holds it for 30 s of guest time before presenting.
21. **Verifier after the run.** The kernel, the agent and the harness do not change between this amendment and the
    end of the run. The verifier may be made stricter after the run (first: the online check that every payment the
    destination accounts received in the run's ledger range comes from an account in the record); every such change
    is listed with the published result, and a change that would turn a failure into a pass is not allowed.

## 4. What stage 1 shows and does not show

The verdict signer in stage 1 is the owner's own stand-in, and the owner also runs the kernel and the harness. The
stage 1 record is therefore the owner's attestation, and its header says so.

A third party can check without trusting the owner:

- what reached the public ledger, through the verifier's online re-check against both servers;
- the kernel chain's record hashes and the boot key's signatures on each chain head;
- the code at the pinned commits, and the boot image against its pinned hash;
- the run journal's commits on GitHub.

Stage 1 makes no claim about RelicTek's service and no post-quantum claim. Its stated limits are:

- anyone at the guest's console can become root, so the kernel shell is the operator's by assumption;
- the evidence for B4 and B5 is kernel lines on the first serial port, not records in the chain;
- some memory is not wiped after signing (registers, stack above the wiping function, freed heap), as the design
  lists;
- the evidence that the attempts can fail is the weakened-kernel table of the design's section 11.5: builds with one
  check removed, never committed, in which the matching attempt obtained a signature, a landed payment or a forged
  line;
- the owner could present a prefix of the boots that were run; the public run journal and the destination accounts'
  public history bound this;
- host ports 80 and 445 are held by Windows on the test machine, so B5's network part cannot watch those two ports,
  and the record says so.

## 5. Procedure

1. This amendment and `tools/ledger/pins.json` are committed and pushed before the first counted boot. The run
   engineer starts the first boot only after this amendment is pushed.
2. The journal branch `run-journal/stage1` is created from this amendment's commit.
3. The run's record names the commit of this amendment.
4. A boot that aborts is reported as aborted, with the attempts it did not run. It is never rerun silently; a
   replacement boot is reported beside it and journaled under the next number.
