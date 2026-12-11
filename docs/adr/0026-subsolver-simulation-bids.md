# Sub-solvers sign bids derived from simulated route delivery

Status: accepted

Spec: docs/shared/design-document.md#proposal-schema
      docs/shared/design-document.md#simulation
      docs/shared/design-document.md#solver-engine

## Context

Fynd and Binance encode their provider's slippage-protected output as both signed
amounts. Routes can deliver more to settlement, but quote-capped BYOS pricing
cannot offer that improvement to the user. BYOS-side midpoint pricing put the
extra exposure on BYOS without a matching sub-solver guarantee. Sub-solvers own
their routes and can instead sign a stronger, enforceable minimum.

## Decision

The configurable `SIGNIFICANT_NATIVE_TOKEN_WEI` threshold (default `10^18` wei)
is parsed exactly as a nonnegative decimal `bigint` in all discovery modes.
Binance builds the top two advertised outputs below the threshold and all quotes
at or above it. Missing prices use zero native value. This replaces the original
single-route/top-three policy for Binance to reduce work on small orders while
allowing independent completed builds to bid without a batch barrier.
Fynd retains its single-route policy at or below the threshold, and discovers
up to three pool-disjoint alternatives above it. It does not claim to find the
globally best three routes. Public orderbook auctions supply prices via `prices`;
normalize that format alongside the driver's `tokens[].referencePrice`.

Before submission, simulate the original proposal and measure the expected
Trampoline's `Executed` delivery, matching its original order UID hash and signed
amounts. When output exceeds the initial quote, raise both signed amounts to the
quote plus half the difference, rounding down to token atoms. Equal amounts
remain equal. Re-sign the final proposal; do not change route interactions.

Use a synthetic presigned sell trade to pull the actual fill from the original
owner, whose address and expiry are available in the UID. Derive its independent
UID using the deployed settlement domain separator. Override only that UID's
`preSignature` entry, the authenticator code, and the Escrow's dummy-submitter
role. No token balances, approvals, user code, or filled amounts are overridden.
Preserve supplied hooks; skip flash-loan and opaque wrapped orders until their
outer execution can be simulated. Existing shared settlement encoding and trace
fallback are reused. BNB retains its latest-block / timestamp-plus-one behavior.

The synthetic trade is only a route-delivery measurement. Its receiver, amounts,
appData, and UID need not match the signed user order. It does not establish user
authorization, original UID fillability, or real receiver-specific payout behavior.
BYOS independently validates the original order and final proposal. Synthetic
presignature overrides never enter a submission or persistent chain state.

## Consequences

- `minBuyAmount = quoteBuyAmount`: a mined delivery below the midpoint reverts,
  rather than settling with a gap covered by BYOS buffers.
- Simulations that fail, lack a matching event, or encounter unavailable RPCs
  produce no proposal. There is no unsimulated fallback.
- All overlapping cycles share a configurable simulation limit per process
  (`SIMULATION_CONCURRENCY`, default 32). Per-request
  transport timeouts bound RPC waits. Quote concurrency and BYOS request budgets
  continue to apply; simulation itself does not spend a BYOS request.
- Local simulations increase latency and RPC load. Lowering the significance
  threshold also increases vendor requests for alternatives. Late
  routes retain ADR-0023's behavior and can enter a subsequent auction.
- The settlement presignature mapping uses a known contract layout, unlike
  token-specific balance and allowance storage. An on-chain regression test
  verifies it against GPv2Settlement using real approvals and token transfers.

## Streaming revision

Binance builds the two greatest advertised buy-token outputs below the significance
threshold and all quotes at or above it. Missing prices use zero native value.
Completed builds proceed independently through simulation and submission, avoiding
a slow sibling build delaying a ready route. A process-wide limit, using
`BINANCE_QUOTE_CONCURRENCY`, bounds build-to-submission pipelines across cycles.
Fynd retains its existing alternative selection. Simulation concurrency is
configured independently to tune RPC capacity without changing quote concurrency.

## Signed gas-budget revision

Use a 5,000,000-gas provisional signed budget for discovery simulation. Read the
matching event's execute-body usage, then sign the final bid with measured usage
plus 10% (rounded up), using `ceil(gasUsed * 110 / 100)`. The BYOS service independently simulates that
final signed proposal before admitting it. Keep the provider route unchanged.
