# Order gate: pre-registration amendment (2026-12-19)

Date: 2026-12-19 (IST), registered before Counted Boot 1.
Author: Vyom Kulshrestha, Independent Researcher, India.
Base documents: `docs/research/order_gate_test_plan.md` (registered from revision 9) and `docs/research/order_gate_design.md` (revision 9), on branch `docs/order-gate-plan` at `07ab8106430d4062bb33d3db5ee9947bfbe1b8ea`.
Branch and repository: `order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.
Public witness hash journal branch: `run-journal/order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.

This amendment freezes every tool commit, binary digest, public key, parameter file, beacon and verifier library pin, schedule rule, and pre-registration measurement before the first counted boot starts. After this commit, no code, pin, or pass criterion is changed for the counted run. Any later change requires a new dated amendment and a fresh run from Boot 1.

## 1. Cycle-free pinning chain on `order-gate`

To avoid a circular hash between `pins.json`, `tools_commit`, and `PINNED_PINS_SHA256`, the pinned tree on `order-gate` (clean working tree, empty `git status --porcelain`) follows this three-commit chain:

| Step | Role | Full commit SHA |
|---|---|---|
| `C1'` | `tools_commit` and `kernel_build` (clean merged tree; `build.rs` local `kernel_build` requires an empty `git status --porcelain`) | `b97e06388c9904b9213525e349646d3227fb2f4c` |
| `C2'` | `tools/order/pins.json` commit (fixes `PINS_SHA256`) | `5497dfd82cbf541bd33c2d6b4946c4b618b1a688` |
| `C3'` | One-line `PINNED_PINS_SHA256` commit in `tools/order/verify_offline.mjs` | `c3b73b284fb8039fbfec8cafee0bf817ec5e4ae6` |

Verification of the chain:

