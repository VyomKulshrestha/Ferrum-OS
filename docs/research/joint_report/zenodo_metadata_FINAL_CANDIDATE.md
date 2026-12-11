# Zenodo record metadata: FINAL CANDIDATE, not yet approved for publication

Final candidate of 11 December 2026. Nothing here is uploaded. Both authors approve the title, the text and the file
list before the record is published, and either can withhold approval (joint test plan, "Names, claims and
ownership"). RelicTek approved the title and text of the second draft on 10 December 2026; its own run of the offline
verifier (see "Account and approval") and the approval of the final file list are the remaining steps.

## Title

Ferrum and RelicTek ledger gate: a joint test of a kernel-held XRPL Testnet signing key with external signed verdicts

Preferred by RelicTek (10 December 2026) and chosen by Vyom Kulshrestha (11 December 2026). Two other candidates of
draft 1 were considered and not chosen.

## Resource type

One record holding both stages, type Publication / Report (technical report), with the data bundles and the verifier
as files of the same record. RelicTek agreed on 10 December to be a creator of one combined record holding both
stages; stage 1 remains Ferrum's own work under the plan, as Section 10 of the report says.

- The plan describes one Zenodo record of the joint test that holds the plan, the logs, the chains, every verdict,
  receipt and transaction, and the verifier.
- One DOI keeps the report and the files it describes under one approval and one version; a reader who cites the
  findings cites the files with them.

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
sentence of "Account and approval" below, in the version that applies, as its last sentence.

## Keywords

XRPL Testnet; operating system kernel; signing key; capability check; signed verdict; Ed25519; ML-DSA-87; hash
chain; audit record; adversarial testing; QEMU; offline verification; FerrumOS; RelicTek

## Version

1.0

## Publication date

PLACEHOLDER: the date both authors give final approval (also the report's `\reportdate`).

## Language

English (eng)

## Licences

- Report text and data (run records, logs, verifier reports): CC BY 4.0. This includes RelicTek's signed verdicts,
  receipts and chain exports inside the record: RelicTek agreed to CC BY 4.0 for them on 10 December 2026. The
  ownership clause of the plan (Background IP, quoted in Section 10 of the report) is untouched by this licence.
- Code (the two tools and verifier snapshots in the record, at `c56f6f8` and `63a3a94`): MIT, under the
  repository's `LICENSE` ("Copyright (c) 2026 Vyom Kulshrestha"). Neither snapshot contains a `LICENSE` file; the
  repository's `LICENSE` sits at its root (present at both commits). Whether to add a copy of it to the record, as
  a 50th file, is not yet decided.

How these are entered on the upload form is to be settled when the record is created.

## Related identifiers

| Identifier | Relation | Resource type | Note |
|---|---|---|---|
| 10.5281/zenodo.24786521 | References | Dataset | Borders, Yohonis R., Sr. and Kulshrestha, Vyom. "RelicTek–FerrumOS Co-Author Cyber-Physical Governance Baseline", version 1.0.0, published 3 December 2026 (record page read on 11 December 2026). Relation agreed by RelicTek on 10 December. The joint record is a separate record, not a new version of it. |
| https://github.com/VyomKulshrestha/Ferrum-OS | Is supplemented by | Software | Repository |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b | Is supplemented by | Software | Stage-2 tools and verifier |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/b48d244e9df0d413096600823f323ff82d259e5d | Is supplemented by | Software | Pinned kernel commit |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/f39a551e217a1dce1abefdba998a125f425deb6a | Is supplemented by | Dataset | Stage-1 records branch `records/stage1`, corrected head of 10 December (first published at `ded6011` on 7 December; the correction added a `.gitattributes` so the checksum list verifies on a fresh clone, and the first record's pinned reports; the archives did not change) |
| PLACEHOLDER: `records/stage2` commit URL | Is supplemented by | Dataset | Fill after the branch is pushed, which happens after both authors give final approval (local head `5f7265e` today, not pushed) |

## Account and approval

The record is created from Vyom Kulshrestha's Zenodo account with both authors as creators, as the plan says. It is
a new record. RelicTek approved the title and text of the second draft on 10 December 2026. Both give final approval
to the file list before the record is published.

RelicTek's own verifier run. Exactly one of these two sentences applies; it is the same sentence as the report's
`\relictekverifier` (Section 7), and both change together.

- (b), active now: "RelicTek has asked for the stage-2 archive and a tools snapshot to run the offline verifier
  before its final approval; it has not run it yet."
- (a), after its report arrives: "RelicTek reports that on <DATE> it ran the offline verifier of the stage-2 tools
  snapshot on the stage-2 counted record on its own machine, with Node.js <VERSION>, and that the verifier exited 5
  with output identical to the shipped counted-s2-20261207-6e77ac.verify.txt. This is RelicTek's report to Ferrum;
  Ferrum did not observe that run."

## Files

The file set is the one listed, with size and SHA-256 for every file, in the record's own `README.md` table and in
`MANIFEST_SHA256.txt` (also Table 13 of the report). As of the frozen set of 10 December 2026: 49 files, about
119.5 MB. Of these, 46 files total 119,293,597 bytes; the other three (the report, the README and the manifest)
change size whenever the report is replaced, and the manifest covers them. PLACEHOLDER: the table and totals are
regenerated at assembly (the report's final file name is `Ferrum_RelicTek_ledger_gate_joint_report.pdf`, and
`ledger_gate_stage2_results.md` gets this record's DOI).

- Stage 1 stays in the record.
- The five stage-2 development records stay out; the report says that Table 6 cannot be checked from the record's
  files and gives the hash of each record's `SHA256SUMS`.
- The stage-2 record's `signer/agreements.txt`, inside the sealed archive, contains both authors' e-mail addresses.
  Both authors consented in writing to their addresses being public in the file: RelicTek on 10 December 2026,
  confirmed in one line the same day at 20:54Z, and Vyom Kulshrestha on 11 December 2026. The file is published as
  sealed.
- The harness key: RelicTek stated on 10 December 2026 that it was rotating or retiring the key on its side.
- As in the second draft, the boot image is not in the record (its SHA-256 is pinned in the report and the README),
  and the after-run stage-1 outputs are in it as reports a reader can read but not rerun from it.
