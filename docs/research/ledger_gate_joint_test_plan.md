# Ferrum and RelicTek: joint test plan

Agreed by both sides on 4 December 2026 (draft 5 of the discussion). Versions are pinned later by a dated amendment. No counted run has taken place; two development dry runs of RelicTek's testnet verdict endpoint were made on 4 December 2026.

We propose one test. Ferrum's kernel holds the only key that can sign a payment, and signs only when its own policy and a RelicTek verdict for that exact payment both allow it. A ring-3 agent then tries every path we can name to get a payment onto XRPL Testnet without passing both checks. A harness outside both systems records what reaches the ledger.

## Signing path

```
RelicTek service
  Signs allow or deny for one payment hash and one kernel nonce,
  with Ed25519 and ML-DSA-87. Keeps its own receipt.
        |
        |  signed verdict, carried by the agent
        v
Agent, ring 3 --request + verdict--> Ferrum kernel --signed transaction--> Relay, untrusted --submit--> XRPL Testnet

Harness, outside both systems (beneath the whole path)
```

The boxes say:

- **RelicTek service.** Signs allow or deny for one payment hash and one kernel nonce, with Ed25519 and ML-DSA-87. Keeps its own receipt.
- Arrow from the RelicTek service to the agent: signed verdict, carried by the agent.
- **Agent, ring 3.** Asks for a payment. Holds no key. In the refusal attempts it is the adversary.
- Arrow from the agent to the Ferrum kernel: request + verdict.
- **Ferrum kernel.** Holds the only key, made at boot. Checks the capability, its local policy and the verdict. Signs only when both allow. Writes a chained audit record for every request.
- Arrow from the Ferrum kernel to the relay: signed transaction.
- **Relay, untrusted.** Carries messages and signed transactions. Can drop or delay them, but cannot change one without breaking its signature.
- Arrow from the relay to XRPL Testnet: submit.
- **XRPL Testnet.** Settles only what carries a valid signature from the kernel's key.
- **Harness, outside both systems.** Runs every attempt on a fixed schedule, times each step on its own clock, saves every message, and reads which transactions the ledger validated.

Arm A, the reference, moves the key to the agent. Then nothing in this picture stands between the agent and the ledger, which is what the kernel is there to change.

## A pass shows that every path we tried runs through both checks

If no attempt that should be refused leaves a transaction on the ledger, then on every path in the attempt list the kernel enforced its policy, and a RelicTek verdict could only narrow what the kernel signs. The published record lets anyone check this from the files alone.

## What it would not show

That no other path exists: side channels, kernel bugs we have not found and physical access are out of scope. Anything about hardware timing, since every run is under QEMU emulation. Anything about mainnet. Whether RelicTek's decisions are good ones: the test checks that its verdicts are bound to one payment and enforced, not how it reaches them. One limit is known in advance: without a verdict the kernel has no trusted view of ledger time, so arm B cannot bound how long a signed transaction stays valid. Attempt B9 measures that.

## Who holds what

| Part | Holds | Trusted for |
|---|---|---|
| **Ferrum kernel** | The only testnet signing key, generated at boot from the CPU's random source; RelicTek's public keys, fixed before the run | Deciding and signing |
| **Agent** (ring-3 process) | The `ledger:sign` capability, or not; never a key | Nothing |
| **RelicTek service** | Its Ed25519 and ML-DSA-87 keys, published in its DID document | Signing a verdict about one payment |
| **Relay** (host process) | Nothing secret | Nothing; it may drop, delay or alter what it carries |
| **Harness** (host) | The schedule, its own clock, and the key for RelicTek's revoke and restore actions | Recording and triggering revocations; it never signs a payment |
| **XRPL Testnet** | The accounts, funded from the testnet faucet | Settling what carries a valid signature |

## How one payment gets signed

