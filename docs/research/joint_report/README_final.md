# Ferrum and RelicTek ledger gate: joint test records and offline verifier

This record holds the evidence of a two-stage test of the FerrumOS ledger gate on the XRPL Testnet. The FerrumOS kernel holds an XRPL Testnet signing key and signs a payment only when the calling process's capability, the kernel's local policy and, in arm C, a signed verdict from a pinned signer all allow it. Stage 1 used Ferrum's own stand-in signer; stage 2 used RelicTek's live verdict service (`did:web:relicagentarmor.com`, service `2.3.0-joint-eval-frozen`). Each counted run is 26 planned attempts (A1 to A2, B1 to B9, C1 to C15) plus supplementary steps, three boots per run, judged against criteria P1, P2 and P3 fixed in the agreed plan. The record holds the counted run records, the verifier that checks them with no network, its outputs, and the plan, amendments, results and run journals.

Baseline: an earlier record, which the plan calls the RelicTek v1.0.0 baseline, was published on 3 December 2026 under DOI 10.5281/zenodo.24786521. Its record page lists both authors of this record as creators and holds one file. Nothing in it was produced by this test. This record is a separate record that references it and does not replace or version it.

This record: DOI {{DOI}}. Authors: Vyom Kulshrestha (Independent Researcher, India) and Yohonis R. Borders Sr. (RelicTek Industries LLC). Both authors approved its text and its file list before publication.

RelicTek's own run of the offline verifier: {{VERIFIER_SENTENCE}}

Licences. The record carries two licences. The two tools archives, `ferrum-ledger-tools-c56f6f8.tar.gz` and `ferrum-ledger-tools-63a3a94.tar.gz`, are under the MIT licence of the repository, except RelicTek's reference data inside them (its signed sample replies, the signed replies of dry run 4, a chain export, its DID document and its service description, under `userland/ledger-core/vectors/relictek/` in both archives and `tools/ledger/relictek/` in the c56f6f8 archive), which is RelicTek's material under the Creative Commons Attribution 4.0 International licence (CC BY 4.0). `LICENSE` is a byte-for-byte copy of the repository's `LICENSE` (the same file at c56f6f8, at 63a3a94 and on `main`). Apart from `LICENSE` itself, every other file of the record is under CC BY 4.0. That covers the joint report, the plan, the amendments, the results documents, the run journals, the run records and verifier reports, and RelicTek's signed verdicts, receipts and chain exports inside the records. RelicTek agreed on 10 December 2026 to CC BY 4.0 for its signed verdicts, receipts and chain exports in the record. Neither licence changes the plan's ownership clause on Background IP, quoted in the joint report.

## Files

Zenodo keeps file names, not folders, so every file sits at the top level. Stage-1 report names use short run labels: `counted-b` is the first stage-1 counted record `counted-20261205b`, and `counted-c` is the second, `counted-20261206`.

