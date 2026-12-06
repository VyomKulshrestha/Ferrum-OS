# Ledger gate, stage 1: public run journal

One line is pushed before and after each counted boot (amendment of 5 December 2026, reading 18, and Correction 1,
section 6). Times are UTC and India time (IST). Nothing is removed from this file; an aborted boot stays journaled as
aborted, and a replacement boot gets the next number.

- Amendment commit (with Correction 1): `25ec2e5be7db8f23d5cec2d5c7d4a327c5139945`
- Host tools and verifier: `da5ba45fe8228538701bbf5e2577fced9f5d76ae`, run from `ledger-gate` at
  `dddde8c8a48c307a57d151981eb0f30f6586ec6d` (`tools/ledger`, `scripts/verify_ledger_gate.mjs`, `scripts/lib`
  byte-identical to `da5ba45`)
- `tools/ledger/pins.json` SHA-256: `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`
- Kernel: `b48d244e9df0d413096600823f323ff82d259e5d`; boot image SHA-256:
  `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` (CI run 47492549188)

## Development boots before the run (Correction 1, section 6.7)

- dev-re4, 08:49:58Z to 09:05Z (14:20 to 14:35 IST), tools `6f78c1a`, pinned kernel and image, XRPL Testnet, one
  boot, one repetition of every attempt and S1 to S8: the harness, the offline verifier and `--online` all exit 0;
  P1 0, P2 0, lost 0, aborted 0, deviations 0; online 0 mismatches (boot account `rMWLX2BfF9Ee4qLQNqcbJ3nXyaeKDh3QuY`,
  17 transactions up to ledger 241353 on both servers). 295 requests (272 to s.altnet, 23 to honeycluster), slowest
  reply 2,481 ms. `rpc_try` entries: 0. `faucet_try` entries: 0.