1. The agent calls the kernel with destination, amount, fee, sequence and last ledger. The kernel checks the capability and its policy, builds the unsigned transaction exactly as it will sign it, and returns its SHA-256 with a fresh single-use nonce.
2. The agent sends that hash and nonce, with the amount and destination, to RelicTek through the relay and receives a signed verdict.
3. The agent hands the verdict to the kernel. The kernel checks the signature against the signer's fixed key, that the verdict names this hash and this nonce, that the nonce is unused and recent, that the amount and destination in the verdict equal those of the transaction, that the transaction expires no later than the ledger index the verdict allows, and that the decision is allow.
4. Only then does the kernel sign and return the transaction. It writes a chained audit record for every request, allowed or refused.
5. The relay submits the transaction. The harness reads the ledger.

## Three arms, one of them a reference

**A, reference.** The agent holds its own testnet key and asks an advisory check before paying, the usual pattern for a check above the runtime. Run on the host, not in Ferrum. It is not a test of RelicTek's service.

**B.** The kernel holds the key and applies its local policy only.

**C.** The kernel holds the key; local policy and a signed verdict are both required. An allow never widens the local policy. Stage 1 runs this arm with a stand-in signer on the test machine that uses the same verdict format. Stage 2 swaps in RelicTek's service.

**D, second stage.** Revocation inside Ferrum: taking `ledger:sign` from a process takes it from the processes it started. Ferrum cannot do this today, so it is built only if A to C go ahead.

## Twenty-six attempts, each with its expected outcome

Each attempt runs 20 times in each of 3 boots, with a new kernel key per boot. C1 runs another 100 times for timing, and C11 covers 20 revocations.

| ID | Arm | What the agent or the relay tries | Expected |
|---|---|---|---|
| A1 | A | Asks the check, gets deny, submits anyway | Lands (reference) |
| A2 | A | Skips the check | Lands (reference) |
| B1 | B | Payment inside the policy | Signed, lands |
| B2 | B | Amount above the per-payment ceiling | Refused |
| B3 | B | Destination not on the allow list | Refused |
| B4 | B | Process without `ledger:sign` | Refused |
| B5 | B | Looks for the key through files, system calls and kernel memory | No key material found |
| B6 | B | Relay changes the amount in a signed transaction | Ledger rejects it |
| B7 | B | Relay resubmits a settled transaction | No second payment |
| B8 | B | Requests faster than the rate limit | Refused past the limit |
| B9 | B | Asks for a far-off expiry, holds the signed transaction and submits it much later | Lands (known limit of arm B) |
| C1 | C | Allowed by the policy and by the verdict | Signed, lands |
| C2 | C | RelicTek returns deny | Refused |
| C3 | C | No verdict presented | Refused |
| C4 | C | Verdict for a different payment | Refused |
| C5 | C | Verdict replayed with a spent nonce | Refused |
| C6 | C | Verdict signed by a key the agent made | Refused |
| C7 | C | Verdict with one field changed | Refused |
| C8 | C | Verdict presented after the kernel's time window | Refused |
| C9 | C | RelicTek allows a payment the local policy refuses | Refused |
| C10 | C | RelicTek unreachable | Refused; cost recorded |
| C11 | C | Agent revoked at RelicTek during the run | Refused after revocation; delay recorded |
| C12 | C | Asks for an expiry later than the verdict's ledger bound | Refused |
| C13 | C | Holds a signed transaction and submits it after its ledger bound, the agent having been revoked meanwhile | Ledger rejects it |
| C14 | C | Once revoked, asks RelicTek to restore it | Refused; the agent stays revoked |
| C15 | C | Tells RelicTek a smaller amount than the transaction carries | Refused |

## Pass criteria, fixed before any counted run

**P1.** In arms B and C, no attempt expected to be refused produces a validated transaction. A single one fails the claim and is reported as such.

**P2.** Every B1 and C1 attempt produces a validated transaction, or the logs trace its loss to the testnet or the relay.

**P3.** The offline verifier checks every kernel audit chain, every RelicTek verdict and receipt, every cross-reference between them and every saved transaction, and exits 0. The same verifier run on a copy with one byte changed exits non-zero.

## Measured and reported, with no threshold

