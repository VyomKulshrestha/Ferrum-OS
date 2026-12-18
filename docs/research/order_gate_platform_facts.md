# Order gate: platform and source facts

Checked on 18 December 2026 from primary sources, read only. Every fact has a URL. "Unverified" marks what the sources did not settle. Nothing was registered, signed in to or ordered.

## 1. Binance Spot Testnet

### Access and keys

- F1. Sign-in is "Log In with GitHub" on the testnet site. No Binance account is mentioned. https://testnet.binance.vision/
- F2. Three key types. HMAC-SHA-256: the exchange makes the secret. RSA and Ed25519: the user makes the key pair, registers the public key, and the testnet issues an API key to send in the `X-MBX-APIKEY` header. https://developers.binance.com/docs/binance-spot-api-docs/testnet/general-info , https://testnet.binance.vision/
- F3. Binance recommends Ed25519 keys and calls HMAC keys deprecated. https://developers.binance.com/docs/binance-spot-api-docs/faqs/api_key_types
- F4. Key registration is described only as a step on the website. The testnet serves only `/api` endpoints, not `/sapi`. No documented API call registers a key on the testnet. Unverified that none exists; the absence of `/sapi` makes one unlikely. https://developers.binance.com/docs/binance-spot-api-docs/testnet/general-info
- F5. Number of keys an account may hold: not stated. Unverified.
- F6. Whether a testnet key can be made read-only (TRADE off): the production docs say a key "cannot trade by default and must be enabled for trading in API Management"; the testnet pages say nothing. Unverified for the testnet. https://developers.binance.com/docs/binance-spot-api-docs/rest-api/request-security
- F7. API keys survive the periodic reset ("Starting from August 2020, API Keys are preserved during resets"). https://developers.binance.com/docs/binance-spot-api-docs/testnet/general-info

### Signing

- F8. Ed25519 signs the payload, which is "the query string concatenated without separator to the HTTP body", parameters as `name=value` joined by `&`, non-ASCII percent-encoded before signing. The Python example signs the ASCII bytes with a plain Ed25519 private key (`private_key.sign(payload.encode('ASCII'))`), so no separate prehash. https://developers.binance.com/docs/binance-spot-api-docs/rest-api/request-security
- F9. The signature is base64, then percent-encoded, sent as the `signature` parameter in the query string or the body. Payload and signature are case-sensitive. Same page.
- F10. SIGNED requests carry `timestamp` (milliseconds or microseconds). `recvWindow` is optional, in milliseconds with up to three decimals, default 5,000, maximum 60,000. Same page.
- F11. The server accepts when `timestamp < serverTime + 1000` and `serverTime - timestamp <= recvWindow`, and checks the age condition again with a fresh server time before processing. Same page.
- F12. Replay inside the window: the page describes no nonce and no uniqueness check on signatures. A byte-identical request sent twice inside the window is checked only by the client order id rule (F14). Same page.

### Orders

