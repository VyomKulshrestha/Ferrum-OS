# Ledger gate, stage 2: public run journal

One line is pushed before and after each counted boot (amendment of 7 December 2026, reading 22). Times are UTC and
India time (IST). Nothing is removed from this file; an aborted boot stays journaled as aborted, and a replacement boot
gets the next number.

- Amendment (`docs/research/ledger_gate_amendment_stage2_2026-12-07.md`, branch `docs/ledger-gate-stage2`): `1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7`
- Host tools and verifier: `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b` (branches `ledger-gate` and `lg/stage2`, full CI run `47762053218` and `ledger-gate` CI run `47776637485` green)
- `tools/ledger/pins.json` SHA-256: `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`
- `tools/ledger/pins_stage2.json` SHA-256: `c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf` (Reading 3 / `n1_signer_trace: true`, `allow_retry_429: true`)
- Kernel: `b48d244e9df0d413096600823f323ff82d259e5d`; boot image SHA-256: `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` (CI run `47492549188`)
- Signer: `did:web:relicagentarmor.com`, DID document SHA-256 `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2` (verified again on 7 December 2026 at `13:18:02Z`), service `2.3.0-joint-eval-frozen`, storage mode `POSTGRES_SHARED_SERIALIZED`, maintenance window locked by RelicTek on 7 December 2026 at `13:14Z / 18:44 IST`

## Development boots before the run

- Boot 1 (`dev-s2-20261206-55fa56`, 6 December 2026, pre-final commit `8a2f26f`, 52 requests to RelicTek): harness exited 0, offline verification exited 0 (lost 0, P1 0, P2 0), and `--online` verification under `fd97192` exited 0 (9 items matched, 0 mismatches, 0 could not be checked).
- Boot 2 (`dev-s2-20261206-45c953`, 6 December 2026, commit `fd97192`, fault exercise with injected development faults at C4 rep 1 and C2 rep 1, stopped via stop file during C13 wait): expected exit 1 on check 0 (`operator_stop`) offline and `--online` (9 items matched, 0 mismatches).
- Boot 3 (`dev-s2-20261206-1e24ec`, 6 December 2026, commit `fd97192`, 2-repetition run, 85 requests): exit 5 offline and `--online` (9 items matched, 0 mismatches, P1 0, P2 0, lost 1 from a transient host timeout on C14 rep 1).
- Boot 4 (`dev-s2-20261207-c0425c`, 7 December 2026, pinned commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, 53 requests, `signer/agreements.txt`, `N1 ON, N2 ON`): exit 5 offline and `--online` (9 items matched, 0 mismatches, P1 0, P2 0, lost 2 in C11 rep 1 during a 22 s network drop).
- Boot 5 (`dev-s2-20261207-3c60f7`, 7 December 2026, pinned commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, 55 requests including the run-end export, `signer/agreements.txt`, `N1 ON, N2 ON`): exit 0 offline and exit 0 `--online` (9 items matched, 0 mismatches, 0 could not be checked), lost 0, aborted boots 0, P1 0, P2 0, deviations 0, unsigned replies 0, and 0 events under its subjects outside the record, meeting amendment section 7 item 2.

## Entries

- 2026-12-07T13:25:47Z / 2026-12-07 18:55:47 IST: boot 1 starting; run counted-s2-20261207-02dd77; amendment 1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7; tools c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a
- 2026-12-07T15:33:12Z / 2026-12-07 21:03:12 IST: boot 1 ended; [LEDGER-HEAD] c0a2f8b09c43f746bc83cf38c7200d3195e8f7e3c4485d4f7e06c493be78a019; chain seq 1154 (total_events 1154); boot account rE66wmK3Ni7LKC6FUKqEC2oHcDNqRGbxUk
- 2026-12-07T15:37:21Z / 2026-12-07 21:07:21 IST: boot 2 starting; run counted-s2-20261207-02dd77; amendment 1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7; tools c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b; image d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a; previous [LEDGER-HEAD] c0a2f8b09c43f746bc83cf38c7200d3195e8f7e3c4485d4f7e06c493be78a019; previous chain seq 1154
