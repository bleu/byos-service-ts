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

Request alternatives only when the remaining sell value exceeds the configurable
`SIGNIFICANT_NATIVE_TOKEN_WEI` threshold (default `10^18` wei). Equality, smaller
values, and missing prices select a single route. The setting is parsed exactly
as a nonnegative decimal `bigint` and applies to all discovery modes. Public
orderbook auctions supply prices via `prices`; normalize that format alongside
the driver's `tokens[].referencePrice`.
Select at most three distinct executable alternatives by advertised buy-token
output (after provider fees where available). Binance previously preferred short
calldata. Fynd discovers up to three pool-disjoint alternatives; it does not claim
to find the globally best three routes.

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
- All overlapping cycles share a four-simulation limit per process. Per-request
  transport timeouts bound RPC waits. Quote concurrency and BYOS request budgets
  continue to apply; simulation itself does not spend a BYOS request.
- Local simulations increase latency and RPC load. Lowering the significance
  threshold also increases vendor requests for alternatives. Late
  routes retain ADR-0023's behavior and can enter a subsequent auction.
- The settlement presignature mapping uses a known contract layout, unlike
  token-specific balance and allowance storage. An on-chain regression test
  verifies it against GPv2Settlement using real approvals and token transfers.