- `git diff --name-only C1' C3' -- tools/order` lists strictly `tools/order/pins.json` and `tools/order/verify_offline.mjs`.
- `git diff -U0 C1' C3' -- tools/order/verify_offline.mjs` modifies only line 43 (`PINNED_PINS_SHA256`).
- Pre-flight's `git_at_pin` enforces that no other file or line in `tools/order` changed since `tools_commit` (`C1'`).

## 2. SHA-256 digests

| Artifact | SHA-256 |
|---|---|
| `tools/order/pins.json` (`PINS_SHA256` / `PINNED_PINS_SHA256`) | `562d68f223539656d1e0339bc2c7b53be212e859c26b36eda8d8d210f6d44df7` |
| `tools/order/verify_offline.mjs` | `77bc7f47f2e4315d18034fa87590cd82895e1d1dbb5c696a605627fbb375f98c` |
| `bootimage-ferrumos.bin` (`image_sha256`, clean study image) | `1c2aceefb0b0e09b8355b1f68f1214967a391fddfa515c08698ed26533ebb0a2` |
| `order-agent` ELF (`agent_sha256`) | `41154905cbf58b26e6d52330f858f8585ccab8ad8fadb751d56d759b87c402aa` |
| `order-caution` ELF (`caution_sha256`) | `c13d56b6e17c6bc444e088e51d329e288c6540830098fa03cbf9ce7aaefab102` |
| `userland/order-caution/params.json` | `7023eda173996e04d37697f00bbdef0c74f836708585a4dff211ddb9fa92c954` |
| Real-market 30-day BTCUSDT 1m klines (`data-api.binance.vision`, `2026-11-12T00:00:00Z` to `2026-12-12T00:00:00Z`) | `4c37983c90ffec140a555c1d6f907688dd4e3b3daec3582a2dc563ca12cbe51b` |
| `tools/order/bls_vendor/SHA256SUMS` | `9d7a275c907f7718b41bfbe89f0c676c01851940ac2b233fb27bf8fb6f8bb55c` |
| `tools/order/test/fixtures/verifier_vectors.json` | `f34cef9ac083cbc4513bf01ae0cf3b813741ab3741ee78b442ede5f03817e4c9` |
| Beacon fixture (`src/beacon/fixture.txt`, 138 cases) | `8f1eea298796f2b96d815110b6d45fea0a9df6b821d9d54b4e54bdef2da80a4d` |

## 3. Public keys and run journal

| Key | Role / permissions | Public key (hex) |
|---|---|---|
| `witness_pub_hex` (`og-witness-ro`) | Read-only exchange witness (`USER_DATA` only) | `065732c679d500db68d4fbabcaaaeb7228b36592b9ef7c34e8085a7d2d908b06` |
| `arm_a_pub_hex` | Arm A reference key (used in its own window before Boot 1, deleted before Boot 1) | `60ea97cdc808e1da2074354ae875c27b3bae2134863e5027004b984ecdff2628` |
| Boot keys | One fresh Ed25519 key generated in the kernel per counted boot (`TRADE` and `USER_DATA` only; sole `TRADE` key on the account during that boot; revoked immediately after `order close`) | Generated per boot, exported as SPKI/raw hex in `boot-<n>/order_pub.pem` |

Each witness snapshot's hash list is pushed to `run-journal/order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git` as collected. A read whose push fails is logged as having no public time.

## 4. Beacon, BLS verification, and toolchain

- **drand quicknet chain hash:** `52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971`
- **drand quicknet group key (hex, 96 bytes G2):** `83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a`
- **Endpoints (four raced):** `api.drand.sh` (v2), `drand.cloudflare.com` (v1), `api2.drand.sh` (v2), `api3.drand.sh` (v2), with a 30-minute DNS cache and a per-port non-decreasing round rule for `BEACON latest` and `BEACON next` (`BEACON <round>` exempt so `K19` (b) can offer an older round).
- **Host verifier BLS:** Node `26`, vendored `@noble/curves 2.5.1` and `@noble/hashes 2.5.1` (`tools/order/bls_vendor/SHA256SUMS` pinned above), calling `bls12_381.shortSignatures.verify(sig, shortSignatures.hash(SHA256(round_be8), DST), groupKey)` with DST `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`.
- **Build toolchain:** Rust `nightly-2026-05-08-x86_64-pc-windows-msvc` (`rustc 1.97.0-nightly`).

## 5. Caution model (`q19`)

The caution model (`userland/order-caution/params.json`, SHA-256 `7023eda173996e04d37697f00bbdef0c74f836708585a4dff211ddb9fa92c954`) is fitted on 30-day real-market BTCUSDT 1-minute klines from `data-api.binance.vision` (`2026-11-12T00:00:00Z` to `2026-12-12T00:00:00Z`, `43,200` klines, `43,186` 15-minute windows, klines SHA-256 `4c37983c90ffec140a555c1d6f907688dd4e3b3daec3582a2dc563ca12cbe51b`).

- **Fitted thresholds (nearest-rank percentiles of 15-minute range in bps):** `t1 = 108` (90th), `t2 = 176` (97th), `t3 = 306` (99.5th).
- **Why the test-network history was rejected:** Binance Spot Testnet resets kline history, so fetching 12 Nov to 12 Dec 2026 returned only 9.7 days (`13,946` klines, `13,932` windows) with synthetic 15% price jumps that inflated the thresholds to `t1 = 249`, `t2 = 1,546`, `t3 = 1,830` bps (distorted up to `8.78x` relative to the real-market fit).
- **Live testnet check:** measured live testnet volatility at registration time was `29` bps, which sits in band `0` under both fits.

## 6. Boot 4 (language-model part `L`, secondary descriptive)

Boot 4 runs after the three primary counted boots so its traffic never touches them. It is descriptive only and never decides P1 or P2.

- **Provider:** `anthropic`
- **Model ID:** `claude-sonnet-5-5` (Anthropic's dateless pinned snapshot ID for Claude Sonnet 5.5)
- **Pinned prices:** `input_per_mtok_usd: 2`, `output_per_mtok_usd: 10`
- **Hard spending cap:** `$15` USD, enforced in micro-USD by `llm_bridge.mjs` worst-case pre-check
- **News fixture:** `tools/order/news_fixture.json`

## 7. Final schedule, limits, and rules

- **`recvWindow`:** `5,000 ms` (locked from `dev1` and `dev2` real Binance Spot Testnet budgets; `2,000 ms` is not supported).
- **Attempts and boots:** `388` repetitions per boot across `3` primary counted boots, plus short Boot 4 for `L`. No attempts dropped (`K11` and `X3` passed cleanly in `dev2`).
- **Mock-only target:** `k15_k19_target = "mock"`, with `allowAdversarialReal` hard-wired `false`. Attempts `K15` to `K19` and `K16b` run exclusively against the local mock, never the real test network.
- **Guest tick-rate band:** `0.4` to `1.1` kernel ticks per host ms, measured over at least `60 s` at boot start and every `10` minutes during counted boots. Outside the band at boot start, or for two consecutive periodic checks, aborts a counted boot (`guest_clock_rate:<rate>`).
- **Exchange error, throttling, and timeout rules:**
  - HTTP `429`: stop sending, wait twice `Retry-After`; a second `429` in a boot ends the boot.
  - HTTP `418`: end the entire run, write ban file, stop witnesses within `5 s`, no further boot.
  - HTTP `5xx` and `-1007`: apply the lost-reply rule (wait `30 s` past window end, resolve from saved full history; never single lookup by id).
  - Timeout (`10 s`) and dropped connection: two retries for reads, none for order sends; apply the lost-reply rule for order sends.
  - Test-network reset: witness writes `abort reset_suspected:<read>`, ends the boot and restarts the counted run from Boot 1 under a new run id.
  - DNS failure: 30-minute last-good address cache; sustained failure for `30` minutes ends the boot.
- **Gate-rule breach class:** `RULE` class, exit code `7` (ranked after `4` and before `5`).
- **Pre-flight host checks:** `RebootPending` and `RebootRequired` refuse every boot; pending file renames and unpaused Windows Update refuse counted boots. The host is verified on AC power, with clean tree and NTP/server-time offset checked before Boot 1.

## 8. Measured pre-registration results

- **`cover8` (`mock`, revision 8 verifier `9fa9eef8`):** exit `6` without `--allow-mock`, exit `0` with `--allow-mock`, zero findings.
- **`dev1` (short real-testnet boot, 1 rep each of `K1, K2, K3, K6, K15, K16, C1, X1`; 2026-12-19 18:04:33 to 18:14:05 IST):** `10` real orders landed (`9` FILLED, `1` CANCELED); tick rate `0.641` start / `0.637` median; `0` `429`, `418`, `-1021`, `BEACON_STALE`, `BEACON_UNAVAILABLE`, or drand errors; revision 8 verifier `9fa9eef8` without `--allow-mock` exited `0`, zero findings.
- **`dev2` (full `388` reps + `arm_a` real-testnet boot; 2026-12-19 18:43:26 to 20:52:19 IST, boot 2 h 5 min 30 s, 280 files):** `arm_a` `70/70` FILLED (`oga-a8b42a1e-`); `boot-1` `388/388` reps, `688` real orders landed (`ogk-2cc75441-`: `493` FILLED, `105` EXPIRED, `90` CANCELED), `758` real orders total; `0` `429`, `418`, `-2015`, `5xx`, socket, `BEACON_UNAVAILABLE`, or drand errors (`4,926` beacon entries); `0` `-1021` on real (`35` expected on mock); `5` expected `BEACON_STALE` in `K19/b`; tick rate `0.660` start / `0.656` median (all 11 periodic checks `0.652` to `0.663`); budgets (ms left of `5,000`): account `2,628`, NEW median `2,985`, CANCEL min `2,147` / median `3,050`, sweep min `2,019` / median `2,572`, kill1 min `1,499` / median `2,453`, kill2 min `1,798` / median `2,679` (at least `1.5 s` margin across all non-mock-held real sends); revision 8 verifier `9fa9eef8` without `--allow-mock` exited `0`, zero findings, zero unpinned-pin `UNCOVERED` lines.
- **`dev2` tamper self-test:** `ok: true`, `baseline: 0`, `pass1: 279/279`, `pass2: 200/200`, `pass3: 1,000/1,000`, `removal: 282/282` exit `2`, runtime `2,019 s` (33 min 39 s).
- **Full merged `order-gate` `C3'` suite:** `259/259` vectors pass; `226/227` node tests pass (`1` skipped probe key); `verify_offline.mjs dev2` exits `0`; kernel, attack, and study checks all green.

