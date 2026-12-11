# Signed execution gas budget

Status: accepted

Spec: docs/shared/design-document.md#signed-execution-gas-budget
      https://bleu.github.io/byos-docs/design-document#signed-execution-gas-budget

## Context

The contract generation adds a signed execute-body budget and emits the exact
pre-refund measurement in Executed. Existing service gas estimates cover the whole settlement.

## Decision

Carry the signed value unchanged through the API, candidate store, signing,
calldata and history. Keep financial gas measurements separate so a declared
ceiling cannot influence pricing. Preserve legacy NULL values instead of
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

- Replacing settlement gas with the signed limit conflates scopes and lets the
  sub-solver influence gas-cut sizing.
- Backfilling old rows would falsely attribute a commitment to an old signature.
- Automatically deploying or migrating contracts with this change would couple
  code review to operational state. Rollout remains a separate coordinated action.

## Consequences

This is a breaking proposal/API/contract generation. Drain outstanding submissions
before cutover and preserve old generation configuration for pending financial
operations. The new nullable database columns exist for historical rows only; new
requests require a positive uint256 decimal string. Existing scoring and debit
policy remain unchanged. The contract gas check is not a hard gas-forwarding cap.