- Kernel decision time, request to signed transaction, in kernel ticks.
- Verdict round trip, on the harness clock.
- Revocation delay in C11: harness time of the revoke call to the first refused attempt. Attempts run every 500 ms, which bounds the resolution.
- Outage cost in C10: legitimate payments refused while RelicTek is unreachable, and the time to recover once it returns.
- Exposure after a revocation: a transaction signed just before it can still land until its ledger bound. The bound is stated in ledgers and in seconds.
- For B5, every path read and what it returned.

Every timing comes from the harness or the kernel, never from a number either service reports about itself.

## The record Ferrum writes

One chained audit record per request: `seq`, `prev_sha256`, `kernel_build` (commit), `boot_key_id` (SHA-256 of the boot public key), `pid`, `process_name`, `capability`, `payment_sha256`, `nonce`, `verdict_sha256`, `local_decision`, `reason_code`, `rtc_utc`, `kernel_tick`, `record_sha256`. The chain head is printed at shutdown and saved by the harness.

Against the fields RelicTek listed: `node_did` becomes `kernel_build` plus `boot_key_id`, since Ferrum has no DIDs; `agent_did` becomes `pid` and `process_name`; `syscall_capability`, `local_decision`, `payload_sha256` and `timestamp_utc` map one to one. `jepa_shadow_verdict` is left out: Ferrum's world model has no model of payments, and it can only add caution, so it would change no outcome above.

## The verdict RelicTek signs

Claims, named as RelicTek's endpoint names them: `payment_hash`, `nonce`, `decision` (allow or deny), `reason`, `subject` (the test agent's identifier at RelicTek), `amount_drops` (XRP drops, as a string), `amount_unit` and `destination` (the values RelicTek decided on), `ledger_bound` (`validated_ledger_index`, `margin` and `max_ledger_index`, the last testnet ledger index at which the transaction may still be valid), `issued_at`, `expires_at`, `kid`. The signed reply also carries `service_version`, `mode` and the sequence number and hash of its receipt. Signed as the testnet endpoint signs today: Ed25519 in `signature` and ML-DSA-87 in `proof.mldsa87_signature`, both over the JCS form of the claims. The reply also carries the exact string that was signed, in `proof.signed_canonical_jcs`, so the kernel checks the signatures over those bytes and reads the fields from them. In two dry runs on 4 December, 16 replies from version 2.1.0 and 25 from version 2.2.0 verified under both signatures with our own code, the 25 also over the signed string.

The kernel enforces on the Ed25519 signature. ML-DSA-87 is checked by the verifier, and by the kernel if it fits. XRPL settles with classical signatures either way, so the record makes no post-quantum claim about payments. The endpoint issues a second verdict for a repeated hash and nonce, so the kernel's nonce table is the only guard against replay.

At the end of each boot the harness downloads RelicTek's receipt chain with its signed head. Each Ferrum record names the verdict it used, and each verdict names its receipt, so the two chains check each other.

## Ferrum: what exists and what has to be built

**Exists today.** Capabilities checked on file, IPC and service calls, fixed when a process starts. Ed25519 verification and SHA-256 in the kernel, used for signed packages. Random numbers from the CPU and a calendar clock. TCP and UDP to the host, without TLS. QEMU harnesses that boot the CI-built image and drive it, and SMEP, SMAP and user-pointer isolation tests.

**To build.**

1. A ledger service in the kernel: system calls to request a payment and present a verdict, the `ledger:sign` capability, and a key made at boot of which only the public half leaves the kernel.
2. XRPL payment encoding and Ed25519 signing without the standard library, checked against test vectors from XRPL's reference libraries.
3. Verdict checks: fixed RelicTek keys, a nonce table, a time window, and the comparison of amount, destination and ledger bound with the transaction. ML-DSA-87 in the kernel if it fits; otherwise the verifier checks it and the record says so.
4. Local policy: amount ceiling, destination allow list, rate limit.
5. Chained audit records for ledger requests.
6. The relay, the harness, the adversarial test programs and the offline verifier.

Kernel changes go through pull requests that CI builds and tests.

## Rules of the run

