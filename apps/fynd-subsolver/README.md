# Fynd sub-solver

`apps/fynd-subsolver` is the BSC-only Fynd executable. It is intentionally
separate from the baseline reference sub-solver so deployment configuration,
logs, and provider changes do not overlap.

Copy `.env.fynd-subsolver.example` and this app's `config.toml.example` to the
repository root, set the BSC endpoints, funded key, settlement address, and
`TYCHO_API_KEY`, then run:

```sh
docker compose --profile fynd-subsolver up --build
```

The sidecar runs `serve --chain bsc`. This app retries `/v1/info` during
warm-up, validates its chain and router once, and checks `/v1/health` before
requesting quotes.

`FYND_SLIPPAGE_BPS` (default `50`, or 0.5%) is passed to Fynd when
encoding the swap. Fynd's returned `feeBreakdown.minAmountReceived` is the initial quote. After local
simulation, both signed proposal amounts use the midpoint between that quote
and observed delivery when delivery is higher (rounded down to token atoms).
`minBuyAmount` and `quoteBuyAmount` always remain equal.

## Correlated-asset slippage

`CORRELATED_SLIPPAGE_BPS` defaults to `5` (0.05%). It replaces
`FYND_SLIPPAGE_BPS` when both trade tokens belong to the same hardcoded
basket on the configured chain. Other pairs and chains without defined baskets
keep the ordinary slippage (default `50` bps). An explicit `0` is supported;
the correlated value is used directly, without clamping to ordinary slippage.

Both sub-solvers share the registry in
[`correlated-assets.ts`](../../packages/subsolver-core/src/correlated-assets.ts).
It initially defines ETH, USD, EUR, BTC, and BNB baskets for chain `56`.
Add another chain ID there to extend the policy for supported providers.
Address matching is case-insensitive and uses the original order tokens,
including the native BNB sentinel. Provider chain and order restrictions still apply.

Staking tokens may have accruing exchange rates. Basket membership does not
guarantee parity or available liquidity; tighter slippage can reduce successful fills.

## Alternative routes

`SIGNIFICANT_NATIVE_TOKEN_WEI` is a nonnegative decimal integer in native wei,
parsed as `bigint`. It defaults to `1000000000000000000` (1 BNB on BNB Chain).
Only orders whose remaining sell value is **strictly greater** request up to
three routes. At or below the threshold, or when the sell-token price is missing,
request and simulate one route. A value of `0` enables alternatives for every
order with a positive known native sell value. The gate applies to `solve`, `aws`,
and `orderbook` discovery; the latter also reads the public auction's `prices` map.

Fynd returns one best route per request. The
sub-solver makes up to three requests: the first is unrestricted, and subsequent
requests exclude all pools used by earlier responses. It submits up to three distinct viable
routes; this is a bounded search for pool-disjoint alternatives, not a guarantee
of Fynd's global top three routes. A later quote failure preserves earlier usable
results. Duplicate calldata is not submitted repeatedly, and quote age is checked
again after alternative requests finish.

This requires route-filter support: the client and development sidecar use
Fynd `0.125.2`, matching the production sidecar version. Every route uses the
same full sell amount; these are alternatives, not partial routes to combine.

Each alternative has its own signed proposal and nonce and consumes one BYOS
submission-budget slot. BYOS simulates and selects the best eligible candidate;
a failed alternative does not discard its siblings. Posting a new proposal does
not cancel old alternatives. Withdraw an individual candidate with a signed
`DELETE /proposal/{id}`. The local order map tracks only the refresh cooldown;
HTTP 429 stops further submissions until the retry window.

## Local bid simulation

Up to three routes are ranked by advertised output after provider fees and
simulated before signing their final proposals. Failed simulations are skipped.
The shared simulator runs at most `SIMULATION_CONCURRENCY` simulations (default 32) across overlapping
cycles, uses a dummy submitter, and temporarily authorizes a synthetic presigned
trade owned by the user. Only authenticator, Escrow role, and settlement
presignature state are overridden. Token balances and VaultRelayer approvals
are real and must be sufficient. The user's signature is not needed.

Hooks are preserved when supplied by discovery. Flash-loan and opaque wrapped
orders are skipped because their outer execution is not modeled. This measures
route delivery; BYOS independently checks the real order, authorization, and final
signed floor. Delivery below the raised floor reverts at settlement time.
The RPC must support `eth_simulateV1` with state overrides or the existing
`eth_estimateGas` / `debug_traceCall` fallback. BNB simulations pin the latest
block and use its timestamp plus one second.
