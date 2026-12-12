# Decisions of the two authors (revision 3)

Revision 3, last updated 12 December 2026. Every decision of the earlier lists, with what was decided, when and by
whom. "RelicTek" stands for Yohonis R. Borders Sr. of RelicTek Industries LLC; dates are those of the written answers
(RelicTek's messages of 10 December 2026 at 18:31:44Z and 20:54:03Z and of 11 December 2026 at 16:54:00Z; Vyom
Kulshrestha's decisions of 11 December 2026).

## Still open

- Both authors' approval of the final text and of the final file list (plan, line 173). RelicTek approved the
  second draft's text with the verifier sentence updated and the file list with `LICENSE` added (11 December 2026);
  it has not seen the final text. Both.
- Pushing `records/stage2` together with publication, at local head `f542c53` (README brought in line with the
  final set on 12 December 2026). Vyom Kulshrestha.

## Settled

| # | Decision | Decided | When and by whom |
|---|---|---|---|
| 1 | E-mail addresses in the sealed `signer/agreements.txt` | Published as sealed, addresses included | RelicTek 10 December 2026 (agreed at 18:31Z, confirmed in one line at 20:54Z, confirmed again 11 December 2026); Vyom Kulshrestha 11 December 2026 |
| 2 | Local paths of the test machine in logs, reports and the tools snapshots | Accepted as listed in the README | RelicTek 10 December 2026 (fine as documented); Vyom Kulshrestha 11 December 2026 |
| 3 | Licences | Two licences: MIT for the two tools archives, except RelicTek's reference data inside them (`userland/ledger-core/vectors/relictek/` in both, `tools/ledger/relictek/` in c56f6f8), which is RelicTek's material under CC BY 4.0; a copy of the repository's `LICENSE` as a file of the record; CC BY 4.0 for every other file except `LICENSE` itself, RelicTek's signed verdicts, receipts and chain exports included; Background IP clause untouched | RelicTek 10 December 2026 (CC BY 4.0 for its material); Vyom Kulshrestha 11 December 2026 (add the licence file) |
| 4 | Relation to the v1.0.0 baseline (10.5281/zenodo.24786521) | "References" | RelicTek 10 December 2026; Vyom Kulshrestha 11 December 2026 |
| 5 | Working role names in Ferrum's own documents and the tools snapshots | Left as dated, with the README's statement that they name no separate party | RelicTek 10 December 2026 (fine as documented); Vyom Kulshrestha 11 December 2026 |
| 6 | The cancelled host session of the first stage-2 counted run | The sentence in Section 6.3 stays as it is | Vyom Kulshrestha 11 December 2026 |
| 7 | RelicTek's after-run confirmation of the freeze | Confirmed in writing; Sections 4, 7 and 10 say so as RelicTek's statement | RelicTek 10 December 2026 |
| 8 | Redirects and the harness key | RelicTek: its verdict endpoint issues no 3xx from its request handler or proxy. Key: both sides agreed to retire it; RelicTek stated on 10 December 2026 that it was rotating or retiring it on its side. The dry-run client's redirect setting is now stated from Ferrum's scripts (the runtime's default, which follows redirects) | RelicTek 10 December 2026; the dry-run statement Ferrum's, 11 December 2026 |
| 9 | Stage 1 in the joint record | One record holding both stages, both authors as creators | RelicTek 10 December 2026; Vyom Kulshrestha 11 December 2026 |
| 10 | Development records and boot image | Development records left out (the report gives their hashes); boot image not added | RelicTek 10 December 2026 (development records); Vyom Kulshrestha 11 December 2026 (both) |
| 11 | RelicTek runs the verifier before approving | Run reported: Node.js 26.15.0 on Windows x64, no network; `SHA256SUMS` 67 of 67; exit 5; output byte-identical to the shipped `counted-s2-20261207-6e77ac.verify.txt` (58,749 of 58,749 bytes). Stated in Section 7 of the report and in the README as RelicTek's report, not observed by Ferrum | RelicTek, message of 11 December 2026 (16:54Z); files shared by Vyom Kulshrestha 10 December 2026 (19:37Z) |
| 12 | Naming the hosting platform and the database | General wording kept | RelicTek 10 December 2026 |
| 13 | Title | Candidate 1 | Preferred by RelicTek 10 December 2026; chosen by Vyom Kulshrestha 11 December 2026 |
| 14 | RelicTek's name, affiliation and ORCID | As printed | RelicTek 10 December 2026 |
| 15 | Baseline record's title and creators | As the record page shows them (read on 11 December 2026), matching RelicTek's citation | RelicTek 10 December 2026; record page read 11 December 2026 |
| 16 | Role phrases in dated public documents | Left as dated | RelicTek 10 December 2026 (fine as documented); Vyom Kulshrestha 11 December 2026 |
| 17 | Pushing `records/stage2` | With publication, at the local head named above; the push itself is the open item above | RelicTek 10 December 2026 (after final approval); Vyom Kulshrestha 11 December 2026 |
| 18 | After-run stage-1 outputs | Kept as reports a reader can read but not rerun from the record | Vyom Kulshrestha 11 December 2026 |
| 19 | RelicTek's written statements of 10 and 11 December as files of the record | Not added; the report states what they establish | Vyom Kulshrestha 11 December 2026 |
| 20 | The record's DOI | 10.5281/zenodo.25083194, reserved on Zenodo on 11 December 2026 | Vyom Kulshrestha 11 December 2026 |
| 21 | `OPTIONAL_FILES.md` | Kept, rewritten as a statement of what was decided for each optional group; the set has 50 files | Ferrum, 12 December 2026; RelicTek approved a file list of 49 files or 50 with `LICENSE` (11 December 2026) |
| 22 | The final file list | 50 files, `LICENSE` included, assembled on 12 December 2026 | RelicTek approved it on 11 December 2026 ("49-file set, or 50 if you include the repository LICENSE file"); Vyom Kulshrestha's approval with the final text |