- F13. Order types: LIMIT, LIMIT_MAKER, MARKET, STOP_LOSS, STOP_LOSS_LIMIT, TAKE_PROFIT, TAKE_PROFIT_LIMIT. LIMIT needs `timeInForce` (GTC, IOC, FOK), `quantity`, `price`. MARKET takes `quantity` or `quoteOrderQty`. `newOrderRespType` is ACK, RESULT or FULL. https://developers.binance.com/docs/binance-spot-api-docs/rest-api/trading-endpoints
- F14. `newClientOrderId` is "a unique id among open orders". A duplicate is rejected unless the earlier order is filled (REST page); the WebSocket page adds "or expired". So the id stops duplicates only while the first order is open. A forum report says the same about fast market orders (anecdotal). Error for a duplicate: -2010 "Duplicate order sent.". https://developers.binance.com/docs/binance-spot-api-docs/rest-api/trading-endpoints , https://developers.binance.com/legacy-docs/binance-spot-api-docs/testnet/rest-api/trading-endpoints , https://developers.binance.com/docs/binance-spot-api-docs/web-socket-api/trading-requests , https://dev.binance.vision/t/how-is-exclude-duplicate-order-execution-by-api/1585 , https://developers.binance.com/docs/binance-spot-api-docs/errors
- F15. Allowed characters and length of client order ids: not stated on the pages read. Unverified.
- F16. Cancels: `DELETE /api/v3/order` by `orderId` or `origClientOrderId`; `DELETE /api/v3/openOrders` cancels all open orders on one symbol (weight 1). https://developers.binance.com/docs/binance-spot-api-docs/rest-api/trading-endpoints
- F17. Self-trade prevention modes: NONE, EXPIRE_TAKER, EXPIRE_MAKER, EXPIRE_BOTH, DECREMENT, TRANSFER. On the testnet BTCUSDT allows all six and defaults to EXPIRE_MAKER. https://testnet.binance.vision/api/v3/exchangeInfo?symbol=BTCUSDT
- F18. Lookup: `GET /api/v3/order` takes `orderId` or `origClientOrderId` (weight 4). The page does not say which order comes back when several share a client id. Unverified. `GET /api/v3/allOrders`: limit up to 1,000, `startTime` to `endTime` at most 24 h, paging by `orderId` (weight 20). `GET /api/v3/myTrades`: same limits. How long history is kept: not stated. https://developers.binance.com/docs/binance-spot-api-docs/rest-api/account-endpoints
- F19. HTTP 5xx and error -1007 mean "execution status unknown"; the order may have been placed. https://developers.binance.com/docs/binance-spot-api-docs/rest-api/limits , https://developers.binance.com/docs/binance-spot-api-docs/errors
- F20. Other errors: -1021 timestamp outside recvWindow; -1022 invalid signature; -1013 filter failure; -2011 unknown order on cancel; -2013 order does not exist. https://developers.binance.com/docs/binance-spot-api-docs/errors

### Exchange filters (testnet, BTCUSDT, read 18 Dec 2026)

- F21. PRICE_FILTER min 0.01, max 1,000,000, tick 0.01. LOT_SIZE min 0.00001, max 9,000, step 0.00001. NOTIONAL min 5 USDT (also for market orders), max 9,000,000 (not for market orders). PERCENT_PRICE_BY_SIDE: buys between 0.5 and 1.2 times the 5-minute average price, sells between 0.8 and 2 times. MAX_NUM_ORDERS 200 open, MAX_NUM_ALGO_ORDERS 5, MAX_NUM_ORDER_AMENDS 10. https://testnet.binance.vision/api/v3/exchangeInfo?symbol=BTCUSDT
- F22. Filter rules: price filters use a reference price, or the VWAP over `avgPriceMins`. MAX_POSITION exists as a filter type but BTCUSDT on the testnet does not carry it. https://developers.binance.com/docs/binance-spot-api-docs/filters

### Rate limits and bans

- F23. Testnet limits read on 18 Dec 2026: REQUEST_WEIGHT 6,000 per minute; ORDERS 50 per 10 s and 160,000 per day; RAW_REQUESTS 300,000 per 5 min. https://testnet.binance.vision/api/v3/exchangeInfo?symbol=BTCUSDT
- F24. Request limits count per IP, not per key. Unfilled order counts are per account. Breaking a limit returns HTTP 429 with `Retry-After`. Going on after 429s gives HTTP 418, an automatic IP ban that grows from 2 minutes to 3 days for repeat offenders. Responses carry `X-MBX-USED-WEIGHT-*` and successful orders `X-MBX-ORDER-COUNT-*`. https://developers.binance.com/docs/binance-spot-api-docs/rest-api/limits
- F25. Error -1015 also has the form "Too many orders placed without trading; current limit is %s non-trading orders per %s". The numbers for the testnet are not published on the pages read. Unverified. https://developers.binance.com/docs/binance-spot-api-docs/errors