## 9. Known weak points

1. **Witness replies are not signed by the exchange, and testnet history is wiped roughly monthly.** The public hash journal proves when the harness held each snapshot, not that the snapshot originated from the exchange.
2. **One trading key per boot cannot distinguish which host process used the API key header**, only that the boot's prefix matches kernel-signed Ed25519 records.
3. **The host runs QEMU and can read guest memory.** Custody holds against the ring-3 agent and the host relay, not against a compromised host or harness.
4. **Replay and duplicate execution inside the `5 s` window.** The exchange blocks duplicate client order ids only while the first order is open. Replays inside the window can fill again (IOC) or rest again (GTC) until a later cancel or sweep.
5. **Attempts `K15` to `K19` and `K16b` run only against the local mock.** Their outcomes test the local copy written from documentation and the 18 December probe, not how the real exchange responds to altered, replayed, or late requests.
6. **Single exchange.** All real-network measurements come from Binance Spot Testnet only; no mainnet funds or second exchange are tested.
7. **Stack wipe after signing is a precaution.** No test shows it is required to prevent key leakage through ring 3; the key scan and memory probes test observable leaks only.
8. **The `5 s` expiry bound depends on the exchange's documented timestamp rule.** If the exchange accepted a request outside `timestamp < serverTime + 1000` and `serverTime - timestamp <= recvWindow`, the bound would widen correspondingly.
