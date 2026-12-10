# Changes from draft 1 to DRAFT 2 of the joint report

Draft 1: `joint_report.tex`, built as `Ferrum_RelicTek_ledger_gate_joint_report_DRAFT_2026-12-10.pdf` (178,425
bytes, SHA-256 `b40f0142465d27579ffad5b2357746489acf9977397ff5f982015449e5fc9d52`), unchanged.
DRAFT 2: `joint_report_r2.tex`, built as `Ferrum_RelicTek_ledger_gate_joint_report_DRAFT2_2026-12-11.pdf`.

Every change comes from RelicTek's reply of 10 December 2026, from Ferrum's decisions in answer to it (those of 11
December 2026 included), or from the baseline record's Zenodo page, read on 11 December 2026. In this file, "answer N" means the numbered answer N in
RelicTek's reply. Checked with `diff joint_report.tex joint_report_r2.tex`: 20 hunks, all listed below and nothing
else. Table 13, its rows and the file totals are unchanged. The abstract is unchanged. The draft-1 files are
left as they were.

Count: 33 changed or added sentences in the printed text (items 1 to 33), plus six changes that do not print as
sentences (items A to F).

## Not printed as sentences

- A. Source comment, line 1: "DRAFT for approval by both authors." becomes "DRAFT 2 for final approval by both authors."
- B. Source comment, line 2: "tectonic joint_report.tex" becomes "tectonic joint_report_r2.tex".
- C. PDF title metadata: "(DRAFT)" becomes "(DRAFT 2)".
- D. PDF subject metadata: "draft for approval by both authors" becomes "draft 2 for final approval by both authors".
- E. Layout: Table 6 changes from a fixed float to a top-of-page float, so that its added note does not leave half
  a page empty. Its content and number do not change.
- F. Layout: the space between reference entries is reduced, so the report ends on page 17 and no page holds one
  reference alone.

## Title page and running header

1. Header. Old: "DRAFT for approval by both authors, 10 December 2026". New: "DRAFT 2 for final approval by both
   authors, 11 December 2026".
2. Date line. Old: "Technical report, draft of 10 December 2026". New: "Technical report, draft 2 of 11 December
   2026".
3. Banner, first sentence. Old: "DRAFT for approval by both authors." New: "DRAFT 2 for final approval by both
   authors." The banner's second sentence and the title (candidate 1, preferred by RelicTek on 10 December 2026 and chosen by Vyom Kulshrestha on 11 December 2026) are
   unchanged.

## Section 1, "The baseline record" (the record page, read on 11 December 2026)

4. Old: "RelicTek published an earlier record, its v1.0.0 baseline, on 3 December 2026 under DOI
   10.5281/zenodo.24786521 [1]." New: "An earlier record, which the plan calls the RelicTek v1.0.0 baseline, was
   published on 3 December 2026 under DOI 10.5281/zenodo.24786521 [1]."
5. New: "Its record page lists both authors of this report as creators and holds one file."
6. Old: "That record was not produced by this test." New: "Nothing in it was produced by this test, and this
   report makes no use of its contents."
7. Old: "The record this report describes is a separate record that links to it and is not a new version of it."
   New: "The record this report describes is a separate record that references it and is not a new version of it."

## Section 4, "RelicTek's written confirmations" (answer 1)

8. Old: "They say what would hold during the run; of statements from RelicTek written after the run, we hold
   none." New: "They say what would hold during the run."
9. New: "On 10 December 2026, after the run, RelicTek confirmed in writing that the freeze held from 13:14Z on 7
   December through both counted attempts until after the final chain export at 01:01:42Z on 8 December, with no
   code, key, environment variable or database change, and that it did not know of the restart at 18:29Z until
   Ferrum's message of 8 December."
10. New: "That is RelicTek's written statement; the record does not measure it, and it is not among the record's
    files."
11. Old: "The record carries the text as signer/agreements.txt." New: "The record carries the 16 items as
    signer/agreements.txt."

## Section 6.2, note under Table 6 (answer 9)

12. New: "Note: the authors left these five records out of the record's file set, so this table cannot be checked
    from the record's files."
13. New: "Section 9 gives the hash of each record's SHA256SUMS and says where the records are kept."

## Section 7, "Redirects" (answer 2)

The sentences before these, including "they show no evidence of a redirect and cannot exclude one", are unchanged.

14. New: "The counted record's manifest.json names the verdict URL https://relicagentarmor.com/api/v1/sir/verdict
    and a chain export URL with the same scheme (https) and host (no www); the first development boot's manifest
    names the same two URLs."
15. New: "The harness's keyed revoke and restore requests use that same verdict URL (scripts/verify_ledger_gate.mjs
    lines 1061 to 1062 at c56f6f8 and 955 to 956 at 8a2f26f, in remoteSignerAction)."
16. New: "RelicTek states in writing (10 December 2026) that its verdict endpoint issues no 3xx from its request
    handler or proxy, and that only host-level redirects (http to https, www to the bare host) apply, to callers
    using the wrong scheme or host; by that statement, none is issued for the URL these requests used."
17. Old: "The assumption that only the harness and RelicTek hold the harness key therefore rests on RelicTek's item
    2 and on no redirect having occurred before 6 December, which the records cannot show." New: "The assumption
    that only the harness and RelicTek hold the harness key therefore rests on RelicTek's item 2, on that
    statement, and, for the dry runs of 4 to 6 December, whose URLs no record holds, on no redirect having
    occurred, which the records cannot show."
18. New: "Both sides agreed on 10 December 2026 to retire the harness key after the test; this report does not
    state that it has been retired."

## Section 7, trust paragraphs (answer 1 and RelicTek's request to run the verifier)

