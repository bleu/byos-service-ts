# Simulation-based sell-order pricing

Status: proposed

Spec: docs/shared/design-document.md#order-flow
      docs/shared/design-document.md#solver-engine
      docs/shared/design-document.md#simulation
      docs/shared/design-document.md#buffer-debits

This proposes an amendment to the shared specification's description of
`quoteBuyAmount` as the clearing-price ceiling for sell orders. That wording
must be aligned in the shared specification before this policy is treated as
normative. The specification remains the source of truth for the signed proposal
fields, settlement floor, and escrow accounting.

## Context

The quote cap chosen in ADR-0012 and ADR-0019 deliberately left simulated output
above the signed quote in settlement as slippage. Binance can now sweep its full
buy-token balance to settlement while quoting only its guaranteed minimum. A
route quoting 101 and delivering 102 therefore competed as 101, hiding output
that the simulation had already observed at settlement.

## Decision

Prefer observed delivery for sell-order pricing so that a better route competes
on all the output it delivers. Apply the same amount in ingestion profitability,
auction ranking, gas-cut sizing, and solution clearing prices to avoid selecting
a route using one output estimate and encoding another. Centralize the choice
rather than retaining independent expressions in validation and `/solve`.

Retain the quote fallback for legacy candidates without a simulation result.
Rejecting those candidates would add a migration requirement unrelated to
recognizing over-delivery. A simulated zero is an observation, not missing data.

Preserve the existing cap for exact-output buy orders. If a route consumes 100
sell tokens for a signed 101 buy tokens but delivers 102, pricing at 102/100 while
filling exactly 101 would collect only about 99.02 sell tokens from the user.
That would underfund the route. Offering more output is meaningful for a sell
order; a buy order still fills its fixed output quantity.

Supersedes the sell-order quote-cap rationale in ADR-0012 and ADR-0019. The
signed quote, signed minimum, signature, interactions, and gas-cut mechanics
retain their existing meanings; do not rewrite signed amounts to match a
simulation.

## Consequences

Pricing may promise more than the signed floor or quote. Simulation is a
snapshot, so execution between that floor and the simulated amount can create
negative settlement slippage without triggering the trampoline's floor revert.
The driver's subsequent simulations remain relevant, but do not guarantee that
output cannot move before mining.

The existing signed-quote-based buffer debit policy is not changed by this
pricing decision. In particular, fixed-amount proposals are not made eligible
for buffer accounting just because their simulation over-delivers. BYOS takes
the exposure arising from bidding output above the signed quote; changing
sub-solver liability would require a separate accounting decision.