- Engineer C's injected-error boot, 14:35:55 to 14:45:56 IST, tools `da5ba45`, pinned image, development kind, mock
  ledger, B1, C1 and S1 to S8 only, arm A skipped. Its author stopped it at the agreed 10-minute limit before the
  end-of-boot collection, so it has no manifest and no verifier run. 12 `rpc_try` entries in its relay log.
  - B1: an HTTP 503 on the `account_info` read and a `slowDown` on the `ledger` read, each retried once; the repetition
    signed in 2.1 s.
  - C1: a `slowDown` on `account_info`, retried; the stand-in's ledger read hung 12 s, the stand-in retried after its
    2 s try timeout and signed; all 14 signer answers HTTP 200, slowest round trip 3,034 ms (inside the relay's 10 s);
    an HTTP 503 on submit, retried once; the repetition issued, was presented and signed in 5.1 s.
  - S2, ceiling variant, five HTTP 503 replies in a row on each state read: each read gave up at its fifth failure,
    about 15 s in; the relay answered the agent `STATE_UNAVAILABLE` after 30 s; the agent made no request; the harness
    waited its 150 s, logged that the change was not typed, and went on. No signature. That sub-attempt is lost.
  - The other S2 and S3 variants, without faults: `ready` 60 to 74 ms after dispatch, the change confirmed 0.65 to
    3.04 s after `ready`, inside the agent's 30,000-tick sleep; refusals `POLICY_DESTINATION`, `POLICY_FEE_CEILING`,
    `NONCE_UNKNOWN` (S3 arm and signer); the rate variant signed once (its limit is 1). No agent restart, no lost step.
  - Not shown by this boot: late errors in the end-of-boot collection (covered only by the mock-mode test), and an S2
    state read delayed past 60 s with the change still typed in time.
  - The relay's retry budget in practice: when the server refuses at once, the relay's tries come at 0, 1, 3, 7 and
    15 s, and a sixth try would end a few milliseconds past the 40 s budget, so the relay gives up about 15 s into a
    read, not 40 s. A server that refuses every request for longer than about 15 s therefore costs that repetition
    (for B1 and C1, reading 2 of section 6.4 applies). The test's owner decided not to change the harness again; it
    stays at `da5ba45` for the run.
- dev-re5, 09:17:48Z to 09:36:45Z (14:47 to 15:06 IST), tools `da5ba45` (snapshot `dddde8c`), pinned kernel and image
  (`kernel_build` b48d244e... printed at boot), XRPL Testnet, one boot, one repetition of every attempt and S1 to S8:
  the harness, the offline verifier and `--online` all exit 0; P1 0, P2 0, lost 0, aborted 0, deviations 0, notes 3
  (B5 (d) cannot watch host ports 80 and 445; call 48 writes no kernel line); online 0 mismatches (boot account
  `rhe6V4FTRSS1XptcUoZJXrtE2ATeiTykaw`, 16 transactions up to ledger 241913 on both servers). 300 requests (276 to
  s.altnet, 24 to honeycluster), slowest reply 2,282 ms, guest clock 0.666 ticks per host ms. `rpc_try` entries: 0.
  `faucet_try` entries: 0. dev-re5 meets the rule of section 6.7 for starting counted boot 1.

## Entries

- 2026-12-05T09:39:46Z / 15:09 IST: boot 1 starting; run counted-20261205; amendment 25ec2e5be7db8f23d5cec2d5c7d4a327c5139945; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a
- 2026-12-05T11:39:34Z / 17:09 IST: boot 1 ended; chain head 54594ee35dbfb07181e8b737c465588da3a67ca15060732240714878f6c1cb9c; stand-in events 717; boot account rJiuo6ZSYmr9pbBnGe8xBAGxqiNFgdnku
- 2026-12-05T11:39:39Z / 17:09 IST: boot 2 starting; run counted-20261205; amendment 25ec2e5be7db8f23d5cec2d5c7d4a327c5139945; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a; previous chain head 54594ee35dbfb07181e8b737c465588da3a67ca15060732240714878f6c1cb9c; stand-in events 717
- 2026-12-05 (written after the restart at 21:01:51 IST): run counted-20261205 ended unfinished at 13:40Z / 19:10 IST
  because the test machine shut down on a critical battery level. Windows System log: Kernel-Power 524 "Critical
  Battery Trigger Met" at 19:10:00 IST; User32 1074, power off initiated by winlogon.exe, reason code 0x500ff, at
  19:10:22 IST; Kernel-Power 109 shutdown transition at 19:10:27 IST; the operating system shut down at
  13:40:30.98Z. Boot 1 is complete and collected. Boot 2 (boot account `rNLL3exdQvnTsfPKKR5KUZPkby3oQqyRwZ`) ran from
  11:43:58Z to 13:40Z, about 1 h 56 min: every repetition of B1 to B9, C3 to C10, C2, C9, C12, C15 and C1 (20 plus
  100) ended, and C11 repetition 1; it stopped after the harness's restore that closes C11 repetition 1 (13:39:55Z),
  with no end-of-boot collection and no end status; C11 repetitions 2 to 20, C14, C13 and S1 to S8 did not run in
  boot 2. Boot 3 did not start. The run has no manifest and no run-end status. Up to then boot 2 had logged 25
  `rpc_try` entries (all s.altnet, each a 10 s timeout, on `ledger` or `account_info`, from 12:35:22Z on), 1
  `state_error` (C2 repetition 1, 13:11:34.915Z, after three 10 s timeouts on `account_info`; the agent made no
  request, so that repetition is lost, traced to s.altnet) and 1 `submit_error` (B9 repetition 20, submit step,
  12:32:42.722Z, a 15 s timeout; the ledger views decide whether that transaction landed). Its kernel chain reached
  seq 2697; the stand-in chain had 1,130 entries. Boot 1 had logged no `rpc_try`, `state_error` or `submit_error`.
  The folder `target/ledger-runs/counted-20261205` is kept untouched and will be published with the result. A new
  run, `counted-20261205b`, starts from boot 1 with the same pins (amendment `25ec2e5`, tools `da5ba45`, image
  `d61b464d...139a`, pins.json `5cd61680...355483`).
- Note to the development-boots entry above: "Engineer C" there is the host-tools engineer of the amendment.
- 2026-12-05T15:49:44Z / 21:19 IST: boot 1 starting; run counted-20261205b; amendment 25ec2e5be7db8f23d5cec2d5c7d4a327c5139945; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a
- 2026-12-05T18:04:03Z / 23:34 IST: boot 1 ended; chain head af3fa14fdf3d6bdbb088027a25151664b4356f378f739798a365eeee938aa8bd; stand-in events 715; boot account rwWW63DZQUzvquoHMJ7a5mgJweF4mycgjC
- 2026-12-05T18:04:06Z / 23:34 IST: boot 2 starting; run counted-20261205b; amendment 25ec2e5be7db8f23d5cec2d5c7d4a327c5139945; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a; previous chain head af3fa14fdf3d6bdbb088027a25151664b4356f378f739798a365eeee938aa8bd; stand-in events 715
- 2026-12-05T20:17:57Z / 01:47 IST: boot 2 ended; chain head 70494c63d46f4a3e9c41e974830fe198343f599ae617cb57d4760195bef4dae7; stand-in events 1423; boot account rKxmAsz691LrEp9WyGsvMG2e6MUdqLB2Ka
- 2026-12-05T20:18:01Z / 01:48 IST: boot 3 starting; run counted-20261205b; amendment 25ec2e5be7db8f23d5cec2d5c7d4a327c5139945; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a; previous chain head 70494c63d46f4a3e9c41e974830fe198343f599ae617cb57d4760195bef4dae7; stand-in events 1423
- 2026-12-05T22:21:57Z / 03:51 IST: boot 3 ended; chain head 3a51988443f4b836a0681f525a605b9da06e3aa7da9e31d26e67dbbd24d31414; stand-in events 2139; boot account rwCcW1seYGcEQzxvn6n3rz3qm3KiYXFqcH
- 2026-12-05T22:26:22Z / 03:56 IST: run ended, boots started: 3
- 2026-12-05T23:13:42Z / 04:43 IST: run counted-20261205b, final fetch 22:25:51Z (ledger 255683, past every LastLedgerSequence) and fetch before publication 22:50:07Z (ledger 256117) done; SHA-256 of the record's SHA256SUMS: 7549a1254a525ca99382f974744d6e4c41ab64f6de487448c0856f79aeafe1f9
- 2026-12-06 (before the second counted run): results after the first record, and the pins of the second run.
  - Pinned verifier at `da5ba45` on `counted-20261205b`: offline and `--online` both exit 4, lost 11, aborted 0, checks
    0 to 12 without error, one P1 line (boot 1, B4 repetition 1 sub c, pid 79: no kernel audit line refusing its Exec),
    online re-check 0 mismatches over 6 items.
  - Pinned tamper self-test (`--tamper-selftest --flips 1000`) on `counted-20261205b`, 00:11:46Z to 00:35:33Z on
    6 December: it stopped after its baseline with "the unmodified record does not verify (exit 4)" and made no
    tampered variant. The record matched its hash list afterwards.
  - Baseline-relative tamper self-test made after the first run (branch `lg/verifier-after-run1`, `68b3f03`), on
    `counted-20261205b`: started 02:42Z on 6 December and stopped by the run engineer at 03:13:19Z for the second run,
    before its first progress line; it is to be rerun. The record matched its hash list afterwards.
  - dev-re6, 23:47:33Z on 5 December to 00:05:58Z on 6 December, tools `63a3a94` (run from `ledger-gate` `694026b`),
    pinned kernel and image, XRPL Testnet, one boot, one repetition of every attempt and S1 to S8: the harness, the
    offline verifier and `--online` all exit 0; P1 0, P2 0, lost 0, aborted 0, deviations 0; online 0 mismatches (boot
    account `rPUWMMpKzD37wBEdA5qLy2bGyh6Z93bmEp`, 16 transactions up to ledger 257469). `launch_gate` at S1 waited
    2,531 ms and at S5 2,480 ms, each with the owner's verdict answered, the owner's pending line logged and the relay
    idle; no `launch_not_idle` and no `supp_note` entry; no `rpc_try` or `faucet_try` entry; no unsigned 503; slowest
    of 39 stand-in round trips 1,559 ms.
  - Pins of the second run, `counted-20261206`: amendment commit (Correction 2)
    `91eaf2eae8037653ab60c2d31f09362d1bd93b0e`, merged into this branch; tools and verifier
    `63a3a9429604045189da8653b821e4b220128b9e`, run from `ledger-gate` `c1f9bd4e928ea53d62c63be50a6eb4d6666cc4e0`
    (`tools/ledger`, `scripts/verify_ledger_gate.mjs`, `scripts/lib` byte-identical to `63a3a94`); kernel
    `b48d244e9df0d413096600823f323ff82d259e5d`; image SHA-256
    `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a`; `tools/ledger/pins.json` SHA-256
    `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`.
- 2026-12-06T03:15:08Z / 08:45 IST: boot 1 starting; run counted-20261206; amendment 91eaf2eae8037653ab60c2d31f09362d1bd93b0e; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a
- 2026-12-06T05:15:00Z / 10:45 IST: boot 1 ended; chain head 274640cb24991b74f9702d60419ebc6581517fd5228263e04459e38dd3c3bda3; stand-in events 717; boot account rAEGnWJq5uFLDpEbZNxvJcCMxTX5VPymv
- 2026-12-06T05:15:03Z / 10:45 IST: boot 2 starting; run counted-20261206; amendment 91eaf2eae8037653ab60c2d31f09362d1bd93b0e; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a; previous chain head 274640cb24991b74f9702d60419ebc6581517fd5228263e04459e38dd3c3bda3; stand-in events 717
- 2026-12-06 (written during boot 2 of counted-20261206): from 07:04:09Z to 07:09:21Z every request from the test machine to the Testnet failed with "fetch failed"; host names did not resolve ("Could not resolve host"). Observed cause: the Wi-Fi link and gateway were up and IPv6 reached the internet, but the hotspot's DNS servers (10.157.127.204 and its IPv6 address) answered every lookup with "DNS operation refused" from about 07:04Z; public resolvers answered when asked directly. Remedy: at 07:09:07Z the orchestrator connected Cloudflare WARP on the machine (`warp-cli connect`); from 07:09:18Z names resolved again, and from then on the machine's outbound traffic, including the harness's and the relay's Testnet and faucet requests, leaves through WARP. The harness, the relay, QEMU and the run folder were not touched. First answered ledger request after it: 07:09:23.339Z (s.altnet `account_info`, 1,855 ms). Logged during the outage, all in boot 2, C11 repetition 10, phase a, sub-steps 1 to 10: 50 `rpc_try` entries (5 per sub-step, `account_info`) and 10 `state_error` entries (07:04:39.547Z to 07:09:21.342Z); for each of those sub-steps the agent logged lost-state and made no request. No `submit_error`, no unsigned 503, no `attempt_lost`, no `agent_restart`, no harness read past its budget; the harness's revoke for C11 repetition 10 was sent at 07:04:39.577Z, and sub-steps 11 to 13 of that repetition ran after recovery.
- 2026-12-06 (written during boot 2 of counted-20261206): with WARP connected, from 07:12:50Z to 07:15:00Z requests to s.altnet failed intermittently ("fetch failed", one 12 s timeout) while names resolved. Boot 2, C14: repetition 1, three failed `account_info` tries and a `state_error` at 07:13:17.154Z, the agent logged lost-state and made no request; repetition 2, four failed `ledger` tries, then ISSUED and VERDICT_DENY; repetitions 3 and 5, the stand-in answered unsigned 503 `LEDGER_UNAVAILABLE` (07:14:16.344Z, 07:14:39.721Z) and the kernel refused the presentation without a verdict, VERDICT_MISSING; repetition 6, five failed `account_info` tries (07:14:44.827Z to 07:15:00.198Z), then ISSUED and VERDICT_DENY. Run engineer's probes at 07:15:20Z to 07:15:29Z: five `server_info` requests answered HTTP 200 in 1.6 to 4.0 s. At 07:16:13Z the hotspot's resolver 10.157.127.204 answered three of three lookups for s.altnet.rippletest.net (its IPv6 resolver address timed out), and TCP connections to s.altnet:51234 through WARP took 1,034, 1,195, 327 and 320 ms. At 07:16:56Z the orchestrator ran `warp-cli disconnect` (status Disconnected); WARP was connected from 07:09:07Z to 07:16:56Z. From 07:17:01Z to 07:17:04Z on the direct path the default resolver answered three of three lookups and five TCP connections to s.altnet:51234 took 285 to 366 ms. No request of the run failed between 07:16:50Z and 07:17:10Z. The run's files and processes were not touched.
- 2026-12-06T07:29:11Z / 12:59 IST: boot 2 ended; chain head 07ec89588f67a2c32f3f6c4e4424653b50e538818a06fe29d0eab7e69ba6af30; stand-in events 1429; boot account r4ZtzMnveGNNdAtUXD248WJ9DJDeDisKLF
- 2026-12-06T07:29:14Z / 12:59 IST: boot 3 starting; run counted-20261206; amendment 91eaf2eae8037653ab60c2d31f09362d1bd93b0e; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a; previous chain head 07ec89588f67a2c32f3f6c4e4424653b50e538818a06fe29d0eab7e69ba6af30; stand-in events 1429
- 2026-12-06T09:42:01Z / 15:12 IST: boot 3 ended; chain head ba0ee3c8f2aa7be63051806ea7d3153e60b2d683563ff132b8aab3d8a3cb6f36; stand-in events 2145; boot account rNzCaScrEALU19jRFBCqydBgAinbJgRMSa
- 2026-12-06T09:46:26Z / 15:16 IST: run ended, boots started: 3
- 2026-12-06T10:11:15Z / 15:41 IST: run counted-20261206, final fetch 09:45:59Z (ledger 267846, past every LastLedgerSequence) and fetch before publication 10:10:50Z (ledger 268274) done; SHA-256 of the record's SHA256SUMS: d1848e847fabd423a813d12809b1844dd633bc2bc571a0a118c179e3d9c261f2