19. Old: "Ferrum wrote and ran the verifier, the online re-check and the self-tests; RelicTek has not run them."
    New: "Ferrum wrote and ran the verifier, the online re-check and the self-tests; RelicTek has asked for the
    stage-2 archive and a tools snapshot to run the offline verifier before its final approval; it has not run it
    yet."
20. In the sentence beginning "Resting on RelicTek's signed statements or written confirmations only", old: "that
    nothing changed during the run (item 1, given before the run)". New: "that nothing changed during the run (item
    1, given before the run, and confirmed in writing after it on 10 December 2026)". The rest of the sentence is
    unchanged.

## Section 9, contents of the record (answers 4, 6 and 9, the push of records/stage2, the Table 13 note)

21. New: "The authors left the five stage-2 development records behind Table 6 out of the record, so Table 6 cannot
    be checked from the record's files."
22. New: "Ferrum keeps the five records, with an external hash list for each, on its test machine; they are not
    published."
23. New: "The SHA-256 of each record's SHA256SUMS is:" followed by a list of five lines: dev-s2-20261206-55fa56
    `cc5b986870188339f4b8a7626f77ad18393280b89fbc23420f76e7c6758f098d`; dev-s2-20261206-45c953
    `3907ac8656305ff5690690df73a52c3367faf31eecbe4d0463cc9c935e507d59`; dev-s2-20261206-1e24ec
    `3aff98211783bf7a0b17c718cbf8bda72c50099be4e86404d23bd472662089d7`; dev-s2-20261207-c0425c
    `90ede23607a77d8a28d88064bb337bed58caa88a2f251197d006c2eb50677b36`; dev-s2-20261207-3c60f7
    `413e846a4d97ca95520760a1694b1cffadf39b54372701514c35b899f41b18ee`.
24. Old: "Still not in it: the five stage-2 development records behind Table 6 and the boot image whose hash is
    pinned (decision 10 of the authors), and a snapshot of the after-run stage-1 verifier at 1dd2840 (self-tests at
    68b3f03), whose outputs are in the set but cannot be rerun from it." New: "Still not in it: the boot image whose
    hash is pinned (decision 10 of the authors), and a snapshot of the after-run stage-1 verifier at 1dd2840
    (self-tests at 68b3f03), whose outputs are in the set but cannot be rerun from it."
25. Old: "The record's OPTIONAL_FILES.md lists which files drop out or change under each open decision: stage 1
    kept in or left out, the e-mail addresses in signer/agreements.txt kept or redacted, the development records
    and boot image added or not, and the after-run outputs kept, removed or joined by a third tools snapshot." New:
    "The record's OPTIONAL_FILES.md, written while these were open, lists which files drop out or change under each
    decision: stage 1 kept in or left out (now settled: kept in), the e-mail addresses in signer/agreements.txt
    kept or redacted, the development records (now settled: left out) and boot image added or not, and the
    after-run outputs kept, removed or joined by a third tools snapshot."
26. Old: "The branch records/stage2 (local, head 5f7265e) [8] was corrected the same way; that correction is not
    pushed." New: "The branch records/stage2 (local, head 5f7265e) [8] was corrected the same way; that correction
    is not pushed, and the branch is to be pushed after both authors give final approval."
27. Old: "Whether to keep these as they are is open between the two authors." New: "Vyom Kulshrestha consents to
    his address being public in the file, and RelicTek agreed on 10 December 2026 to publish the file as sealed,
    addresses included, so that the journaled hash of SHA256SUMS stays intact."
28. New: "Like every file of the record, it is published only with both authors' final approval of the file list."
29. New, marked in bold as a note: "Note on Table 13: the table and the totals in this section are as of the frozen
    file set of 10 December 2026 and will be regenerated for the final version."

## Section 10, roles and ownership (answers 1 and 6)

30. Old: "RelicTek operated the verdict service and its receipt chain, published the rule the service applied in
    the run, and gave the 16 written confirmations of 7 December before the counted run; the signed version and
    storage mode of every verdict and receipt matched the pins." New: "RelicTek operated the verdict service and
    its receipt chain, published the rule the service applied in the run, and gave the 16 written confirmations of
    7 December before the counted run, and on 10 December 2026 confirmed in writing that its freeze held through
    both counted attempts; the signed version and storage mode of every verdict and receipt matched the pins."
31. Old: "Stage 1 is Ferrum's own work." New: "Stage 1 is Ferrum's own work under the plan; both authors agreed to
    publish both stages in this one joint record, with both as creators."

## References (answers 5 and 10, the record page, the push of records/stage2)

32. Reference [1]. Old: "RelicTek. v1.0.0 baseline record, published 3 December 2026. DOI 10.5281/zenodo.24786521.
    Title and creators as the record shows them to be added after both authors check them." New: "Borders, Yohonis
    R., Sr. (RelicTek Industries LLC, ORCID 0009-0001-7063-9083) and Kulshrestha, Vyom (FerrumOS). RelicTek–FerrumOS
    Co-Author Cyber-Physical Governance Baseline. Version 1.0.0. Dataset, published 3 December 2026. DOI
    10.5281/zenodo.24786521. Relation of this record to it: References." Title, creators, version, type and date are
    as the record page shows them; the en dash in the title is the record's own.
33. Reference [8]. Old: "(local head 5f7265e; to be pushed after approval)". New: "(local head 5f7265e; to be
    pushed after final approval by both authors)".

## Answers in RelicTek's reply that change nothing in the report

- Answer 3 (licence): the report states no licence; the licence is in the metadata draft.
- Answer 7 (hosting wording) and answer 8 (name, affiliation, ORCID): no change.
- Title (candidate 1, preferred by RelicTek and chosen by Vyom Kulshrestha): the title stays as it was; only the banner, header and date line
  change.
- Role wording and local path notes as documented in the record README: no change in the report.
