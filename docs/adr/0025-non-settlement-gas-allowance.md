# Non-settlement cancellation gas allowance

Status: accepted

Spec: docs/shared/design-document.md#track-a
      https://bleu.github.io/byos-docs/design-document#track-a

## Context

Abandoning a settlement can make the driver replace its pending transaction with
a self-transfer. The former fraction-of-cap debit did not account for this gas
cost and recovered only a fraction of the proposal's penalty cap.

## Decision

Use a fixed gas allowance alongside the full proposal cap. An auction gas-price
snapshot gives a deterministic native-token amount without adding cancellation
receipt discovery or RPC to notification handling. The allowance approximates the
self-transfer cost; it does not claim exact receipt-based reimbursement.

Keep ADR-0021's start and abandonment evidence requirements, correction handling,
and attempt-scoped debit identity. Freeze calculation inputs and the amount in
the attempt so retries and replica recovery cannot reprice a signed debit.
Missing financial inputs require reconciliation.

Keep collateral admission unchanged: the simulated settlement gas covers the
cancellation allowance. The ledger contract remains policy-agnostic; the service
and database enforce financial eligibility.

## Consequences

The database must validate the new formula using the attempt's policy version and
gas-price snapshot. Migration preserves stored attempts and signed transaction
bytes. Deploy notification writers and penalty workers together after migration.
