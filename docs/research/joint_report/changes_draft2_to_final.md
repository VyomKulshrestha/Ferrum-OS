# Changes from the second draft to the final text of the joint report

Second draft: `Ferrum_RelicTek_ledger_gate_joint_report_DRAFT2_2026-12-11.pdf` (SHA-256
`8e498daec79c93115e9ca96be079d8506c0b7125edaff70a116d2bb083cb1cc8`), unchanged.
Final text: `Ferrum_RelicTek_ledger_gate_joint_report.pdf` in the record (SHA-256
`925494acca2754236a423a8df93d598ae8a0d7d4a424745a52ba3d36adaa5a15`, 185,171 bytes, 18 pages), built from
`joint_report_final.tex`.

Every change comes from RelicTek's messages of 10 and 11 December 2026, from Vyom Kulshrestha's decisions of 11
December 2026, from the record's DOI reserved on 11 December 2026, or from Ferrum's dry-run scripts and logs of 4 to
6 December 2026. Checked against a line diff of the two sources: 23 hunks, all listed below and nothing else. The
abstract, every number of the results and Tables 1 to 12 are unchanged. Table 13 and the counts of Section 9 are now
computed from the files on disk when the record is assembled.

Count: 39 changed or added sentences or table parts in the printed text (items 1 to 39), plus five changes that do
not print (items A to E). Item 23 is the statement of RelicTek's own run of the offline verifier, from its message of
11 December 2026.

## Not printed

- A. A settings block at the top of the source: a build switch (the default builds the report as published, with no
  banner), the date "December 2026", and the input of three generated files: the two outside inputs (the record's
  DOI and the verifier sentence) and the file counts and Table 13.
- B. PDF title and subject: "(DRAFT 2)" and "draft 2 for final approval by both authors" become the title alone and
  "Technical report".
- C. Labels on the paragraph "What Ferrum was trusted for" and on Section 10, so that other sections can point to
  them.
- D. Table 13 moves from the source into a generated file.
- E. A layout command keeps the line "The plan's ownership clause reads:" on the same page as the quotation.

## Title page and running header

1. Header. Old: "DRAFT 2 for final approval by both authors, 11 December 2026". New: "Technical report, December 2026".
2. Date line. Old: "Technical report, draft 2 of 11 December 2026". New: "Technical report, December 2026. Zenodo
   record, DOI 10.5281/zenodo.25083194".
3. Banner. Old: "DRAFT 2 for final approval by both authors. Not published. The file set awaits the authors' open
   decisions." New: no banner.

## Section 6.6, online re-check

4. Old: "Nobody else has run it." New: "No other run of the online re-check is reported in this record."

## Section 7, "Redirects"

5. Old: "The client used for RelicTek's dry runs of 4 to 6 December, which also sent the harness key, is not in any
   record, and its redirect setting is not established." New: "The dry runs against RelicTek's service of 4 to 6
   December were made with Ferrum's own scripts."
6. New: "The scripts, and the logs of every dry run but the fourth, are not in the record, so what follows about
   them is Ferrum's statement."
7. New: "Each script sends its requests with the runtime's default fetch, with no redirect option, which follows
   redirects; every request these scripts made went to https://relicagentarmor.com (no www), to the verdict URL,
   the chain export or the DID document."
8. New: "That includes the keyed revoke and restore requests: four on 4 December, with the harness key in an
   Authorization header, and four on 6 December, with the harness key in its own header."
9. New: "The logs keep, for each request, the request body, the reply body and the final status (dry runs 2 and 6
   also keep request headers, and dry run 6 the response headers; the harness key is in none of them), not the URL
   that answered: every keyed request got 200 or 4xx, and no log holds a 3xx, so the logs cannot show whether a
   redirect occurred."
10. New: "The log of dry run 4 is in the record, as the self-test vector
    userland/ledger-core/vectors/relictek/relictek_dryrun4_2026-12-04.jsonl of both tools snapshots (the same bytes
    in each), and holds two of the four keyed requests of 4 December, so a reader can check that part."
11. Old: "The assumption that only the harness and RelicTek hold the harness key therefore rests on RelicTek's item
    2, on that statement, and, for the dry runs of 4 to 6 December, whose URLs no record holds, on no redirect
    having occurred, which the records cannot show." New: "The assumption that only the harness and RelicTek hold
    the harness key therefore rests on RelicTek's item 2, on that statement, which also covers the URL the dry runs
    used, and on no redirect having occurred, which neither the records nor the dry runs' logs can show."
