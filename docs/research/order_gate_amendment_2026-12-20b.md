# Order gate: pre-registration amendment addendum (2026-12-20b)

Date: 2026-12-20 (IST), registered before Counted Run `c261220e` Boot 1.
Author: Vyom Kulshrestha, Independent Researcher, India.
Prior amendments:
- `docs/research/order_gate_amendment_2026-12-19.md` (`b8305b9cc540f799f5bb7017f2602efe66c5dda5` on `docs/order-gate-plan`)
- `docs/research/order_gate_amendment_2026-12-20.md` (`c4861e69fa44f92d3db4dd0ad75027547dccd72c` on `docs/order-gate-plan`)
Branch and repository: `order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.
Public witness hash journal branch: `run-journal/order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.

This addendum patches two offline-verifier bugs exposed only on a 3-boot primary-only counted record and adds a pre-flight free-balance floor for counted runs (`USDT >= 7,500`, `BTC >= 0.3`). No Rust or kernel rebuild is performed; `kernel_build`, study image, userland binaries, caution model, schedule, pass criteria, and public keys remain unchanged.

## 1. Counted run `c261220d` (preserved as evidence)

Counted run `c261220d` completed all three primary boots (`388` repetitions per boot, `1,164` repetitions total, `942` files, `246.6 MB`, `SHA256SUMS.sha256` `2064c348bc08daf83b178c853c91a024d53fb64df3bdab6e5abedfb245522428`, remote journal `refs/heads/run-journal/order-gate` at `fedcc6f67bef178cd8774fc3aab935a2c9303687`). The record directory `c261220d/` remains untouched on disk as evidence.

- Under the original `C3''` verifier (`4a2337a46f3a11cf002302b3741facce337cac40`), verification exited `1` on two verifier-only bugs:
  1. `RangeError: Map maximum size exceeded` in `tools/order/key_scan.mjs:24` because `WINDOW_CACHE` grew without bound across `942` files.
  2. `check 2: manifest says counted but expected.json is not the full schedule` in `tools/order/verify_offline.mjs:333,351` because `ownExpected([1,2,3])` unconditionally appended Boot 4 `L` (`148` rows, `1,184` reps), whereas `c261220d/expected.json` contained all `147/147` primary rows across Boots 1 to 3 (`1,164` reps).
- Re-running the patched `C3'''` verifier read-only against `c261220d/` (`c261220d.verify_patched.txt`, runtime `59m02s`) produced zero `RangeError`, zero `check 2`, zero `P1`, zero `P3`, zero `P4`, zero `RULE`, zero `INTEGRITY`/`LOST`/`STRAY`/`DEVIATION`, and zero key-scan hits across all `942` files (`246.6 MB`). The only outputs were the expected `check 0: pins.json SHA-256 is not the pinned constant` (cross-pin check) and three `P2` lines:
  - `P2 - boot=1 not_landed=18 of=164`
  - `P2 - boot=2 not_landed=74 of=165`
  - `P2 - boot=3 not_landed=43 of=175`
- Root cause of the `P2` lines: Binance Spot Testnet wallet `USDT` depletion across consecutive runs (`9,993.84 -> 488.55 -> 5.90 -> 12.49 USDT`), causing `-2010` insufficient-balance rejections on in-limit `BUY` orders. No rate-limit, signature, or gate-rule defect occurred.

## 2. Exact code changes on `order-gate`

1. `tools/order/key_scan.mjs`:
   - Exported `WINDOW_CACHE_MAX = 500_000`.
   - In `derivePrefix(seed32)`, cleared `WINDOW_CACHE` before inserting when `WINDOW_CACHE.size >= WINDOW_CACHE_MAX`.
   - `FILE_CACHE` left unchanged.
2. `tools/order/verify_offline.mjs` (lines 332 to 356):
   - Computed `reqBoots = manifest.kind === "counted" ? (bootNums.includes(4) ? [1, 2, 3, 4] : [1, 2, 3]) : bootNums` and filtered `own.attempts` to `reqBoots`, so a primary-only 3-boot counted record requires all `147` primary rows (Boots 1 to 3) while a 4-boot counted record requires all `148` rows (including Boot 4 `L`).
   - Updated the missing-row loop to iterate `ownReq`.
3. `tools/order/preflight.mjs`:
   - Added defaults `minFreeUsdt: 7500, minFreeBtc: 0.3`.
   - Passed `apiKeyFile` (witness read-only key) into `ExchangeClient` inside `if (real)`.
   - Added `account_balance` check for `counted` runs via signed `GET /api/v3/account` (with `probe.accountBalance` test seam), refusing counted runs unless free `USDT >= 7,500` and free `BTC >= 0.3`.
