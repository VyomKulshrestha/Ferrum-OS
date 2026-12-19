# Order gate: engineer H notes (local mock exchange)

18 December 2026. Branch `og/mock` off `order-gate` (`aba528a`). Written against design revision 3 (`6df2ab9` on
`docs/order-gate-plan`) and review 2's three points on cancel-all, timestamp edges and replay after cancel.

## Files

- `tools/order/mock_exchange.mjs`: the mock (class `MockExchange`, CLI `node tools/order/mock_exchange.mjs [--port 8095]
  [--control-port 8096] [--journal <file>] [--price 44016.24]`). Node built-ins only.
- `tools/order/fixtures/exchange_info_btcusdt_2026-12-18.json`: the probe's `exchangeInfo?symbol=BTCUSDT` reply, byte
  content as received (public data).
- `tools/order/test/vectors/probe_2026-12-18.json`: the 18 signed requests of the probe (wire query or body, signed
  payload, signature, reply). No API key, no public key.
- `tools/order/test/mock_exchange.test.mjs` (31 tests, one skipped unless the probe public key is supplied), `tools/order/test/mock_e2e.test.mjs` (one session),
  `tools/order/test/mock_helpers.mjs`.

Run: `node --test tools/order/test/`. CI runs only `tools/ledger/test/` today; adding `tools/order/test/` to
`.github/workflows/ci.yml` is left to whoever owns CI (I).

## Interface for G (relay) and I (harness)

Exchange port: the endpoints of the module header. Control port (JSON over HTTP, loopback only):

| Call | Body | Effect |
|---|---|---|
| `POST /keys` | `pub_hex` or `spki_b64` or `pem`, `permissions` (`TRADE`, `USER_DATA`), `description`, optional `apiKey` | registers a key, returns `{apiKey}` (64 alphanumeric) |
| `DELETE /keys` | `apiKey` | removes it |
| `GET /keys` | | key list by SHA-256 of the API key |
| `POST /price`, `/spread`, `/avg`, `/klines` | `symbol`, `price` / `ticks` / `price` or null / `klines` | moves the book; resting orders crossed by a move fill at their own price |
| `POST /skew` | `ms` | server time = host time + ms |
| `POST /delay` | `beforeMs`, `afterMs` | every request waits before processing / before its reply |
| `POST /fault` | `kind`, `method`, `path`, `count`, `when`, `holdMs`, `status`, `retryAfter`, `delayMs` | one switch per matching request (below) |
| `POST /clear-faults`, `/limits`, `/reset`; `GET /state`, `/health` | | |

Fault kinds: `timeout` (hold the connection, `holdMs`, default 30 s), `drop` (destroy the socket), `status5xx`
(default 503), `e1007` (503 with `-1007`), `429` (with `Retry-After`), `418` (starts a ban of `Retry-After` s),
`delay`, `defer`. `when: "after"` (timeout, drop, status5xx, e1007, delay) processes the request first, so an order
lands with no reply: the lost-reply case. `defer` holds one request before processing without blocking the
others, so a later request is processed first; this produces review 2's "order accepted after the sweep stays open".

Journal `mock_exchange.jsonl`: members listed in the module header; one `recv` line on arrival and one `reply` line
per request (status null when no reply was sent), plus `fill`, `control` and `start` lines. `seq` counts lines from
0; `req` ties a reply to its request.

## Review 2 points (all tested)

1. Cancel-all cancels only orders accepted before it is processed. Requests are processed one at a time
   (synchronous handler); `defer` reorders two requests on purpose.
2. Timestamp rule exact: accept iff `ts < server + 1000` and `server - ts <= recvWindow`, tested at +999/+1000 and
   -5000/-5001 with a millisecond clock; checked at receipt and again just before processing.
3. After CANCELED, FILLED or EXPIRED, a re-sent copy inside its window is a new order with the same id; lookup by id
   returns the newer order (open first, else newest); `allOrders` lists both; a rejected duplicate is not stored.