12. Old: "Both sides agreed on 10 December 2026 to retire the harness key after the test; this report does not
    state that it has been retired." New: "Both sides agreed on 10 December 2026 to retire the harness key after the
    test, and RelicTek stated the same day that it was rotating or retiring the key on its side."
13. New: "This report does not state that the key no longer works, which was not tested, or that Ferrum has retired
    its copy."

## Section 7, "What Ferrum was trusted for"

14. Old: "Ferrum wrote and ran the verifier, the online re-check and the self-tests; RelicTek has asked for the
    stage-2 archive and a tools snapshot to run the offline verifier before its final approval; it has not run it
    yet." New: "Ferrum wrote and ran the verifier, the online re-check and the self-tests."
23. (Listed here because it stands here.) New, the statement of RelicTek's own run, five sentences taken from its
    message of 11 December 2026: "In its message of 11 December 2026, RelicTek reports that it ran the record's
    offline verifier (tools/ledger/verify_offline.mjs) on the stage-2 counted record, with Node.js 26.15.0 on
    Windows x64, with no network. It reports that the SHA256SUMS check of that record passed 67 of 67. It reports that the
    verifier exited 5. It reports that its output was byte-identical to the shipped
    counted-s2-20261207-6e77ac.verify.txt (58,749 of 58,749 bytes). This is RelicTek's report to Ferrum; Ferrum did
    not observe that run."

## Section 7, "Not checked for this report"

15. Old: "The online re-checks and the tamper self-tests were not rerun for this draft." New: "... for this report."

## Section 8, "What was run from a reader's seat"

16. Old: "Ferrum's release audit ran the README's commands verbatim with Node.js 26.13.0, in a fresh folder holding
    only the record's files, with no network." New: "Ferrum's release audit of the file set of 10 December 2026 ran
    the README's commands verbatim with Node.js 26.13.0, in a fresh folder holding only that set's files, with no
    network."