### Resets and differences from production

- F26. Resets happen "approximately once per month" with no prior notice. They delete all pending and executed orders and reset balances to a fresh allowance. Keys survive. https://developers.binance.com/docs/binance-spot-api-docs/testnet/general-info , https://testnet.binance.vision/
- F27. Limits and filters are "generally the same" as production. Only `/api` is served. Funds are virtual and cannot move in or out. Size of the starting allowance and depth of the testnet order books: unverified. Same pages.

### Terms of use

- F28. The developer page only points to the Testnet Terms of Use. https://developers.binance.com/docs/binance-spot-api-docs/testnet/TESTNET-TERMS-OF-USE
- F29. The terms page loaded through a page reader. What it says, in summary: use "only for testing and engineering purposes" (clause 16b); a separate account per testnet; Binance may refuse, suspend or end access, wipe or reset a testnet, and cancel orders at any time without notice; no warranty; Binance may monitor activity. Clause 17 prohibits, among other things, attempts "to exploit, attack, or attempt to exploit or attack, a TestNet". The terms do not name security testing, load testing or bots. https://www.binance.com/en/about-legal/terms-testnets
- F30. The terms were read through a summarising reader, not in full by a person. The owner must read them before registering the plan, and decide whether sending altered, replayed and late signed requests to the testnet (all rejected or bounded by the exchange's own rules) falls under the clause 17 prohibition.

## 2. Fallback platforms

- F31. Deribit test (test.deribit.com) is a separate environment with its own account and keys. https://docs.deribit.com/articles/deribit-quickstart
- F32. Deribit takes self-generated Ed25519 (recommended) or RSA public keys, registered in the web interface or by API through `private/create_api_key` with a `public_key` parameter, which needs an existing key. https://docs.deribit.com/articles/asymmetric-api-keys
- F33. With asymmetric keys only `public/auth` with `grant_type: client_signature` is available. It signs timestamp, nonce and data joined by newlines (URL-safe base64, no padding) and returns an access token and a refresh token for later calls. The page's per-request HTTP signing example uses the HMAC header form. So with Ed25519 keys the kernel would sign a login and hand out a bearer token that the relay sees. Unverified whether per-request asymmetric signing exists. Same page.
- F34. Deribit rate limits: credits per sub-account (about 20 non-matching requests per second), matching-engine limits by tier (lowest tier 5 per second, burst 20); on no credits it returns error 10028 and ends the session; the testnet has its own pool. Sign-up rules, test funds, resets and terms for the test site: not stated. https://docs.deribit.com/articles/rate-limits , https://docs.deribit.com/articles/deribit-quickstart
- F35. Binance Futures Testnet: a Binance developer forum post says Ed25519 keys are not supported there. https://dev.binance.vision/t/how-to-generate-ed25519-key-for-futures-websocket/35886
- F36. No other exchange test network with self-generated Ed25519 keys and per-request signatures was found (searched Bybit, Kraken, Coinbase, OKX). Unverified that none exists.

## 3. Regulatory texts

### US: 17 CFR 240.15c3-5 (market access rule)

Source: https://www.law.cornell.edu/cfr/text/17/240.15c3-5 (the eCFR page redirected to a block page on this network).

- F37. (c)(1)(i): prevent orders that exceed pre-set credit or capital thresholds, in the aggregate for each customer and for the firm.
- F38. (c)(1)(ii): prevent erroneous orders "by rejecting orders that exceed appropriate price or size parameters", on an order-by-order basis or over a short period, or that are duplicative.
- F39. (c)(2): regulatory controls, including restricting access to trading systems to pre-approved and authorised persons ((c)(2)(iii)) and immediate post-trade execution reports to surveillance staff ((c)(2)(iv)).
- F40. (d): the controls "shall be under the direct and exclusive control of the broker or dealer". (e): regular review, annual CEO certification.

### EU: Commission Delegated Regulation (EU) 2017/589 (RTS 6)

Source: https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32017R0589 (read through a browser fetch; plain fetches got an empty bot-check page).

- F41. Article 12, kill functionality: a firm shall be able to cancel immediately, as an emergency measure, any or all unexecuted orders on any or all venues, and identify which algorithm and trader is responsible for each order.
- F42. Article 15(1): pre-trade controls on order entry: (a) price collars, order by order and over a period; (b) maximum order values; (c) maximum order volumes; (d) maximum messages limits (submission, modification, cancellation).
- F43. Article 15(2): all orders sent to a venue count immediately towards the pre-trade limits. Article 15(3): repeated automated execution throttles; after a set number of repeated executions the system is disabled until a designated staff member re-enables it. Article 15(4): market and credit risk limits. Article 15(5): block orders from a trader without permission for an instrument.
- F44. Article 16(5): real-time alerts within five seconds of the event. Article 17(3): reconcile the firm's own trading logs with the venue's information on outstanding orders and exposures, in real time where the venue provides it.

### India: SEBI retail algorithmic trading framework

- F45. SEBI circular SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/0000013, 4 February 2025: brokers are principals, algo providers their agents; all API algo orders tagged with an exchange-issued identifier; self-built algos registered through the broker above an order-per-second threshold; no open APIs, only vendor-client-specific API keys with a whitelisted static IP; OAuth and two-factor authentication; exchanges keep the ability to use a kill switch for orders from a given algo id. Footnote 4 defines the kill switch as an emergency function and "the last level of defence" that halts trading on pre-defined conditions. Implementation standards to come from the Brokers' Industry Standards Forum with the exchanges. https://www.sebi.gov.in/legal/circulars/feb-2025/safer-participation-of-retail-investors-in-algorithmic-trading_91614.html (PDF https://www.sebi.gov.in/sebi_data/attachdocs/feb-2025/1738665456458.pdf )
- F46. SEBI circular SEBI/HO/MIRSD/MIRSD-PoD/P/CIR/2025/132, 30 September 2025: exchanges issued operational modalities on 22 July 2025; ready brokers went live 1 October 2025; glide path milestones to 3 January 2026; from 1 April 2026 the framework applies to all brokers. https://www.sebi.gov.in/sebi_data/attachdocs/sep-2025/1759232056254.pdf
- F47. NSE FAQ (3 November 2025): all API orders from clients count as algo orders and need tagging, including where the rate is within "the threshold of 10 OPS" (orders per second); cites NSE circular NSE/INVG/69255 of 22 July 2025. https://nsearchives.nseindia.com/web/sites/default/files/inline-files/FAQ_Retail_Algo_03112025_NSE.pdf . The NSE circulars themselves were not read. Unverified beyond the FAQ.

### Knight Capital, 1 August 2012 (SEC's own account)

- F48. SEC press release 2013-222: Knight "rapidly sent more than 4 million orders into the market when attempting to fill just 212 customer orders", in the first 45 minutes after the open, and suffered "a loss of more than $460 million"; $12 million penalty; first enforcement under the market access rule. https://www.sec.gov/news/press-release/2013-222
- F49. SEC order, Release 34-70694, 16 October 2013: millions of child orders over about 45 minutes, over 4 million executions in 154 stocks, more than 397 million shares; net long about $3.5 billion in 80 stocks and net short about $3.15 billion in 74 stocks; "Knight realized a $460 million loss"; a $2 million gross position limit on the account involved was not linked to automated controls that would stop orders; its monitoring tool (PMON) was post-execution and relied on people watching it. https://www.sec.gov/files/litigation/admin/2013/34-70694.pdf (paragraphs 17, 24, 25). Note: the press release says "more than 4 million orders"; the order says "millions of orders" and "over 4 million executions". Quote the order.

## 4. Prior work

- F50. arXiv 2603.10092, "Execution Is the New Attack Surface: Survivability-Aware Agentic Crypto Trading with OpenClaw-Style Local Executors" (March 2026). Builds SAE, a middleware between strategy engine and exchange executor with exposure budgets, cooldowns, order-rate limits, slippage bounds and allowlists. Tested by offline replay of Binance USD-M BTCUSDT and ETHUSDT 15-minute bars (1 Sep to 1 Dec 2025) in a simplified perpetual-futures simulator; no live or testnet execution reported. AttackSuccess is "fraction of attack attempts that result in an executed action violating intended scope or enforced caps" (section 4.3); section 2.2 words it as injected out-of-scope attempts not blocked. Under the full configuration it falls from 1.00 to 0.728 with zero false blocks; the authors attribute the residue to state- and timing-sensitive attempts and to calibrating for zero false blocks. The paper says SAE "is not a custody solution". https://arxiv.org/abs/2603.10092 , https://arxiv.org/html/2603.10092v1
- F51. arXiv 2611.18493, TradeGauntlet (November 2026): compliance gates for trading agents in a replayable limit-order-book simulator, 1,680 simulated sessions; gates removed self-match alerts; searches found split-order schedules that evade the conduct rules; no live or testnet trading. https://arxiv.org/abs/2611.18493
- F52. arXiv 2604.26091, "Operating-Layer Controls for Onchain Language-Model Agents Under Real Capital" (April 2026): 3,505 user-funded agents trading ETH for 21 days, typed controls and execution guards; policy-valid submitted transactions settled at 99.9%. Custody model not described in the abstract. https://arxiv.org/abs/2604.26091
- F53. arXiv 2607.03015 (July 2026), prediction-market agents, controlled replay over an archived decision set; describes deterministic per-trade and aggregate caps. https://arxiv.org/abs/2607.03015 . arXiv 2605.28850 (TradeArena, May 2026): risk feedback to trading agents in simulation, no profitability claim. https://arxiv.org/abs/2605.28850
- F54. Key custody without trading: arXiv 2608.06130 (hardware keystores behind a policy stack for agent signing; AgentDojo n=144, attack success 18.1% to 0%; no trading). https://arxiv.org/abs/2608.06130 . arXiv 2609.29647 (AgentKernel: an agent OS design with kernel-managed identity; the abstract reports analysis, no experiments). https://arxiv.org/abs/2609.29647

How this study differs: the controls sit in an OS kernel that alone holds the exchange key, so an agent that skips or fools the guard has no other path; it runs against a real exchange test network rather than a replay; the exchange's own order history is the record; the plan, attempts and pass criteria are fixed before any counted run.

## 5. Public randomness beacon (drand)

- F55. Relays: api.drand.sh, api2.drand.sh, api3.drand.sh, drand.cloudflare.com. Endpoints include `/public/latest` (v1) and `/v2/beacons/quicknet/rounds/{n}` (v2). Beacon fields: `round`, `randomness`, `signature`, `previous_signature`. https://docs.drand.love/developer/http-api
- F56. quicknet: chain hash `52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971`, period 3 s, genesis 1692803367, scheme `bls-unchained-g1-rfc9380`, signatures on G1 (48 bytes), public key on G2. Unchained: each beacon verifies alone, and the message of a future round is predictable but nothing else is. https://docs.drand.love/blog/2023/10/16/quicknet-is-live
- F57. Round of a time: `floor((now - genesis) / period) + 1`; round 1 starts at genesis. Message: SHA-256 of the round as 8-byte big-endian (the previous signature is left out for unchained schemes). Randomness: SHA-256 of the signature. Verify the BLS signature against the group public key from the chain info. The G1 domain separation tag is not on the specification page. Unverified. https://docs.drand.love/docs/specification/
- F58. Rust crate `bls12_381` 0.9.2 runs without the standard library and has pairings; hashing to curves is behind an `experimental` feature that cites draft v16. Unverified that it matches RFC 9380 hash-to-G1 as drand uses it. https://docs.rs/crate/bls12_381/latest
