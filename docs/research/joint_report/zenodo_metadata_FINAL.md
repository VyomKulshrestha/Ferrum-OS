# Zenodo record metadata: final

The metadata of the joint record, as it is entered on Zenodo. Nothing here is uploaded yet. Both authors approve the
final text and the final file list before the record is published (joint test plan, line 173). RelicTek approved the
title and text of the second draft on 10 December 2026, and in its message of 11 December 2026 the record's file list,
with the repository's `LICENSE` file added, and the second draft's text with the sentence on its own verifier run
updated.

The file set is assembled: 50 files in `release_audit/zenodo_final3`, manifest SHA-256
75270869881eb546e362a7764d50b2bf2130f68842585605b700260fb903dc25.

## DOI

10.5281/zenodo.25083194, reserved on Zenodo on 11 December 2026 for this record (draft 25083194). It is the record's
DOI from publication on.

## Title

Ferrum and RelicTek ledger gate: a joint test of a kernel-held XRPL Testnet signing key with external signed verdicts

Preferred by RelicTek (10 December 2026) and chosen by Vyom Kulshrestha (11 December 2026). Two other candidates of
draft 1 were considered and not chosen.

## Resource type

One record holding both stages, type Publication / Report (technical report), with the data bundles and the verifier
as files of the same record. RelicTek agreed on 10 December to be a creator of one combined record holding both
stages; stage 1 remains Ferrum's own work under the plan, as Section 10 of the report says.

## Creators, in order

