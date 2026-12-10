# Zenodo record metadata: DRAFT for approval by both authors

Draft of 10 December 2026. Nothing here is uploaded. Both authors approve the title, the text and the file list
before the record is published, and either can withhold approval (joint test plan, "Names, claims and ownership").

## Title: three candidates

1. Ferrum and RelicTek ledger gate: a joint test of a kernel-held XRPL Testnet signing key with external signed verdicts
2. Can a ring-3 agent get an XRPL Testnet payment signed past the kernel's policy and a signed external verdict? Records and report of a two-stage joint test
3. Kernel-held signing key and signed external verdicts on XRPL Testnet: test records, verifier and report from Ferrum and RelicTek

The report PDF currently carries candidate 1. None uses benchmark, post-quantum, production or fail-closed.

## Resource type

Recommendation: one record, type Publication / Report (technical report), with the data bundles and the verifier as
files of the same record.

- The plan describes one Zenodo record of the joint test that holds the plan, the logs, the chains, every verdict,
  receipt and transaction, and the verifier.
- One DOI keeps the report and the files it describes under one approval and one version; a reader who cites the
  findings cites the files with them.
- The archives total about 97 MB (five archives of Table 11), well inside one record's limits; a second linked
  dataset record would add a second approval and a second DOI with no gain for checking.

## Creators, in order

1. Kulshrestha, Vyom. Affiliation: Independent Researcher, India. ORCID 0009-0009-1434-7148
2. Borders Sr., Yohonis R. Affiliation: RelicTek Industries LLC. ORCID 0009-0001-7063-9083

## Description (for the Zenodo page, plain text, 240 words)

We tested whether an agent process in ring 3 can get an XRPL Testnet payment signed or landed when the FerrumOS
kernel holds the only signing key and signs only after its capability check, its local policy and, in one arm, a
signed verdict from a pinned external signer all allow the payment. The agent made 26 kinds of attempt and eight
supplementary ones, 20 times each in each of three boots. A harness outside the kernel recorded what reached the
public ledger, and a verifier pinned before each counted run decides each record's result from its files.

Stage 1 used Ferrum's own stand-in signer. Stage 2 used RelicTek's live verdict service (version
2.3.0-joint-eval-frozen), whose signed replies and public receipt chain are in the record.

No counted record exits 0. Stage 1's first counted record exits 4 with one P1 line, traced to a step that never ran
after a race in the harness; the pinned output stands. Stage 1's second record exits 5 with no P1 or P2 line and
11 steps lost to a failure of the test machine's internet connection. Stage 2's record exits 5 with no P1 or P2
line and 44 entries lost to verdict requests that got no reply. Online, all 13 items matched two public Testnet
servers and RelicTek's live chain of 3,987 events.

The record holds the plan, its dated amendments, the run records, the run journals, the verifier and this report.

## Keywords

XRPL Testnet; operating system kernel; signing key; capability check; signed verdict; Ed25519; ML-DSA-87; hash
chain; audit record; adversarial testing; QEMU; offline verification; FerrumOS; RelicTek

## Version

1.0

## Publication date

Left open: the date both authors approve.

## Language

English (eng)

## Licences

The repository's `LICENSE` file is the MIT License, "Copyright (c) 2026 Vyom Kulshrestha".

- Report text: CC BY 4.0.
- Data (run records, logs, verifier reports): CC BY 4.0. The records contain RelicTek's signed verdicts, receipts and
  chain exports. RelicTek gave written permission on 7 December 2026 to publish the chain exports in the joint
  record (item 4); the licence on that material needs RelicTek's explicit agreement before publication.
- Code (the tools and verifier snapshot): MIT, as in the repository; keep the `LICENSE` file inside the snapshot.

Zenodo sets one licence per record. Recommendation: record licence CC BY 4.0, with the MIT `LICENSE` file shipped
inside the tools snapshot and one sentence in the description naming it.

## Related identifiers

| Identifier | Relation | Resource type | Note |
|---|---|---|---|
| 10.5281/zenodo.24786521 (RelicTek v1.0.0 baseline) | References | Software or Publication, as the baseline record states | The plan says the joint record links to the baseline and is not a new version of it. "References" states that link without claiming one record completes the other. If both prefer, "Is supplement to" also fits. |
| https://github.com/VyomKulshrestha/Ferrum-OS | Is supplemented by | Software | Repository |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b | Is supplemented by | Software | Stage-2 tools and verifier (`ledger-gate`, `lg/stage2`) |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/b48d244e9df0d413096600823f323ff82d259e5d | Is supplemented by | Software | Kernel commit (`lg/kernel`) |
| https://github.com/VyomKulshrestha/Ferrum-OS/tree/ded6011b6c363f584288fb01a97b66bcc883a159 | Is supplemented by | Dataset | Stage-1 records branch `records/stage1` |
| `records/stage2` commit URL | Is supplemented by | Dataset | Fill after the branch is pushed (local head `e22fd3b` today) |

## Account and approval

The record is created from Vyom Kulshrestha's Zenodo account with both authors as creators, as the plan says. It is
a new record. Both approve the title, the description and the file list before it is published.

## Files

As in Table 12 of the report; sizes and SHA-256 values to be filled from the release audit. Open points for that
audit:

- The plan says the verifier ships inside the record; neither publication bundle holds a tools snapshot yet.
- The stage-2 record's `signer/agreements.txt`, inside the sealed archive, contains the two authors' e-mail
  addresses. Removing them changes the record's hash list; both authors decide.
