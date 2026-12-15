# Signed execution gas budget

Status: accepted

Spec: docs/shared/design-document.md#signed-execution-gas-budget
      https://bleu.github.io/byos-docs/design-document#signed-execution-gas-budget

## Context

The contract generation adds a signed execute-body budget and emits the exact
pre-refund measurement in Executed. Existing service gas estimates cover the whole settlement.

## Decision

Carry the signed value unchanged through the API, candidate store, signing,
calldata and history. Price the unused signed execution headroom in addition to
raw simulated transaction gas, so generous budgets internalize successful route
gas variance and compete on their full allowance. Preserve legacy NULL values instead of
inventing a commitment absent from historical signatures. Decode historical
receipts using their stored Trampoline address and legacy four-field ABI. New
receipts use `Executed(orderUidHash, delta, floor, ceiling, gasUsed)`.

Clients that simulate locally derive a budget with explicit headroom. The shared
Fynd/Binance pipeline uses a generous provisional signed limit, reads `gasUsed`
from exactly one matching Executed event, and signs the final bid with
`ceil(gasUsed * 110 / 100)`. Reject missing, duplicate, zero or over-budget event
measurements. The 10% buffer allows for execution variance but does not guarantee
success. Do not add full-settlement costs or a refund adjustment: the event reports
execute-body gas before refunds. Simpler baseline and private-MM clients explicitly
sign 1,000,000 gas. The service validates the final signed proposal independently.

Keep the post-execution check to avoid per-call accounting or a separate executor's
call/copy/dispatch overhead. The driver separately estimates and caps the whole
settlement transaction. This bounds transaction expenditure but does not stop a
failed proposal at its signed budget; gas spent before a revert is still charged.

## Alternatives considered

- Using only the signed limit omits settlement overhead. Instead replace only
  the measured execute-body portion of the simulated transaction.
- Pricing only observed simulation gas leaves BYOS exposed to successful
  execution anywhere up to a much larger signed budget.
- Removing simulated refunds is unnecessarily conservative for this policy;
  accept the risk that refunds or outside-body gas change after simulation.
- Backfilling old rows would falsely attribute a commitment to an old signature.
- Automatically deploying or migrating contracts with this change would couple
  code review to operational state. Rollout remains a separate coordinated action.

## Consequences

This is a breaking proposal/API/contract generation. Drain outstanding submissions
before cutover and preserve old generation configuration for pending financial
operations. The new nullable database columns exist for historical rows only; new
requests require a positive uint256 decimal string. Scoring, gas cuts and new
collateral exposure now price the signed allowance and retain the 30k buffer
once. Persist raw simulation gas independently from the decimal-TEXT estimate.
Historical estimates stay NULL, and historical in-flight reserves retain their
original basis. Actual-receipt revert debits remain unchanged; unused allowance
is not rebated. No additional service-level maximum is introduced because larger
allowances reduce competitiveness and remain subject to user fill constraints.
The contract gas check is not a hard gas-forwarding cap, and the driver's separate
transaction cap does not guarantee headroom up to the signed allowance.

## Operator transaction gas is a separate policy

Escrow debit/pause transactions use an estimated execution limit plus 50,000 gas,
with a 150,000 gas floor. A permissionless withdrawal of accumulated debits can
reset storage after estimation and increase the next debit's cost. An account can
also receive collateral between estimation and execution. Headroom covers these
state changes without changing requested liability or the route gas cut; only
actual gas used is paid. Validate this against the pinned contract generation.

A confirmed reverted debit is not automatically retried or replaced. Preserve its
block and transaction evidence for manual reconciliation (ADR-0027). Uncertain
broadcasts recover their original bytes. This does not change the signed route
budget's post-execution check or introduce a hard execution gas cap.

The pricing estimate remains full simulated transaction gas plus unused signed
execute-body allowance, then the existing 30k buffer once. Simulated refunds and
outside-body variance retain the accepted risks above. Successful settlements do
not create an additional gas-variance liability. Reverted settlements use actual
receipt cost plus their frozen cap; confirmed abandonment uses its frozen cap plus
25,000 gas at the frozen auction price. Those sources accumulate before collection.