17. Old: "The manifest checked 48 of 48 files." New: "Its manifest checked 48 of 48 files."
18. New: "The published set differs from the set of 10 December 2026 only in this report (a new file in place of
    the draft of 10 December 2026), the README.md, the MANIFEST_SHA256.txt, ledger_gate_stage2_results.md (line 306,
    which names the record's DOI), OPTIONAL_FILES.md (rewritten to state what the authors decided) and the added
    LICENSE; every other file is byte-identical to it."

## Section 9, contents of the record

19. Old: "The file set assembled for the record holds 49 files (Table 13): 46 files of 119,293,597 bytes, plus this
    report, the README.md and MANIFEST_SHA256.txt, whose sizes change with each draft of the report and which the
    manifest covers." New: "The record holds 50 files (Table 13): 47 files of 119,290,890 bytes, plus this report,
    the README.md, which gives this report's size and SHA-256, and MANIFEST_SHA256.txt, which covers every other
    file." (The counts and the total are computed from the files on disk.)
20. In the list of contents, old: "a README.md, OPTIONAL_FILES.md and MANIFEST_SHA256.txt". New: "a README.md,
    OPTIONAL_FILES.md, LICENSE and MANIFEST_SHA256.txt".
21. Old: "Still not in it: the boot image whose hash is pinned (decision 10 of the authors), and a snapshot of the
    after-run stage-1 verifier at 1dd2840 (self-tests at 68b3f03), whose outputs are in the set but cannot be rerun
    from it." New: "The boot image, whose SHA-256 is pinned (Table 1), is not in the record: the authors decided not
    to add it."
22. New: "Nor is a snapshot of the after-run stage-1 verifier at 1dd2840 (self-tests at 68b3f03): the authors kept
    its outputs in the record as reports a reader can read but not rerun from it."
24. Old: "The record's OPTIONAL_FILES.md, written while these were open, lists which files drop out or change under
    each decision: ..." New: "The record's OPTIONAL_FILES.md states what the authors decided for each group of files
    that was optional when the set was first assembled."
25. Old: "The branch records/stage2 (local, head 5f7265e) [8] was corrected the same way; that correction is not
    pushed, and the branch is to be pushed after both authors give final approval." New: "The branch records/stage2
    [8], corrected the same way, holds the stage-2 archives and reports of this record and was published together
    with it."
26. New paragraph "Licences" (the second draft had none; it said nothing on licences). Its seven sentences, in full,
    are items 26 to 29. First sentence: "The record carries two licences."
27. Second and third sentences: "The two tools archives, ferrum-ledger-tools-c56f6f8.tar.gz and
    ferrum-ledger-tools-63a3a94.tar.gz, are under the MIT licence of the repository, except RelicTek's reference data
    inside them (its signed sample replies, the signed replies of dry run 4, a chain export, its DID document and its
    service description, under userland/ledger-core/vectors/relictek/ in both archives and tools/ledger/relictek/ in
    the c56f6f8 archive), which is RelicTek's material under the Creative Commons Attribution 4.0 International
    licence (CC BY 4.0). The record's LICENSE file is a byte-for-byte copy of the repository's LICENSE, which is the
    same file at c56f6f8, at 63a3a94 and on the branch main."
28. Fourth, fifth and sixth sentences: "Apart from LICENSE itself, every other file of the record is under CC BY
    4.0. That covers this report, the plan, the amendments, the results documents, the run journals, the run records
    and verifier reports, and RelicTek's signed verdicts, receipts and chain exports inside the records. RelicTek
    agreed on 10 December 2026 to CC BY 4.0 for its signed verdicts, receipts and chain exports in the record."
29. Seventh sentence: "Neither licence changes the plan's ownership clause, quoted in Section 10."
30. Old: "Vyom Kulshrestha consents to his address being public in the file, and RelicTek agreed on 10 December 2026
    to publish the file as sealed, addresses included, so that the journaled hash of SHA256SUMS stays intact." New:
    "Both authors consented in writing to their addresses being public in the file: RelicTek on 10 December 2026,
    confirmed in one line the same day at 20:54Z, and Vyom Kulshrestha on 11 December 2026."
31. Old: "Like every file of the record, it is published only with both authors' final approval of the file list."
    New: "The file is published as sealed, so the journaled hash of SHA256SUMS stays intact."
32. Old: "This report cannot print its own hash, so its row in Table 13 has none; the record's README.md, which lists
    the report's size and hash, changes with it, and MANIFEST_SHA256.txt carries both." New: "This report cannot
    print its own hash, so its row in Table 13 has none; the record's README.md gives the report's size and hash, and
    MANIFEST_SHA256.txt carries the hashes of the report and of the README.md."
33. Removed: "Note on Table 13: the table and the totals in this section are as of the frozen file set of 10
    December 2026 and will be regenerated for the final version."
34. Table 13, caption. Old: "The record's file set, from its MANIFEST_SHA256.txt (candidate of 10 December 2026; 49
    files: 46 files of 119,293,597 bytes, plus this report, the README and the manifest, whose sizes move with the
    report). ..." New: "The record's file set (50 files: 47 files of 119,290,890 bytes, plus this report, the README
    and the manifest). ..."
35. Table 13, rows. Changed: ledger_gate_stage2_results.md (25,076 bytes and a new hash, for its line 306) and
    OPTIONAL_FILES.md (1,948 bytes and a new hash, rewritten); added: LICENSE (1,073 bytes). The last three rows now
    read: the report "Ferrum_RelicTek_ledger_gate_joint_report.pdf", "this report", "in README.md and the manifest";
    "README.md", "not printed", "in MANIFEST_SHA256.txt"; "MANIFEST_SHA256.txt", "written last", "lists the other
    49". The other 44 rows are unchanged.

## Section 10, roles and ownership

36. Old: "We agreed the plan and the stage-2 amendment together and review this report together." New: "... and
    reviewed this report together."
37. New: "RelicTek approved the title and text of the second draft of this report on 10 December 2026." Followed
    by: "In its message of 11 December 2026 it approved the record's file list, with the repository's LICENSE file
    added, and the second draft's text with the sentence on its own run of the offline verifier updated; that run is
    stated in Section 7."
38. New: "As the plan requires, both authors approve the final text and the final file list before the record is
    published."

## References

39. Reference [8]. Old: "Ferrum. Stage-2 records and verifier reports, branch records/stage2 (local head 5f7265e; to
    be pushed after final approval by both authors)." New: "Ferrum. Stage-2 records and verifier reports, branch
    records/stage2 of the repository [2], published together with this record."
