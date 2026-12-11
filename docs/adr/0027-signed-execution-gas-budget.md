# Signed execution gas budget

Status: accepted

Spec: docs/shared/design-document.md#signed-execution-gas-budget
      https://bleu.github.io/byos-docs/design-document#signed-execution-gas-budget

## Context

The contract generation adds a signed execute-body budget without emitting gas
telemetry. Existing service gas estimates cover the whole settlement.

## Decision

Carry the signed value unchanged through the API, candidate store, signing,
calldata and history. Keep financial gas measurements separate so a declared
ceiling cannot influence pricing. Preserve legacy NULL values instead of
inventing a commitment absent from historical signatures. Decode historical
receipts using their stored Trampoline address and the same four-field `Executed` event ABI.

Clients that simulate locally derive a budget with explicit headroom. The shared
pipeline uses full-settlement simulated gas with 50% plus 30,000 gas headroom,
then re-signs. The 50% allows undoing a maximum 20% refund (25% uplift)
and adding 20% execution headroom. This is a conservative estimate, not
execute-body telemetry. Simpler
baseline and private-MM clients explicitly sign 1,000,000 gas. The service validates
the final signed proposal, including the contract gas check.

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
