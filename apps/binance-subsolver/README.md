# Binance sub-solver

Configure the app with `.env.example` (local execution), or the root
`.env.binance-subsolver.example` for Docker Compose.

Discovery supports three modes:

- `orderbook`: poll the CoW orderbook at `DISCOVERY_URL`.
- `aws`: poll auction snapshots at `DISCOVERY_URL`.
- `solve`: receive auction pushes at `POST /solve` on `SOLVE_PORT` (default
  3001). Set `SUBSOLVER_BEARER`; callers must send
  `Authorization: Bearer <token>`. `DISCOVERY_URL` is optional in this mode.

Polling modes use `POLL_INTERVAL_SECONDS`. Solve mode processes each push,
serializes overlapping requests, and returns after its processing cycle. Its
response is an acknowledgement; proposals are submitted separately to BYOS.

All modes use the same selection as Fynd: newly seen sell orders plus the
top `CLOSE_TO_EXECUTION_TOP_N` orders by relative spread (default 20).
The first snapshot selects only the top N. Selection remembers all input UIDs,
even when BYOS backoff prevents quoting. Existing proposal refresh eligibility
still applies after selection.

Run with `docker compose --profile binance-subsolver up --build`. The caller
must be able to reach the listener: within the Compose network use
`http://binance-subsolver:3001/solve`. Publish the configured port when the
caller is outside that network. When running both sub-solvers directly on the
same host, assign different `SOLVE_PORT` values.

Both apps share the solve listener and selection components in
`packages/subsolver-core`.

## Correlated-asset slippage

`CORRELATED_SLIPPAGE_BPS` defaults to `5` (0.05%). It replaces
`BINANCE_SLIPPAGE_BPS` when both trade tokens belong to the same hardcoded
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
Below the threshold, including missing sell-token prices, Binance builds only the
two quotes with the highest advertised buy-token output. At or above the threshold,
it builds all SWAP-mode quotes. Equal quote IDs are built only once.
The gate applies to `solve`, `aws`, and `orderbook` discovery.

Each completed build immediately proceeds through local simulation, final signing,
and submission, without waiting for sibling builds or submissions. Routes below
the order limit are excluded, and identical executable routes are deduplicated.
Failed builds and simulations do not suppress siblings. Each submission uses its
own nonce and budget slot.

`BINANCE_QUOTE_CONCURRENCY` also bounds the number of build-to-submission pipelines
across all overlapping cycles. Slots remain occupied until the BYOS response,
providing backpressure through simulation and submission. Local simulations have
an independent `SIMULATION_CONCURRENCY` limit (default 32).

BYOS simulates each proposal and selects the best eligible score using delivered
output and gas. Submission does not cancel older proposals for the same order;
withdraw a specific candidate with the existing signed `DELETE /proposal/{id}`.
The local live-order map tracks a refresh cooldown, not exclusive ownership of
one proposal ID. HTTP 429 stops further submissions until the retry window.

## Buy-token sweeping

`SHOULD_SWEEP_BUY_TOKENS` defaults to `true`. When enabled, `WEIROLL_CONTRACT`
is required and must point to an **EnsoRouter**, not the delegatecall-only
Weiroll singleton used by CoW Shed. For BNB mainnet, use
`0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf`
([deployment record](https://github.com/EnsoBuild/shortcuts-client-contracts/blob/main/broadcast/EnsoRouterDeployer.s.sol/56/run-latest.json)).
Startup resolves `shortcuts()` and checks that the executor has code and
recognizes the configured router through `executor()`. Other chains require a
compatible deployment on that chain. No deployment lookup runs while building routes.

After the Binance swap, the route temporarily approves the executor, calls the
router with a Weiroll program that reads `buyToken.balanceOf(trampoline)` and
transfers that amount to settlement, then revokes the approval. These calls are
atomic with the settlement. Approval must go to the resolved executor, not the
router, and must be revoked because anyone can submit programs through the router.
The sweep includes existing balances of that buy token. It does not sweep other
tokens or native currency. Observed delivery above Binance's guaranteed minimum raises the bid to the
midpoint (rounded down), with `minBuyAmount = quoteBuyAmount`. Delivery below
that signed floor will revert during execution.

Set `SHOULD_SWEEP_BUY_TOKENS=false` to preserve the previous behavior: transfer
only `minReceiveAmount` to settlement and leave surplus in the trampoline.
`WEIROLL_CONTRACT` can be omitted when sweeping is disabled. Existing deployments
must configure the router or explicitly disable sweeping before upgrading.

Validate the deployed executor on a disposable BNB fork (requires Anvil):

```sh
RUN_ONCHAIN_TESTS=1 BNB_FORK_RPC_URL=https://bsc-dataseed.bnbchain.org \
  pnpm test:onchain tests/onchain/src/binance-buy-token-sweep.test.ts
```

## Local bid simulation

The simulator shares Fynd's policy: up to `SIMULATION_CONCURRENCY` concurrent simulations (default 32) across all cycles,
using real user capital and VaultRelayer approvals. Authorization overrides grant
a dummy submitter access and presign a synthetic trade in settlement; no user
signature or token balance/approval overrides are needed. The delivery amount
comes only from the expected Trampoline's matching `Executed` event.

Hooks supplied by discovery are preserved. Flash-loan and opaque wrapped orders
are skipped. BYOS still validates the actual order and final signed proposal.
The RPC must support `eth_simulateV1` with state overrides or the existing
`eth_estimateGas` / `debug_traceCall` fallback. BNB uses the latest block's state
and timestamp plus one second. Without buy-token sweeping, only the guaranteed
minimum is transferred and there is ordinarily no observed uplift to bid.
