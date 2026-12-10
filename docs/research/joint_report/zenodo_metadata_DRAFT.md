# Zenodo record metadata: DRAFT for approval by both authors

Draft of 10 December 2026. Nothing here is uploaded. Both authors approve the title, the text and the file list
before the record is published, and either can withhold approval (joint test plan, "Names, claims and ownership").
Decisions still open are listed in `open_decisions_for_authors.md`.

## Title: three candidates

1. Ferrum and RelicTek ledger gate: a joint test of a kernel-held XRPL Testnet signing key with external signed verdicts
2. Ledger gate joint test: ring-3 attempts to get XRPL Testnet payments signed past a kernel policy and an external signed verdict
3. Kernel-held signing key and external signed verdicts on XRPL Testnet: Ferrum's stand-in signer test and the joint test with RelicTek's verdict service

Candidate 2 says most exactly what was tested and does not depend on whether stage 1 stays in the record (decision 9).
The report PDF carries candidate 1 only as a placeholder; the choice is open (decision 13). None uses benchmark,
post-quantum, production or fail-closed.

## Resource type

Recommendation (to be decided with decision 9): one record, type Publication / Report (technical report), with the data bundles and the verifier as
files of the same record.

- The plan describes one Zenodo record of the joint test that holds the plan, the logs, the chains, every verdict,
  receipt and transaction, and the verifier.
- One DOI keeps the report and the files it describes under one approval and one version; a reader who cites the
  findings cites the files with them.
- The five archives total about 97 MB; a second linked dataset record would add a second approval and a second DOI
  with no gain for checking.

## Creators, in order

1. Kulshrestha, Vyom. Affiliation: Independent Researcher, India. ORCID 0009-0009-1434-7148
2. Borders Sr., Yohonis R. Affiliation: RelicTek Industries LLC. ORCID 0009-0001-7063-9083 (form to be confirmed by
   him)

## Description (for the Zenodo page, plain text, 248 words)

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

## Keywords

XRPL Testnet; operating system kernel; signing key; capability check; signed verdict; Ed25519; ML-DSA-87; hash
chain; audit record; adversarial testing; QEMU; offline verification; FerrumOS; RelicTek

## Version

1.0

## Publication date

Left open: the date both authors approve.

## Language

English (eng)

## Licences (proposal for both authors)

The repository's `LICENSE` file is the MIT License, "Copyright (c) 2026 Vyom Kulshrestha".

- Report text: CC BY 4.0.
- Data (run records, logs, verifier reports): CC BY 4.0. The records contain RelicTek's signed verdicts, receipts and
  chain exports. RelicTek gave written permission on 7 December 2026 to publish the exports in the joint record
  (item 4); that permission is not a licence, and the licence on that material needs RelicTek's agreement.
- Code (the two tools and verifier snapshots in the record, at `c56f6f8` and `63a3a94`): MIT, as in the repository.
  Neither snapshot contains a `LICENSE` file; the repository's `LICENSE` sits at its root (present at both commits).
  Whether to add a copy of it to the record is part of the licence decision.

How these are entered on the upload form is to be settled when the record is created.

## Related identifiers

| Identifier | Relation | Resource type | Note |
|---|---|---|---|
| 10.5281/zenodo.24786521 (RelicTek v1.0.0 baseline) | open: "References" or "Is supplement to" | as the baseline record states | The plan says the joint record links to the baseline and is not a new version of it. |
| https://github.com/VyomKulshrestha/Ferrum-OS | Is supplemented by | Software | Repository |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b | Is supplemented by | Software | Stage-2 tools and verifier |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/b48d244e9df0d413096600823f323ff82d259e5d | Is supplemented by | Software | Pinned kernel commit |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/f39a551e217a1dce1abefdba998a125f425deb6a | Is supplemented by | Dataset | Stage-1 records branch `records/stage1`, corrected head of 10 December (first published at `ded6011` on 7 December; the correction added a `.gitattributes` so the checksum list verifies on a fresh clone, and the first record's pinned reports; the archives did not change) |
| `records/stage2` commit URL | Is supplemented by | Dataset | Fill after the branch is pushed (local head `5f7265e` today, not pushed) |

## Account and approval

The record is created from Vyom Kulshrestha's Zenodo account with both authors as creators, as the plan says. It is
a new record. Both approve the title, the description and the file list before it is published.

## Files

The file set is the one listed, with size and SHA-256 for every file, in the record's own `README.md` table and in
`MANIFEST_SHA256.txt` (also Table 13 of the report): 49 files, about 119.5 MB. Of these, 46 files total
119,293,561 bytes; the other three (the report, the README and the manifest) change size whenever the report is
replaced, and the manifest covers them. Which files drop out or change under
each open decision is in the record's `OPTIONAL_FILES.md`. The stage-2 record's `signer/agreements.txt`, inside the
sealed archive, contains both authors' e-mail addresses; the choice is listed in `open_decisions_for_authors.md`.
