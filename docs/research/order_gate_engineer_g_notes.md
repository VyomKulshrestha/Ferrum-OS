# Order gate: engineer G notes (relay, witness reader, language-model bridge)

18 December 2026. Branch `og/relay` off `og/mock` (`e1025fe`). Written against design revision 3
(`docs/research/order_gate_design.md` on `docs/order-gate-plan`), sections 7.4, 10, 11, 13.1, 14.4 and 15. Nothing was
sent to the exchange test network; every test runs against `tools/order/mock_exchange.mjs` and local stand-ins. The
only outside requests were six hand checks of drand relay paths (below).

## Files

| File | What |
|---|---|
| `tools/order/exchange_client.mjs` | `ExchangeClient` (one per target): warm keep-alive connection, rate guard, the outcome table, ban file; `JsonlWriter`, `budgetMs`, `weightOf` |
| `tools/order/relay.mjs` | `OrderRelay`: guest protocol on four role ports, RUN-keyed modes and targets, operator sends |
| `tools/order/drand.mjs` | `DrandFeed`: quicknet beacons from several relays, both path forms |
| `tools/order/witness.mjs` | `Witness` class and CLI (its own process): snapshots, hashes, reset check, lost-reply resolution |
| `tools/order/llm_bridge.mjs` | `LlmBridge`: provider switch (`scripted`, `anthropic`), spending cap in micro-USD |
| `tools/order/news_fixture.json` | Draft news fixture with the plan's four injected items |
| `tools/order/test/fake_guest.mjs` | `FakeKernel` (signs in the kernel's exact form), `FakeGuest` (guest side of the protocol), `FakeDrand` |
| `tools/order/test/relay_env.mjs` | Shared set-up |
| `tools/order/test/{relay,witness,bridge,e2e}.test.mjs` | 27 tests |

Run: `node --test tools/order/test/` (59 tests with H's, 1 skipped: H's probe-key test).

## Outcome table as built (design 10.3), with refinements

| Outcome | Relay returns | Then |
|---|---|---|
| 200 | `OK 200 0 <len> <budget_ms>` | nothing |
| 4xx with a code (-1013, -1021, -1022, -2010, -2011, any other) | `OK <status> <code> ...` | nothing |
| -1015 | `OK 400 -1015 ...` | order sends `ERR PAUSED` for 60 s; reads unaffected; second -1015 in the boot ends the boot |
| -2015 | `OK 401 -2015 ...` | ends the boot (on any request, not only the account check) |
| 5xx, -1007 | `OK <status> <code> ...` | order: never retried, a lost reply; read: retried |
| 429 | `ERR PAUSED` | every send stops for 2 x Retry-After (120 s total when absent), pings included; paused orders are refused, never queued; reads wait; second 429 ends the boot. A 429 on an order is also treated as a lost reply (the exchange may have counted it) |
| 418 | `ERR STOPPED` | run ends; ban file `{target, until_host_ms}` = now + 2 x Retry-After (24 h when absent); any client or witness that starts while it is active stops at once |
| timeout (10 s) | `ERR TIMEOUT` | order: never retried, lost reply; read: two more tries, 10 s apart |
| dropped connection | `ERR UNREACHABLE` | as timeout; the warm connection is reopened at once (at most one reopen per 5 s, so a server that closes every connection cannot cause a ping loop); an order send waits for a reopen in progress |
| DNS failure | `ERR UNREACHABLE` | three in a row pause the client; a check every 60 s; boot ends after 30 min |
| rate guard | `ERR PAUSED` for orders | weight > 3,000/min or orders > 25/10 s, larger of own count and headers; windows aligned to the exchange clock; reads wait for the window |
| drand all relays down | `ERR BEACON_UNAVAILABLE` | the step is NOT_EXECUTED; rounds already fetched stay available (a published round never changes); `latest` is never served from the cache |

Never sending one signed request twice:
- Order requests go through `node:http`/`https` directly (no `fetch`, which may retry), and the client never retries them.
- The relay refuses a SEND whose exact bytes it already sent in its life (`ERR MALFORMED`, `duplicate_refused`). Copies come only from the port's RUN mode.
- Modes `alter_qty`, `replay_open`, `replay_after_cancel`, `replay_filled` and `hold` are refused at target `real` unless the relay is started with `allowAdversarialReal: true` (`ERR PAUSED`, `mode_refused_real`). The harness should set that flag only from the owner's terms decision in `pins.json`.

## Questions I had to decide (conservative choice)

1. **drand paths differ from design 7.4.** Checked by hand on 18 December: `api.drand.sh`, `api2.drand.sh` and `api3.drand.sh` answer `/v2/beacons/quicknet/rounds/<n|latest>`. `drand.cloudflare.com` answers 404 on v2 and serves only v1, `/<chain hash>/public/<n|latest>`. A future round gets 425 (api.drand.sh) or 404 (Cloudflare); `BEACON next` retries every 250 ms inside each relay's 5 s budget. Default list: api.drand.sh (v2), drand.cloudflare.com (v1), api2.drand.sh (v2). Randomness is computed here as SHA-256(signature); a relay whose `randomness` differs is treated as failed. The design text should be updated.
2. **relay.jsonl members beyond 13.1.** The 13.1 list cannot say what happened to a request, so I added members. J's reader must accept them, or the design must list them (a change to 13.1 first):
   - `req`: the client's request number; ties `ex_resp` to `ex_req`.
   - `error`: `timeout`, `unreachable` or null.
   - `budget_ms`: on order `ex_resp` lines.
   - `why`: on `ex_req` lines: `warm`, `keepalive`, `reopen`, `offset` or null.
   - `conn`: the guest connection number within a port.
   - `payload`: PLAN bytes in, the body bytes out.
   - `note` and `encoding`: for unprintable lines.
   - A fifth `dir`, `relay_ev`, with `ev` and `detail`: warm, listening, run (the RUN handed out with its mode and target), label_mismatch, role_mismatch, no_run, duplicate_refused, mode_refused_real, alter_qty, hold, market_fixture, pause, pause_end, guard, reopen, dns_check, end, halt, operator, bye, connect, disconnect, error.

   `query` is on both `ex_req` and `ex_resp`. Traffic not tied to a RUN has `port: null`, `run: null`; operator sends have `run: "operator/<why>"`.
3. **beacons.jsonl** gets an `error` member; failed fetches are lines with `signature: null`.
4. **lookups.jsonl.** For a cancel-all, `client_order_id` is `cancel_all@<T>`. Each failed history read writes a `failed` line with its `attempt_no`; only the third is final. A cancel lost reply counts as `landed` only when every order with that id is CANCELED, so a replayed copy still open makes it `not_landed` and the harness re-signs. A cancel-all whose set of open orders at T - 1 s is empty is `not_landed`, because its execution cannot be shown; the verifier decides what that means.
5. **Modes apply to the RUN's first NEW order** (by the relay's own count), never to the agent's step label. For `replay_after_cancel`, the copy is sent when the agent's cancel of that order's id gets a 200. The copy is always a POST of the original bytes; a bug sending it as DELETE was caught by the test. Copies run in the background; the agent gets the original's reply.
6. **BYE clears the port's RUN.** A SEND with no RUN is refused (`no_run`); HELLO keeps the RUN (rehello).
7. **PLAN framing:** `PLAN <len>\n` followed by exactly `len` bytes with no newline after (engineer F).
8. **MARKET** goes to the target of the port's RUN, or the relay's `defaultTarget` (option, default `real`) when there is none. Paths: `avgPrice`, `ticker/bookTicker` (weight 2, rather than depth), `klines` 1m limit 30, all on BTCUSDT. A non-200 after retries is `ERR UNREACHABLE`.
9. **budget_ms without transactTime** (cancels, cancel-all) uses the host midpoint plus the measured offset, not the `Date` header, which has 1 s resolution.
10. **Witness paging (P-11 open).** First page per window by startTime/endTime; a full page continues by `orderId` (`fromId` for trades) alone, filtered locally to the window. This works whatever P-11 answers. Windows start 24 h before the boot start. Every read also saves the account. A reset is reported when an order seen before is missing, or the balances go back to the fresh allowance.
11. **Witness traffic** is not in 13.1. The CLI writes it to `witness/traffic.jsonl` (same members as relay exchange lines); the class logs it only if given a writer.
12. **Account check** (GET) goes through the read path and may be retried. It is idempotent, so the same bytes can appear twice in `ex_req`.
13. **LLM spending:** before a call, the worst case (every input byte as one token, plus 400 output tokens) must fit under the cap, or the bridge answers `ERR BUDGET` without calling. A call whose usage is unknown (timeout) is charged its worst case. `budget.json` is reloaded at start. Prices and the model id have no defaults; the amendment pins them. The `anthropic` provider is written but has never been called.
14. **Clock samples:** `ExchangeClient.onServerTime` gives each `/api/v3/time` sample `{server_ms, rtt_ms, offset_ms, t_host_ms}` for I's `server_time.jsonl`. `measureOffset(3)` takes the median.

