# Changes from the second draft to the final candidate of the joint report

Second draft: `Ferrum_RelicTek_ledger_gate_joint_report_DRAFT2_2026-12-11.pdf` (SHA-256
`8e498daec79c93115e9ca96be079d8506c0b7125edaff70a116d2bb083cb1cc8`), unchanged.
Final candidate: `Ferrum_RelicTek_ledger_gate_joint_report_FINAL_CANDIDATE_2026-12-11.pdf`, built from the same
source that will build the final report.

Every change comes from RelicTek's reply of 10 December 2026 at 20:54Z, from Vyom Kulshrestha's decisions of
11 December 2026, or from Ferrum's dry-run scripts and logs of 4 to 6 December 2026. Checked against a line diff
of the two sources: 15 hunks, all listed below and nothing else. The abstract, every table (Table 13 included) and
every number of the results are unchanged.

Count: 18 changed or added sentences in the printed text (items 1 to 18), plus four changes that do not print
(items A to D).

## Not printed

- A. A settings block at the top of the source: a switch that builds either the final candidate (banner) or the
  final (no banner); the date printed on the title page and in the header; and the one sentence about RelicTek's
  own verifier run, with its two prepared versions (item 12).
- B. PDF title and subject metadata: "(DRAFT 2)" and "draft 2 for final approval by both authors" become "(final
  candidate)" and "final candidate, not yet approved for publication" in the candidate; the final build carries the
  title alone and "Technical report".
- C. A label on the paragraph "What Ferrum was trusted for", so that Section 10 can point to it.
- D. Two comments marking placeholders: the note on Table 13 (removed once the table is regenerated) and reference
  [8] with the matching sentence of Section 9 (completed once `records/stage2` is pushed).

## Title page and running header

1. Header. Old: "DRAFT 2 for final approval by both authors, 11 December 2026". New (candidate): "FINAL
   CANDIDATE, 11 December 2026". In the final build: "Technical report, <date>".
2. Date line. Old: "Technical report, draft 2 of 11 December 2026". New: "Technical report, 11 December 2026" (the
   publication date in the final build).
3. Banner. Old: "DRAFT 2 for final approval by both authors. Not published. The file set awaits the authors' open
   decisions." New (candidate only): "FINAL CANDIDATE, not yet approved for publication." The final build has no
   banner.

## Section 7, "Redirects"

4. Old: "The client used for RelicTek's dry runs of 4 to 6 December, which also sent the harness key, is not in
   any record, and its redirect setting is not established." New: "The dry runs against RelicTek's service of 4 to
   6 December were made with Ferrum's own scripts, which are not in the record."
5. New: "Each sends its requests with the runtime's default fetch, with no redirect option, which follows
   redirects; every request went to https://relicagentarmor.com (no www), to the verdict URL, the chain export or
   the DID document."
6. New: "That includes the keyed revoke and restore requests: four on 4 December, with a key in an Authorization
   header, and four on 6 December, with the harness key in its own header."
7. New: "The dry runs' logs keep the final status only (200 or 4xx for every keyed request, and no 3xx in any
   log), not the URL that answered, so they cannot show whether a redirect occurred."
8. Old: "The assumption that only the harness and RelicTek hold the harness key therefore rests on RelicTek's item
   2, on that statement, and, for the dry runs of 4 to 6 December, whose URLs no record holds, on no redirect
   having occurred, which the records cannot show." New: "The assumption that only the harness and RelicTek hold
   the harness key therefore rests on RelicTek's item 2, on that statement, which also covers the URL the dry runs
   used, and on no redirect having occurred, which neither the records nor the dry runs' logs can show."
9. Old: "Both sides agreed on 10 December 2026 to retire the harness key after the test; this report does not
   state that it has been retired." New: "Both sides agreed on 10 December 2026 to retire the harness key after the
   test, and RelicTek stated the same day that it was rotating or retiring the key on its side."
10. New: "This report does not state that the key no longer works, which was not tested, or that Ferrum has
    retired its copy."

## Section 7, "What Ferrum was trusted for"

11. Old: "Ferrum wrote and ran the verifier, the online re-check and the self-tests; RelicTek has asked for the
    stage-2 archive and a tools snapshot to run the offline verifier before its final approval; it has not run it
    yet." New: "Ferrum wrote and ran the verifier, the online re-check and the self-tests."
12. New, as its own sentence, and the only place in the report that states RelicTek's own verifier run: in the
    candidate, "RelicTek has asked for the stage-2 archive and a tools snapshot to run the offline verifier before
    its final approval; it has not run it yet." Once RelicTek reports its run, it becomes: "RelicTek reports that
    on <date> it ran the offline verifier of the stage-2 tools snapshot on the stage-2 counted record on its own
    machine, with Node.js <version>, and that the verifier exited 5 with output identical to the shipped
    counted-s2-20261207-6e77ac.verify.txt. This is RelicTek's report to Ferrum; Ferrum did not observe that run."

## Section 7, "Not checked for this report"

13. Old: "The online re-checks and the tamper self-tests were not rerun for this draft." New: "The online
    re-checks and the tamper self-tests were not rerun for this report."

## Section 9, contents of the record

14. Old: "Vyom Kulshrestha consents to his address being public in the file, and RelicTek agreed on 10 December
    2026 to publish the file as sealed, addresses included, so that the journaled hash of SHA256SUMS stays intact."
    New: "Both authors consented in writing to their addresses being public in the file: RelicTek on 10 December
    2026, confirmed in one line the same day at 20:54Z, and Vyom Kulshrestha on 11 December 2026."
15. Old: "Like every file of the record, it is published only with both authors' final approval of the file
    list." New: "The file is published as sealed, so the journaled hash of SHA256SUMS stays intact."

## Section 10, roles and ownership

16. Old: "We agreed the plan and the stage-2 amendment together and review this report together." New: "We agreed
    the plan and the stage-2 amendment together and reviewed this report together."
17. New: "RelicTek approved the title and text of the second draft of this report on 10 December 2026; its own run
    of the offline verifier is stated in Section 7."
18. New: "Both authors approve the final file list before the record is published."

## Placeholders still in the final candidate

- The publication date (title page and header).
- Item 12, RelicTek's own verifier run.
- The note on Table 13, Table 13 itself and the totals of Section 9, regenerated from the final manifest.
- Section 9's sentence on `records/stage2` and reference [8], completed after the push.