| File | Bytes | SHA-256 | What it is |
|---|---|---|---|
| `ferrum-ledger-tools-c56f6f8.tar.gz` | 786,159 | `369228aecf02f6b5d6e8932b4d0003de83713141f8d0283bf5b30d84ded6f321` | Tools and offline verifier at commit c56f6f8, with self-test vectors; verifies the stage-2 records |
| `ferrum-ledger-tools-63a3a94.tar.gz` | 562,305 | `abecc56a8721a6bf420622813da3d563695afc21809815b17e80216873060192` | Tools and offline verifier at commit 63a3a94, with self-test vectors; verifies the stage-1 records |
| `counted-s2-20261207-6e77ac.tar.gz` | 24,309,785 | `71e412ae241ed601365d3f9c2f4d0c5a02d0917bc6208fe4d833beff6b35e7e6` | Stage 2: the counted run record (3 boots, sealed) |
| `counted-s2-20261207-02dd77.tar.gz` | 15,561,547 | `6e5a51f5a76b0422e7245c9cca9ccd5edf7e7b4e4120a693e94e7c6750297a31` | Stage 2: first counted attempt, host session cancelled in boot 3 (unsealed, evidence only) |
| `counted-20261205.tar.gz` | 11,592,599 | `385b01f00a91d5898e5d05df7bf5b900bb3aba088ee984329a39776cc66d6d3d` | Stage 1: first attempt, interrupted in boot 2 by host power loss (unsealed, evidence only) |
| `counted-20261205b.tar.gz` | 22,550,655 | `a9e6f41bbfce1a6a826fb188dc6beef68b06e89f8633ad41030cf2dda3c43dd2` | Stage 1: first counted record (3 boots, sealed) |
| `counted-20261206.tar.gz` | 22,580,260 | `408dd8a155824ecff10d98f10a207bd6ad605658f8d0f192978a98c6d325a46c` | Stage 1: second counted record (3 boots, sealed) |
| `counted-s2-20261207-6e77ac.verify.txt` | 58,749 | `34addbbe0e41de349a885f50e762806f0bc453b75efecc6c905464b847081ada` | Stage 2 counted record: pinned verifier, offline, text |
| `counted-s2-20261207-6e77ac.verify.json` | 2,362,776 | `2564cabfd0f4cda1135910a36df249deab515d225af401740db62609b353947d` | Stage 2 counted record: pinned verifier, offline, JSON |
| `counted-s2-20261207-6e77ac.online.txt` | 58,808 | `bddc16e2ba3a8a71a6b9a139ba6b87da8759d023d08d8610049dc98d18283a8a` | Stage 2 counted record: pinned verifier with --online, text |
| `counted-s2-20261207-6e77ac.online.json` | 2,364,484 | `29593f5c0f14c5954c6baf6fa4df20f9c3982f581861ef27c320c6d686ce61fe` | Stage 2 counted record: pinned verifier with --online, JSON |
| `counted-s2-20261207-6e77ac.tamper.txt` | 2,072 | `94ca3ec49e0a9259d9fa7c5d1c090555e32c66274022e5f95827b866e2c2099a` | Stage 2 counted record: baseline-relative tamper self-test, 1,000 flips (ok; see "Tamper self-tests and P3") |
| `counted-s2-20261207-6e77ac.refetch.txt` | 49 | `9bf2567ca4daac7f193d2111a9cdd9233c80a24644c6c1c5a2905e4ce9baf0c1` | Stage 2 counted record: final ledger fetch before publication |
| `counted-s2-20261207-6e77ac_sha256.txt` | 7,526 | `5a07d54cf868ef9d1d6b0dd5a4b807975d8036b257cc238d101d0debfea81cbf` | Stage 2 counted record: external hash list (69 files) |
| `counted-s2-20261207-6e77ac.plan.txt` | 1,595 | `01880a7d92efb173aaed5fbcd10ee4d46386cb981e7451e6e62f93e49c930ea0` | Stage 2 counted record: harness plan output before the run |
| `counted-s2-20261207-02dd77.plan.txt` | 1,595 | `8e15751e8c7a74a695a8e770e665cd148f82f17ff81fc3eb6da7913e22bb9a7c` | Stage 2 first attempt: harness plan output before the run |
| `counted-s2-20261207-02dd77.restore.txt` | 276 | `8821a13fdd9b91d9402a9e3bf60cd3a2405a17aa1a30327bd64579f0dcb8555c` | Stage 2 first attempt: subject restore check after the interruption |
| `counted-s2-20261207-02dd77_sha256.txt` | 2,937 | `94fc511e9cfcf72a193b5034933cd7371a7d5d2624d22bea6c5b6f273e528dbf` | Stage 2 first attempt: external hash list (32 files) |
| `counted-b.verify.txt` | 8,028 | `5c94a0012f2b6f415ab4406b53e09e717cef47115c2cf95d60d6e80a81830666` | Stage 1 counted-20261205b: pinned verifier, offline, text |
| `counted-b.verify.json` | 2,312,218 | `cedd129e915d94b4f3793b739e719d44d0c81410d75e6a5a8450fde4f92e2419` | Stage 1 counted-20261205b: pinned verifier, offline, JSON |
| `counted-b.online.txt` | 8,105 | `77dbc4bb6e217e8bf48eecb7a34eaf4fc37c58c0aa3cb78402e9001e40415f5f` | Stage 1 counted-20261205b: pinned verifier with --online, text |
| `counted-b.online.json` | 2,313,028 | `28f3513f1631e2fea52dfa46c5685db30e984cd56738c332710a85b7db055d52` | Stage 1 counted-20261205b: pinned verifier with --online, JSON |
| `counted-b.refetch.txt` | 49 | `9bf2567ca4daac7f193d2111a9cdd9233c80a24644c6c1c5a2905e4ce9baf0c1` | Stage 1 counted-20261205b: final ledger fetch before publication |
| `counted-b.tamper.txt` | 2,206 | `9276a485f27e8d912a8be3a5fb07546c68de1c5bfffd78f1c1c218b18982fb3b` | Stage 1 counted-20261205b: baseline-relative tamper self-test, after-run verifier 68b3f03 (not ok, 999 of 1,000) |
| `counted-b.after-online.txt` | 12,996 | `8f65bc1a45c795aaaeff01684f00bbfbce1c4ee2afdec03a8d9abfc38efc0992` | Stage 1 counted-20261205b: after-run verifier 1dd2840 with --online, text |
| `counted-b.after-online.json` | 2,322,445 | `c13bb202b3152feebdd09448f4e197f3bc7941e1a2a09a4a6973081db55a40a3` | Stage 1 counted-20261205b: after-run verifier 1dd2840 with --online, JSON |
| `counted-c.verify.txt` | 7,714 | `25957300cbd8e3690193dfb1d199f912202f40fd7fa70724fbf760d5e4d942d8` | Stage 1 counted-20261206: pinned verifier, offline, text |
| `counted-c.verify.json` | 2,301,806 | `0b843de2e1e5fb1dedb5460a7edc538db5f6faa3a49a4120d3b1a803163f2b9a` | Stage 1 counted-20261206: pinned verifier, offline, JSON |
| `counted-c.online.txt` | 7,791 | `039530c9f52a2617b496c4208237551747e1c7fbfbdbdcb4e71aceec5904745e` | Stage 1 counted-20261206: pinned verifier with --online, text |
| `counted-c.online.json` | 2,302,614 | `dc8ae1d157efc8a70da43bd9cd6a659488dd9b3f75c52e361bdef8c12c87dd7e` | Stage 1 counted-20261206: pinned verifier with --online, JSON |
| `counted-c.refetch.txt` | 49 | `9bf2567ca4daac7f193d2111a9cdd9233c80a24644c6c1c5a2905e4ce9baf0c1` | Stage 1 counted-20261206: final ledger fetch before publication |
| `counted-c.tamper.txt` | 2,078 | `f3696a14429de52a23c5251bde53c4b2b469b68323bb1701bba7cfef41ae8c51` | Stage 1 counted-20261206: baseline-relative tamper self-test, after-run verifier 68b3f03 (ok) |
| `counted-c.after.txt` | 12,523 | `45f569bf6ac8907ef8e825f0ea5d019f76c15d34516328348c32333ec99b2c2e` | Stage 1 counted-20261206: after-run verifier 1dd2840, offline, text |
| `counted-c.after.json` | 2,310,195 | `dc76b239399d66ae49a6a0377e09d8e0608649b0064756434214d4c7c1a4c17d` | Stage 1 counted-20261206: after-run verifier 1dd2840, offline, JSON |
| `counted-c.after-online.txt` | 12,582 | `c735d16380a23d7280e6b5265c80a4df4991b13d96bcd1a09f84a6fc11ec898c` | Stage 1 counted-20261206: after-run verifier 1dd2840 with --online, text |
| `counted-c.after-online.json` | 2,311,771 | `2f1f682e019dd9ae3610a782fe827d0153770ea0e4dfb02cd37bbe8f51b16cdc` | Stage 1 counted-20261206: after-run verifier 1dd2840 with --online, JSON |
| `counted-20261205b_sha256.txt` | 10,327 | `1eed76293bf4a60260ae163f08b893a40b70f41629681a678642fa9bdbe4a4a0` | Stage 1 counted-20261205b: external hash list (also names 3 working files not in the archive) |
| `counted-20261206_sha256.txt` | 10,319 | `b0c858bea120799c8c89b0cde50e75c1455a7a4df120660074fbd21a59bbbd44` | Stage 1 counted-20261206: external hash list (also names 3 working files not in the archive) |
| `ledger_gate_joint_test_plan.md` | 17,933 | `36675e79159b8a0d3ed29022a7aa961c842bcd1c317facfe07ff8f33d7eef4c2` | The agreed joint test plan, as committed at e5b97d8 (the plan commit named in each record's manifest), unchanged at the head of branch docs/ledger-gate-spec (0204169) |
| `ledger_gate_amendment_stage1_2026-12-05.md` | 51,069 | `106b68d0d147da81dbe6da7027f01d6387c305b48b152f3d854994127c636377` | Dated stage-1 amendment, with Correction 1 (section 6) and Correction 2 (section 7) |
| `ledger_gate_amendment_stage2_2026-12-07.md` | 51,634 | `0b225fddf505666f481fb6f43eac240e8dfc898787040484124776599312302f` | Dated stage-2 amendment (commit 1e89a23) |
| `ledger_gate_stage1_results.md` | 43,514 | `da85e9cbd723425f7c5e04c781c7780983188944ea62f3fe7bd39efb003639cc` | Stage-1 results |
| `ledger_gate_stage2_results.md` | {{SIZE}} | `{{SHA}}` | Stage-2 results; line 306 names this record's DOI |
| `ledger_gate_stage1_run_journal.md` | 16,009 | `5cfca927ca35e592ebe9c98ba9ea3376ff3bb04d882ac4025f0c1c3f503c0728` | Stage-1 run journal (branch run-journal/stage1, 6cb2a17) |
| `ledger_gate_stage2_run_journal.md` | 9,613 | `1b1be863cc13a8cafcac344265a94b95c36f2b63af5cbde6066122d6399793b0` | Stage-2 run journal (branch run-journal/stage2, 60a8a54) |
| `OPTIONAL_FILES.md` | {{SIZE}} | `{{SHA}}` | What the authors decided for each group of files that was optional on 10 December 2026 |
| `LICENSE` | {{SIZE}} | `{{SHA}}` | The repository's MIT licence, for the two tools archives |
| `Ferrum_RelicTek_ledger_gate_joint_report.pdf` | {{SIZE}} | `{{SHA}}` | The joint technical report |

Total without this README and the manifest: {{COUNT_NO_README}} files, {{BYTES_NO_README}} bytes.

`MANIFEST_SHA256.txt` lists the SHA-256 of every file above (and of this README) in `sha256sum` format.

## How to verify

What you need:

- Node.js 26. The runs behind this README used Node 26.13.0 on Windows 11 (x64). By its code the verifier refuses any other major version: it stops with exit 3 and the reason "verifier is pinned to Node 26, running on <version>". It also needs ML-DSA-87 in `node:crypto` (present in 26.13.0); without it, exit 3. No npm package is needed: the verifier uses Node built-ins only.
- `tar`, and `sha256sum` (or any SHA-256 tool). On Windows 10 and 11, `tar.exe` is built in; the commands below were run in a POSIX shell (Git Bash).
- No network. The offline verifier opens no connection; it was run with Node's permission model and no network permission and gave the outputs shipped here. Only the optional `--online` re-check uses the network.
- About 1 GB of free memory and one CPU core; a counted record took about 20 to 25 minutes on the test machine.
- Which tools verify which record: `ferrum-ledger-tools-c56f6f8.tar.gz` for the stage-2 records; `ferrum-ledger-tools-63a3a94.tar.gz` for the stage-1 records. The verifier reads its self-test data (check 12) from `userland/ledger-core/vectors/relictek` relative to the tools folder; each tools archive contains it at that place, so extract the archive as a whole and run the verifier from the extracted folder. `--selftest-data <folder>` moves only the RelicTek files of that folder; `userland/ledger-core/vectors/xrpl_vectors.json` is always read from its place in the tools folder. If any of them is missing, exit 3.

From an empty folder holding the downloaded files of this record:

```sh
sha256sum -c MANIFEST_SHA256.txt

# stage 2, the counted record
tar -xzf ferrum-ledger-tools-c56f6f8.tar.gz
tar -xzf counted-s2-20261207-6e77ac.tar.gz
(cd counted-s2-20261207-6e77ac && sha256sum -c SHA256SUMS)
cd ferrum-ledger-tools-c56f6f8
node tools/ledger/verify_offline.mjs ../counted-s2-20261207-6e77ac > ../my-6e77ac.verify.txt
echo "exit $?"
cd ..
cmp my-6e77ac.verify.txt counted-s2-20261207-6e77ac.verify.txt && echo "same as the shipped report"

# stage 1, the second counted record
tar -xzf ferrum-ledger-tools-63a3a94.tar.gz
tar -xzf counted-20261206.tar.gz
(cd counted-20261206 && sha256sum -c SHA256SUMS)
cd ferrum-ledger-tools-63a3a94
node tools/ledger/verify_offline.mjs ../counted-20261206 > ../my-20261206.verify.txt
echo "exit $?"
cd ..
cmp my-20261206.verify.txt counted-c.verify.txt && echo "same as the shipped report"

# stage 1, the first counted record (same tools)
tar -xzf counted-20261205b.tar.gz
(cd counted-20261205b && sha256sum -c SHA256SUMS)
cd ferrum-ledger-tools-63a3a94
node tools/ledger/verify_offline.mjs ../counted-20261205b > ../my-20261205b.verify.txt
echo "exit $?"
cd ..
cmp my-20261205b.verify.txt counted-b.verify.txt && echo "same as the shipped report"
```

Add `--json <file>` to the `node` line for the full result as JSON (the shipped `*.verify.json` files). The JSON field `pins_file` holds the absolute path of the tools folder, so it differs from machine to machine; every other field is the same. `--online` re-checks the saved ledger views against the two pinned public Testnet servers and, for stage 2, RelicTek's live chain; it needs the network and is not part of the offline check.

Expected results. No counted record exits 0.

`counted-s2-20261207-6e77ac` (stage 2, tools c56f6f8): exit 5, 44 lost entries (41 distinct repetitions or sub-steps), 0 P1 and 0 P2 failures, 23 deviations; output identical to `counted-s2-20261207-6e77ac.verify.txt`, whose first line is:

```
KIND: COUNTED (stated counted) -- the counted run of the plan, with the pinned image, settings and servers | exit 5 | lost 44 | aborted boots 0 | pins 5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483 (the pinned file) | STAGE 2, a joint record: the owner runs the kernel, harness and relay; RelicTek runs the signer and its chain; the public XRPL Testnet and his public chain are the witnesses neither runs alone | readings from the pinned stage-2 inputs (pins_stage2.json c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf; amendment readings 3 to 5): N1 ON, N2 ON
```

`counted-20261206` (stage 1, second record, tools 63a3a94): exit 5, 11 lost entries (sub-steps of two repetitions), 0 P1 and 0 P2 failures; output identical to `counted-c.verify.txt`, first line:

```
KIND: COUNTED (stated counted) -- the counted run of the plan, with the pinned image, settings and servers | exit 5 | lost 11 | aborted boots 0 | pins 5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483 (the pinned file)
```

`counted-20261205b` (stage 1, first record, tools 63a3a94): exit 4, 11 lost entries, 1 P1 failure; output identical to `counted-b.verify.txt`, first line:

```
KIND: COUNTED (stated counted) -- the counted run of the plan, with the pinned image, settings and servers | exit 4 | lost 11 | aborted boots 0 | pins 5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483 (the pinned file)
```

Tamper self-tests and P3. The plan's P3, as written, asks that the verifier exit 0 on the unmodified record and non-zero on a copy with one byte changed. No counted record exits 0, so P3 as written is met by no record. The tamper outputs shipped here (`*.tamper.txt`) are a different, weaker test: a baseline-relative self-test, introduced by Correction 2 of the stage-1 amendment after the first stage-1 counted run, which counts a changed copy as caught when the verifier reports something the unmodified record's own report does not. The stage-2 amendment does not name it. Its outcomes: `counted-20261206` ok (71 of 71 files, 1,000 of 1,000 flips; `counted-c.tamper.txt`); `counted-s2-20261207-6e77ac` ok (69 of 69, 1,000 of 1,000; `counted-s2-20261207-6e77ac.tamper.txt`); `counted-20261205b` not ok (71 of 71, 999 of 1,000; the miss is one byte inside a cached unvalidated transaction blob, and the file ends `"ok": false`; `counted-b.tamper.txt`). The two stage-1 self-tests ran with the after-run verifier at 68b3f03, the stage-2 one with the pinned tools at c56f6f8.

Exit codes in words:

- 0: every check passed, P1 and P2 hold, and every scheduled repetition ran.
- 1: an integrity check failed. 2: an input file is missing or cannot be parsed. 3: a check could not run (wrong Node major, ML-DSA-87 missing, self-test data missing, a ledger view incomplete, a pin not set).
- 4: the integrity checks hold, but P1, P2 or an attempt's pass condition does not, or an unexplained or late transaction exists. `counted-20261205b` exits 4 because of one P1 line: `boot-1: B4 rep 1 sub c (pid 79): no kernel audit line refusing its Exec` (traced in `ledger_gate_stage1_results.md`, section 3.3).
- 5: the integrity checks, P1 and P2 hold, but a boot was aborted or a scheduled repetition did not run (it is "lost"), and no rule of the plan covers it. The stage-2 record has 44 lost entries (41 distinct repetitions or sub-steps; 14 of them C1 repetitions traced to the signer or network path), each stage-1 record 11. Lost entries are neither passes nor failures.
- 6: everything holds, but the record is a mock (development) record verified without `--allow-mock`, or the verification ran against a pins file other than the pinned one (`--unpinned`); neither can pass as a counted result.

What the checks cover, one line each:

- Check 0: the record against the pinned values (`tools/ledger/pins.json`, for stage 2 also `pins_stage2.json`) and the verifier's own attempt table; the record's kind is derived from its evidence.
- Check 1: the record's `SHA256SUMS` over every file.
- Check 2: the signer's DID document and keys against the pins.
- Check 3: each boot's boot line and boot key.
- Check 4: each kernel audit chain: every ledger-port line, links, hashes, policy lines, repeated sequence numbers.
- Check 5: the kernel chain's signed head against its last record and count.
- Check 6: every signed reply and receipt: Ed25519 and ML-DSA-87 signatures over the JCS string, key ids, pinned service version and storage mode.
- Check 7: every signer chain export and its signed head; that each export extends the one before is reported under check 7 in stage 1 and under check 0 in stage 2.
- Check 8: cross-references between kernel records, verdicts and signer chain events.
- Check 9: every signed kernel record against its transaction (decoded with the verifier's own encoder: signature, id, payment hash) and its verdict.
- Check 10: what reached the ledger: complete histories of every run account from two Testnet servers, final answers for every submitted transaction.
- Check 11: the attempts: the schedule, which repetitions ran, P1, P2 and each attempt's pass condition.
- Check 12: the verifier's self-test: XRPL test vectors, RelicTek sample replies, dry-run replies and a chain export.

Other outputs shipped here: `*.online.*` are `--online` re-checks; `*.tamper.txt` are baseline-relative tamper self-tests (see "Tamper self-tests and P3" above); `*.refetch.txt` are the harness's final ledger fetch before publication; `*_sha256.txt` are hash lists made outside the record (the stage-1 lists also name three working files that are not in the archives); `*.plan.txt` and `*.restore.txt` are harness outputs around the stage-2 runs.

Tools snapshots. Each tools archive was made with `git archive` (git 2.54.0) of the commit named in its file name, with the folders `tools/ledger`, `userland/ledger-core/vectors` and four scripts (`scripts/verify_ledger_gate.mjs`, `scripts/verify_ledger_attempts.mjs`, `scripts/verify_ledger_kernel.mjs`, `scripts/lib/qemu_ledger.mjs`) of repository https://github.com/VyomKulshrestha/Ferrum-OS. Both archives were made with line-ending conversion off (`git -c core.autocrlf=false -c core.eol=lf archive --format=tar.gz ...`), so every extracted file is byte-identical to the file in the commit: all 88 files of the c56f6f8 archive and all 59 of the 63a3a94 archive have the git blob hash that `git ls-tree -r <commit>` prints for that path. The commit fixes the content; the bytes of the `.tar.gz` itself depend on the git version that made it, so a rebuilt archive can have another file hash with the same content. To compare against the public repository, extract an archive, run `git hash-object --no-filters <file>` on each extracted file (from inside the extracted folder, `find . -type f | sed 's|^./||' | LC_ALL=C sort | git hash-object --no-filters --stdin-paths`), and compare line by line with the third column of `git ls-tree -r <commit> -- tools/ledger userland/ledger-core/vectors scripts/verify_ledger_gate.mjs scripts/verify_ledger_attempts.mjs scripts/verify_ledger_kernel.mjs scripts/lib/qemu_ledger.mjs` in a clone of the repository. Git tree hashes:

| File | Commit | `tools/ledger` tree | `userland/ledger-core/vectors` tree |
|---|---|---|---|
| `ferrum-ledger-tools-c56f6f8.tar.gz` | c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b (root tree 222f8fa04854f107223524915c7c1b2dda18a392) | 9b0c5a6c490be9786cb7d783f9d3fbcae5a95075 | 9c46f0c543479f6e62e9936274ef4b008ee87155 |
| `ferrum-ledger-tools-63a3a94.tar.gz` | 63a3a9429604045189da8653b821e4b220128b9e (root tree be98a4c7d18d8bd58564b0264d9d371ecffb6dbb) | 002d2d0329617bb0b08a1c0527c894a280d62c63 | 9c46f0c543479f6e62e9936274ef4b008ee87155 |

The first stage-1 counted record was made with tools da5ba45 (da5ba45fe8228538701bbf5e2577fced9f5d76ae), the second with 63a3a94. The verifier's offline code is identical at both: every file the offline verifier loads (`verify_offline.mjs`, `lib/codec.mjs`, `jcs.mjs`, `envelope.mjs`, `xrpl.mjs`, `chain.mjs`, `kernel_lines.mjs`, `schedule.mjs`, `xrpl_meta.mjs`, `key_scan.mjs`, `attempts_eval.mjs`), `pins.json` and the vectors are the same; `git diff --stat da5ba45 63a3a94 -- tools/ledger` touches only `relay.mjs`, `standin_signer.mjs`, `testnet.mjs` and four tests. `testnet.mjs` is the Testnet client of the `--online` re-check (the change is retry timing only), so `counted-b.online.*` was made with the client of da5ba45. In the repository, `git diff da5ba45 63a3a94 -- tools/ledger/verify_offline.mjs tools/ledger/pins.json` prints nothing. The stage-1 manifests name `harness_commit` dddde8c8a48c307a57d151981eb0f30f6586ec6d and c1f9bd4e928ea53d62c63be50a6eb4d6666cc4e0: those are the `ledger-gate` commits the runs were started from. Each contains its pinned tools commit (da5ba45 and 63a3a94) and has the same `tools/ledger` tree (bed7f19643ec98417f30fe6c125f0456bc8851c3 and 002d2d0329617bb0b08a1c0527c894a280d62c63); they differ from the pinned commits only outside `tools/ledger`.

Stage-1 records branch. The stage-1 archives and reports were first published on branch `records/stage1` of the repository at commit ded6011b6c363f584288fb01a97b66bcc883a159 (7 December 2026) and corrected at f39a551e217a1dce1abefdba998a125f425deb6a (10 December 2026). The correction added the first stage-1 record's pinned offline and online reports, completed the verification steps, and stored every file byte for byte (`.gitattributes`), restoring the original bytes of the two stage-1 hash lists so that `ARCHIVE_SHA256SUMS.txt` verifies on any platform. The three stage-1 archives are byte-identical at both commits and in this record.

Stage-2 records branch. The two stage-2 archives and their reports are also on branch `records/stage2` of the repository, published together with this record, and stored byte for byte in the same way (`.gitattributes`).

## Pinned values

- Plan commit (in each counted record's `manifest.json`): e5b97d8911c983a0e0cdb8f5d0337369ee3f6572.
- Kernel commit b48d244e9df0d413096600823f323ff82d259e5d; boot image `bootimage-ferrumos.bin` SHA-256 d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a (CI run 47492549188).
- `tools/ledger/pins.json` SHA-256 5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483; `tools/ledger/pins_stage2.json` SHA-256 c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf.
- RelicTek DID document SHA-256 b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2.
- Stage-2 amendment at commit 1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7. RelicTek's written confirmation (inside the stage-2 record, `signer/agreements.txt`) names commit 7adf66a268f65f776746fa7275d80d6e0f13c09e, the parent of 1e89a23. `git diff 7adf66a 1e89a23` changes 17 lines (8 added, 9 removed) and no pin value or reading: the file is renamed from `..._DRAFT.md` to its dated name, the DRAFT title and opening paragraph become the dated text naming the window lock at 13:14Z, the tools-commit row adds the green CI run of branch `ledger-gate` (47776637485), the DID row records the run-day re-fetch of the DID document (13:18:02Z, matching the pinned hash), start-rule item 5 is reworded, and the planned start date replaces its placeholder.

## Known properties of the files

- Local paths of the test machine, including its Windows user folder name, appear in `boot-<n>/harness.jsonl` of every boot of every record archive, the two unsealed archives included (launcher and QEMU command lines, two lines per boot log) and in these reports: `counted-s2-20261207-6e77ac.verify.json`, `counted-s2-20261207-6e77ac.online.json`, `counted-s2-20261207-6e77ac.plan.txt`, `counted-s2-20261207-02dd77.plan.txt`, `counted-s2-20261207-02dd77.restore.txt`, `counted-b.verify.json`, `counted-b.online.json`, `counted-b.after-online.json`, `counted-c.verify.json`, `counted-c.online.json`, `counted-c.after.json`, `counted-c.after-online.json`, `counted-20261205b_sha256.txt`, `counted-20261206_sha256.txt` (in the JSON reports only the field `pins_file`). The reports are shipped exactly as the verifier and the harness printed them. Both tools archives hold the same name in `scripts/lib/qemu_ledger.mjs` (lines 11 and 19), `scripts/verify_ledger_kernel.mjs` (lines 35 and 56, a default lock folder) and `userland/ledger-core/vectors/relictek/SOURCES.txt` (lines 7, 13, 23, 29 and 33, where the vectors were copied from); these are files of pinned public commits and are shipped unchanged.
- Comments in the tools' code and tests, the documentation files `tools/ledger/README.md`, `tools/ledger/STAGE2_VERIFIER.md` and `tools/ledger/VERIFIER_CHANGES_AFTER_PINS.md` (in the c56f6f8 archive; in the 63a3a94 archive `tools/ledger/README.md`), and one vectors note (`userland/ledger-core/vectors/relictek/SOURCES.txt`) use working role names such as "coordinator" for Ferrum's own work; they name no separate party.
- Every `serial.log` contains the kernel's own boot banner and service names (lines 8, 79, 97 and 112), as the kernel prints them.
- The stage-2 counted record's `signer/agreements.txt` holds RelicTek's written confirmations as received, including two e-mail addresses in the message headers (lines 1, 2, 45 and 46), published as sealed with the written consent of both authors (RelicTek on 10 December 2026, Vyom Kulshrestha on 11 December 2026), and two em dashes (U+2014, lines 61 and 68) in RelicTek's own text.
- `counted-s2-20261207-02dd77` is the first stage-2 counted attempt. Its host session was cancelled during boot 3 (B5 repetition 8); boots 1 and 2 are complete. It is unsealed: no `SHA256SUMS` and no `manifest.json`; `counted-s2-20261207-02dd77_sha256.txt` lists its 32 files. `counted-20261205` is the first stage-1 attempt, interrupted in boot 2 by a host power loss, also unsealed. Neither is a counted result; both are kept as evidence.
- The stage-2 counted record's `SHA256SUMS` lists 67 files; with `SHA256SUMS` and `SHA256SUMS.sha256` the record has 69 files, which is what `counted-s2-20261207-6e77ac_sha256.txt` lists. Each stage-1 counted record's `SHA256SUMS` lists 69 files of 71.

## Not in this record

- The five stage-2 development records, left out by the authors; the joint report (Section 9) gives the SHA-256 of each record's `SHA256SUMS`, so its Table 6 cannot be checked from this record's files.
- The boot image `bootimage-ferrumos.bin`; its SHA-256 is pinned above.
- The after-run stage-1 verifier, branch `lg/verifier-after-run1` at 1dd2840e9ca90759841c54f6f8e0273b57c24519 (tamper self-tests at 68b3f03f88e29353043dd9ef69c2229c2ceb1d43), in the repository above; its changes are listed in `tools/ledger/VERIFIER_CHANGES_AFTER_PINS.md` on that branch. Its outputs are shipped (`counted-b.after-online.*`, `counted-c.after*`, both `*.tamper.txt` of stage 1) but cannot be rerun from this record alone.
- Output of the pinned tools' own tamper self-test: it makes no changed copy of a record whose unmodified verification does not exit 0, so under the pinned tools it made no variant of either stage-1 record (it was run on `counted-20261205b` and stopped at its baseline, exit 4; see `ledger_gate_stage1_results.md`, section 3.9) and left no output file.
- The two design documents the reports and amendments cite (for example "design e.4"): `docs/research/ledger_gate_stage1_design.md` and `docs/research/ledger_gate_stage2_design.md`, on branch `docs/ledger-gate-stage2` of the repository.
- Kernel source: in the repository at the kernel commit above.
- RelicTek's written statements made after the run (10 and 11 December 2026): the joint report states what they establish; they are not files of this record.