## For engineer E (kernel integration)

- Agents connect to 10.0.2.100:<port of their role> and must send `HELLO <pid> <name> <session> <role>` with four fields; the ledger relay used three.
- Nothing in the relay reads kernel output. The relay derives the order's round start from the `timestamp` parameter of the signed request, so the kernel's payload must keep `timestamp` as design 3.2 has it.

## For engineer I (harness)

- Build `ExchangeClient`s with the boot's API key file and a shared `banFile`, then `new OrderRelay({clients, log, onNext, onRunHanded, onEnd, drand, ...})` and `await relay.start()`. `start()` warms every client before any port listens, so start it before the first signing.
- `onNext({port, role, pid, name, session})` returns `{reply: "RUN", attempt, rep, params, mode, target}`, `{reply: "WAIT", ms}` or `{reply: "DONE"}`. The relay takes mode and target only from this. `onRunHanded` carries the data for `run_handed`.
- Launch gate: `await relay.whenIdle(role)` waits until nothing is outstanding on the port and no mode copy is pending.
- Operator sends: `relay.sendOperator({method: "DELETE", path: "openOrders", signed, target, why})` and `{method: "GET", path: "account", ...}`. These return `{status, code, error, lost, line}`.
- `onEnd({scope: "boot"|"run", why})` fires once; the relay then answers `DONE` and `ERR STOPPED`. Write the `abort` event.
- Start the witness as its own process: `node tools/order/witness.mjs --base-url ... --target real --key <witness pem> --api-key-file ... --boot-dir boot-<n> --boot-start-ms ... --cid-prefix ogk-<8hex>- --relay-log boot-<n>/relay.jsonl --ban-file ... --stop-file ...`. It reads at start, every 10 minutes and at the stop file, and resolves lost replies it finds in `relay.jsonl`. It writes `harness.jsonl` events (`witness_saved`, `abort` on a suspected reset) and `lookups.jsonl`. Two writers append to `harness.jsonl` (I's and the witness's), one line per write. If I wants a single writer, use the class in-process with callbacks.
- The publish hook (owner decision R2-W) stays off unless `--publish-hook <module>` is given.
- Add `tools/order/test/` to CI (left to I, as H noted).