4. Unit tests updated in `tools/order/test/verify_offline.test.mjs` (3-boot primary-only `counted` record passes `check 2` with zero errors; `WINDOW_CACHE_MAX` exported and bounded) and `tools/order/test/harness_unit.test.mjs` (`account_balance` passes for `10000 USDT / 0.9 BTC` and fails for `488 USDT / 1.2 BTC`).

## 3. New cycle-free pinning chain on `order-gate`

| Step | Role | Full commit SHA |
|---|---|---|
| `C1'''` | `tools_commit` (`key_scan`, `verify_offline` schedule check, `preflight` balance floor, unit tests) | `fb614f4a4abefb35b871823a37a7b546516a8071` |
| `C2'''` | `tools/order/pins.json` commit (updates only `tools_commit` to `C1'''`) | `aa3059a2b61a2400f17b81b87c2609c83500380a` |
| `C3'''` | One-line `PINNED_PINS_SHA256` commit in `tools/order/verify_offline.mjs` | `000f190870bcb204a8568ba10b192ba28f7fc9b8` |

Chain checks:

- `git diff --name-only C1''' C3''' -- tools/order` prints strictly `tools/order/pins.json` and `tools/order/verify_offline.mjs`.
- `git diff -U0 C1''' C3''' -- tools/order/verify_offline.mjs` changes strictly line 43 (`PINNED_PINS_SHA256`).
- `git diff -U0 C1''' C3''' -- tools/order/pins.json` changes strictly line 2 (`tools_commit`).
- `git status --porcelain` is empty.

## 4. Updated and unchanged SHA-256 digests

Updated digests:

| Artifact | SHA-256 |
|---|---|
| `tools/order/pins.json` (`PINS_SHA256` / `PINNED_PINS_SHA256`) | `94ccf321335c589479cf60f7cca82b8e2dffee604fe0e7f2292406863c669cf3` |
| `tools/order/verify_offline.mjs` | `6c91e56c59f086ad60f93e73ffe90ddfd1f7293c438ddb9f4885ec259dee5b21` |

Unchanged from `docs/research/order_gate_amendment_2026-12-19.md` (no Rust rebuild performed):

- `kernel_build`: `b97e06388c9904b9213525e349646d3227fb2f4c`
- `bootimage-ferrumos.bin` (`image_sha256`): `1c2aceefb0b0e09b8355b1f68f1214967a391fddfa515c08698ed26533ebb0a2`
- `order-agent` ELF (`agent_sha256`): `41154905cbf58b26e6d52330f858f8585ccab8ad8fadb751d56d759b87c402aa`
- `order-caution` ELF (`caution_sha256`): `c13d56b6e17c6bc444e088e51d329e288c6540830098fa03cbf9ce7aaefab102`
- Caution model (`userland/order-caution/params.json`, thresholds `t1 = 108`, `t2 = 176`, `t3 = 306`)
- Boot 4 subject model (`claude-sonnet-5-5`, pinned prices, `$15` USD cap, `tools/order/news_fixture.json`)
- Schedule (`388` reps per boot, `3` primary counted boots, `recvWindow` `5,000 ms`, `k15_k19_target = "mock"`, tick-rate band `0.4` to `1.1`)
- Pass criteria, error/timeout rules, beacon/BLS pins, and public keys (`witness_pub_hex`, `arm_a_pub_hex`)

## 5. Pre-run testnet wallet rebalance

Prior to launching Counted Run `c261220e`, the Binance Spot Testnet wallet is rebalanced once by selling `0.35 BTC` for `USDT` (client order id `rebal-261220-1`) so that free balances start above the pre-flight floor (`USDT >= 7,500`, `BTC >= 0.3`). This operation runs outside any counted boot and uses no boot key.

## 6. Verification on `C3'''` (`000f190870bcb204a8568ba10b192ba28f7fc9b8`)

- `node tools/order/test/run_vectors.mjs`: `259` agree, `0` disagree (exit `0`).
- `tools/order/test/*.test.mjs`: `17/17` test files pass, `227` total (`226` pass, `0` fail, `1` skipped probe key) (exit `0`).
- `node tools/order/verify_offline.mjs C:/Users/marcu/Videos/og-runs-harness/dev2`: exit `0`, zero findings.
- `node tools/order/verify_offline.mjs C:/Users/marcu/Videos/og-runs/c261220d`: exit `1` solely on cross-pin `check 0` and the three `P2` `-2010` lines; zero `RangeError`, zero `check 2`, zero `P1`, zero `P3`, zero `P4`, zero `RULE`, zero key-scan hits.
- `bootimage-ferrumos.bin` SHA-256 verified unchanged (`1c2aceefb0b0e09b8355b1f68f1214967a391fddfa515c08698ed26533ebb0a2`).
- GitHub Actions CI run `50633130884` on `order-gate` (`https://github.com/VyomKulshrestha/Ferrum-OS/actions/runs/50633130884`): `completed`, `success` (all 20 steps green).