## Where the mock knowingly differs from the real exchange

- Liquidity: unlimited depth at the touch; spread one tick unless set; no other traders; resting orders fill fully
  when the bid or ask moves through them, at their own price. No partial fills except through self-trade cases.
- Self-trade prevention: only own orders strictly inside the synthetic spread can meet; DECREMENT and TRANSFER act as
  EXPIRE_BOTH; replies carry no `preventedMatches` fields.
- Order types: LIMIT (GTC, IOC, FOK), LIMIT_MAKER, MARKET by `quantity`. Stop and take-profit types get `-1116`;
  `quoteOrderQty`, iceberg and trailing parameters get `-1104`. The kernel sends none of them.
- Balances: only BTC, ETH, BNB 1 and USDT 10,000 (the real account holds about 550 assets). Commission 0, as the
  probe's account.
- ETHUSDT filters are copied from BTCUSDT with a lot step of 0.0001: an assumption, the probe did not read them.
- Weight counted globally (the real one counts per IP; F24's unexplained reset of the counter is not copied).
  Weights: time 1, exchangeInfo 20, avgPrice 2, bookTicker 2, depth 5, klines 2, order 1, cancel 1, cancel-all 1,
  lookup 4 (probe saw 3 or 4), openOrders 6 (80 without symbol), allOrders 20, myTrades 20 (4 with `orderId`, as the
  probe saw), account 20, rateLimit/order 40.
- 418 after `banAfter` (default 5) requests during a 429 back-off; ban 120 s, doubling. The real thresholds are
  unpublished.
- Reset keeps order and trade id counters running (unknown on the real one).
- Every reply carries the extra header `x-ferrumos-mock: 1`, so a log can never pass a mock reply for a real one.
- 404 for unknown paths with an empty body (the real one serves an HTML page).
- `uid` is a fixed number below 2^53 (the real uid does not fit a JavaScript number).

## Questions I had to decide (conservative choice in brackets)

1. Order of checks when a request is both late and altered: unknown. [Timestamp first, `-1021`; switch
   `checkOrder: "signature-first"`.] Only matters for a request that is both; K15 and K18 each change one thing.
2. Status of `-1015` (orders per 10 s): the design table says 400; Binance's limits page describes a 429 for order
   limits. [400 per the design; `orderLimitStatus` switch to 429.] The non-trading form of `-1015` (F25) is 400 and
   off by default (`nonTrading: {count, windowMs}`).
3. Which order requests count against the order limit: the probe showed a rejected duplicate counted. [Every order
   request that passed key, timestamp and signature checks counts, including `-1013`, `-1100` and `-2010`; `-1021`,
   `-1022`, `-2014`, `-2015` do not.] The design's rate guard counts every send, so it is never below the mock.
4. Lookup with several orders on one id: probe settles only "newer open one". [Open first, else newest; switch
   `lookupRule: "newest"`.]
5. `allOrders` with `orderId` and a time window together (P-11 open). [Both filters applied.]
6. `signature` not the last parameter: [accepted, the payload is everything except the `signature` pair]. A raw `+`
   in the signature (not percent-encoded) decodes to a space and fails with `-1022`.
7. Client order id alphabet and length: [`^[a-zA-Z0-9-_]{1,36}$`, Binance's documented form; P-4 open].
8. Probe signatures: the probe's public key exists only in the secrets folder, which I did not read. The vectors test
   the payload extraction and signature decoding byte for byte; the cryptographic check of the probe signatures runs
   when `OG_PROBE_PUBKEY_PEM` points at that public key (skipped otherwise). The RFC 8032 TEST 1 key covers the
   verifier itself, and probe payloads re-signed with it are accepted in both the probe's body form and the relay's
   query form.
9. Port 8095/8096 are defaults only; tests use port 0.

When P-2 to P-12 or the owner's held probes give real answers, the switches above are where the mock changes.