1. Kulshrestha, Vyom. Affiliation: Independent Researcher, India. ORCID 0009-0009-1434-7148
2. Borders, Yohonis R., Sr. Affiliation: RelicTek Industries LLC. ORCID 0009-0001-7063-9083 (name, affiliation and
   ORCID confirmed exact by RelicTek on 10 December 2026; the inverted form is the one on the baseline record and in
   RelicTek's own citation of it)

## Description (for the Zenodo page, plain text, 248 words; unchanged from draft 1)

We tested whether a process in ring 3 can get an XRPL Testnet payment signed or landed when the FerrumOS kernel
holds the only signing key and signs only after its capability check, its local policy and, in one arm, a signed
verdict from a pinned external signer allow the payment. In each of three boots, a ring-3 agent made the
kernel attempts 20 times each, the relay altered or resubmitted signed transactions, a host agent with its own key
made two reference attempts, and eight supplementary attempts ran once. A pinned verifier decides each record's
result. Exit 4 means it printed a failure line; exit 5 means it printed none, but some scheduled steps
did not run, so those steps were not tested.

Stage 1 used Ferrum's stand-in signer; stage 2 used RelicTek's live verdict service (version
2.3.0-joint-eval-frozen). No counted record exits 0 (a clean result). Stage 1's first record exits 4 with one failure line, traced to a step
that never ran after a harness race; that output stands. Its second record exits 5 with 11 steps lost while requests
to the Testnet failed. Stage 2's record exits 5 with 44 entries lost to verdict requests that got no reply. Its
result depends on a loss rule RelicTek agreed in writing before the run: without it the verifier would print 14
failure lines for allowed payments and the record would exit 4. Online, 13 of 13 items matched two public Testnet servers and
RelicTek's live chain.

The description does not mention RelicTek's own verifier run. If both authors want it on the Zenodo page, add the
sentence of "RelicTek's own verifier run" below as its last paragraph.

## Keywords

XRPL Testnet; operating system kernel; signing key; capability check; signed verdict; Ed25519; ML-DSA-87; hash
chain; audit record; adversarial testing; QEMU; offline verification; FerrumOS; RelicTek

## Version

1.0

## Publication date

The day of publication. The report itself is dated by month, December 2026.

## Language

English (eng)

## Licences

The record carries two licences; enter both on the upload form.

- MIT (the repository's `LICENSE`, "Copyright (c) 2026 Vyom Kulshrestha"), for the two tools archives,
  `ferrum-ledger-tools-c56f6f8.tar.gz` and `ferrum-ledger-tools-63a3a94.tar.gz`, except RelicTek's reference data
  inside them (its signed sample replies, the signed replies of dry run 4, a chain export, its DID document and its
  service description, under `userland/ledger-core/vectors/relictek/` in both archives and `tools/ledger/relictek/`
  in the c56f6f8 archive), which is RelicTek's material under CC BY 4.0. The record's `LICENSE` file is a
  byte-for-byte copy of the repository's `LICENSE` (git blob 83b56fd7, the same at c56f6f8, 63a3a94 and `main`;
  1,073 bytes, SHA-256 645f21a62edb2553f77b0d2698b092bd827ffa33d4f6e39ee4de7f76e090d5ed).
- CC BY 4.0, for every other file except `LICENSE` itself: the report, the plan, the amendments, the results
  documents, the run journals, the run records and verifier reports, and RelicTek's signed verdicts, receipts and
  chain exports inside the records. RelicTek agreed on 10 December 2026 to CC BY 4.0 for its signed verdicts,
  receipts and chain exports in the record. The ownership clause of the plan (Background IP, quoted in Section 10 of
  the report) is untouched by either licence.

## Related identifiers

| Identifier | Relation | Resource type | Note |
|---|---|---|---|
| 10.5281/zenodo.24786521 | References | Dataset | Borders, Yohonis R., Sr. and Kulshrestha, Vyom. "RelicTek–FerrumOS Co-Author Cyber-Physical Governance Baseline", version 1.0.0, published 3 December 2026 (record page read on 11 December 2026). Relation agreed by RelicTek on 10 December. The joint record is a separate record, not a new version of it. |
| https://github.com/VyomKulshrestha/Ferrum-OS | Is supplemented by | Software | Repository |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b | Is supplemented by | Software | Stage-2 tools and verifier |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/b48d244e9df0d413096600823f323ff82d259e5d | Is supplemented by | Software | Pinned kernel commit |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/f39a551e217a1dce1abefdba998a125f425deb6a | Is supplemented by | Dataset | Stage-1 records branch `records/stage1`, corrected head of 10 December (first published at `ded6011` on 7 December; the archives did not change) |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/records/stage2 | Is supplemented by | Dataset | Stage-2 records branch, pushed together with publication (enter the commit URL of the pushed head on the form) |

## Account and approval

The record is created from Vyom Kulshrestha's Zenodo account with both authors as creators, as the plan says. It is
a new record. RelicTek approved the title and text of the second draft of the report on 10 December 2026. In its
message of 11 December 2026 it approved the record's file list, with the repository's `LICENSE` file added, and the
second draft's text with the sentence on its own run of the offline verifier updated. As the plan requires, both
authors approve the final text and the final file list before the record is published.

## RelicTek's own verifier run

The same sentence as the report's Section 7 and the record's `README.md`:

"In its message of 11 December 2026, RelicTek reports that it ran the record's offline verifier
(tools/ledger/verify_offline.mjs) on the stage-2 counted record, with Node.js 26.15.0 on Windows x64, with no
network. It reports that the SHA256SUMS check of that record passed 67 of 67. It reports that the verifier exited 5. It
reports that its output was byte-identical to the shipped counted-s2-20261207-6e77ac.verify.txt (58,749 of 58,749
bytes). This is RelicTek's report to Ferrum; Ferrum did not observe that run."

## Files

50 files: 47 data files, the report `Ferrum_RelicTek_ledger_gate_joint_report.pdf`, `README.md` and
`MANIFEST_SHA256.txt`. Each file's size and SHA-256 is in the record's `README.md` and `MANIFEST_SHA256.txt`, and the
47 data files are in Table 13 of the report; all figures are computed from the files on disk by the assembly script.
In all, 119,512,466 bytes; the 47 data files total 119,290,890 bytes.

- Stage 1 is in the record.
- The five stage-2 development records are not; the report gives the hash of each record's `SHA256SUMS`.
- The stage-2 record's `signer/agreements.txt`, inside the sealed archive, contains both authors' e-mail addresses.
  Both authors consented in writing to their addresses being public in the file: RelicTek on 10 December 2026,
  confirmed in one line the same day at 20:54Z, and Vyom Kulshrestha on 11 December 2026. The file is published as
  sealed.
- The harness key: RelicTek stated on 10 December 2026 that it was rotating or retiring the key on its side.
- The boot image is not in the record (its SHA-256 is pinned in the report and the README); the after-run stage-1
  outputs are in it as reports a reader can read but not rerun from it; `LICENSE` is in it.