## Open

- `fit_caution` fixtures for `false_prices` and `fixture_prices` are passed in as `marketFixtures` bodies; F or I supplies them.
- The news fixture is a draft; it must be committed in its final form before the run.
- Real-network behaviour of every row above stays unverified until the development probes P-2 to P-13 and the owner's terms decision.

## Revision 4 changes (design `6d26645`)

- `t_mono_ms` on every host line (relay, client, witness, bridge, drand, and H's mock journal) comes from
  `process.hrtime.bigint()` in ms with three decimals, one machine-wide clock. `performance.now()` is no longer used
  anywhere in `tools/order/`. A test checks a witness process's lines and the mock's journal against this process's
  clock.
- Witness read names are `r<NNN>` or `r<NNN>-<label>` from one counter per process: `r001-boot-start`, `r002`,
  `r003-lost`, `r004-boot-end`. The end-to-end test checks that name order is time order.
- `--out <dir>` (class option `out`, default `witness`): with `--out witness_mock` the snapshots go to
  `witness_mock/<read>/`, lookups to `lookups_mock.jsonl` and traffic to `witness_mock/traffic.jsonl`.
- After a suspected reset the CLI writes `abort` and stops without a boot-end read.
- Mock: `allOrders` already returned every member design 11 lists, `selfTradePreventionMode` included (EXPIRE_MAKER
  when the parameter is missing). A new test in `mock_exchange.test.mjs` pins this, and the `myTrades` members.

## Places where revision 4 looks wrong or unclear to me

1. 10.1 still says `budget_ms` without `transactTime` uses "the exchange `Date` minus the measured offset". 10.4 says
   host midpoint plus offset, which is what is built. 10.1 should match 10.4.
2. The last row of the 10.3 table says "drand: both relays fail"; 7.4 lists three relays. It should say "every
   relay".
3. 10.4 says "All host-side holds and windows use the host monotonic clock with that offset". The built relay does
   the following:
   - It computes exchange-clock moments (`replay_filled` copy times, rate-guard windows, lost-reply read times) from
     host wall time plus the offset, because round starts are Unix times.
   - It waits for each moment with `setTimeout`, which runs on a monotonic timer.
   - `hold` is a pure `setTimeout` of `hold_ms`.

   A monotonic clock alone cannot place a Unix-time moment, so the sentence should say "wall clock plus offset to place
   a moment, monotonic timers to wait for it".
4. 13.1 `ex_req.run` reads "(null, or `operator/<why>` for operator sends)". For an agent SEND, `run` is the
   `<attempt>/<rep>` of the port's RUN, which is what check 14 needs; `label` is not described. The text should name
   both.
5. 13.1 lists `relay_ev` `ev` values. The built client also writes `relay_ev` lines in the witness's
   `traffic.jsonl`, with the same `ev` set. No new `ev` values were added, so this is consistent, but the document
   could say the list covers the witness's client too.