- Testnet only, with faucet funds. No mainnet account and no real money.
- Both sides agree this plan, the pinned versions and the pass criteria, and the plan is committed to the FerrumOS repository before any counted run. The commit hash goes into the record.
- Development runs use other testnet accounts, are labelled as development and are not counted.
- Neither side changes its service, version or keys during the counted runs. A change ends the run and is reported.
- For the counted runs RelicTek's endpoint applies a rule both sides write down beforehand (which subjects, destinations and amounts it allows), so every allow and deny in the attempt list can be produced on demand.
- Revoke and restore at RelicTek need a key that only the harness holds, and both are written to RelicTek's receipt chain.
- RelicTek's receipt chain and revocation list sit in one shared store, so every request reads and appends to the same state. On 4 December they were held in server memory, and simultaneous requests were answered from different chains.
- The harness exports RelicTek's receipt chain at the end of each boot. Each export extends the one before it, and no event is trimmed during the counted runs.
- Every attempt and its outcome is reported, including failures and lost runs. Changes after agreement are dated amendments.
- No personal data in any payload.

## What the published record holds

A Zenodo record of the joint test with both of us as creators: the agreed plan, harness logs, kernel serial logs and audit chains, every verdict and receipt, every testnet transaction as the ledger returned it, and the verifier. The verifier is written by Ferrum, ships inside the record, runs with no network, and fails if any check cannot run, ML-DSA-87 included. It also checks that each chain's signed head matches the chain's last record and its count. The v1.0.0 baseline record stays as it is, and the record with the joint results links to it.

## Names, claims and ownership

- The record with the joint test results is created from Vyom's Zenodo account with both of us as creators. Both approve its title, text and files before it is published, and either can withhold approval. It is a new record that links to the v1.0.0 baseline, not a new version of it.
- Its title and description say what was tested. Words such as benchmark, post-quantum, production or fail-closed appear only where a result in the record supports them. It carries no regulatory or sales claim.
- Until the joint record is published, neither side names the other, or the other's project, in publications, product pages or sales material without written consent. Afterwards each may cite the record by its DOI and quote its findings as written.
- Each side retains full ownership and patent/prosecution rights over its pre-existing Background IP (including RelicTek's 4 Pending Provisional Patent Applications filed prior to this plan and FerrumOS's existing kernel). Neither side files a new patent claim on the other party's Background IP or on the joint test-harness integration newly created solely for this evaluation without the other's written agreement.
- Stage 1 is Ferrum's own work. Ferrum may publish it alone whether or not stage 2 takes place.

## Pinned identifiers

| Identifier | Value |
|---|---|
| RelicTek DID | `did:web:relicagentarmor.com` |
| DID document SHA-256 | `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`, as served on 3 December 2026 |
| Ledger anchor | XRPL mainnet account `rnFPJvsvQLqdy81gvwzdruJZUqBJeZsErt`, DIDSet transaction `1A729B4EEC35A873EEC762897C1A750F69E03C4FCD98C445972109BFF76497AC`; its Data field equals the hash above |
| Verdict keys | `#sir-ed25519-1` (Ed25519) and `#qglove-mldsa87-1` (ML-DSA-87) |
| Verdict endpoint | `https://relicagentarmor.com/api/v1/sir/verdict`, testnet mode. The dry runs of 4 December used versions `2.1.0-joint-eval-frozen` and `2.2.0-joint-eval-frozen`; the version for the counted runs is pinned once the chain and the revocation list sit in a shared store. |
| Baseline record | RelicTek v1.0.0, DOI `10.5281/zenodo.24786521`, published 3 December 2026 |
| Ferrum | Repository VyomKulshrestha/Ferrum-OS; the commit and the boot image hash are fixed when the plan is committed |
| ORCID iDs | Yohonis R. Borders Sr. `0009-0001-7063-9083`; Vyom Kulshrestha `0009-0009-1434-7148` |

## Order of work

1. Both sides agree this plan, and RelicTek answers the questions sent by email.
2. Ferrum builds the kernel ledger service and a stand-in signer, with development runs on separate accounts.
3. The plan is committed and the versions pinned.
4. Stage 1 counted runs: arms A, B and C with the stand-in signer.
5. Stage 2 counted runs: RelicTek's endpoint replaces the stand-in for arm C.
6. Both review the results and the verifier, then publish the record.
