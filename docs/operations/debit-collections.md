# Debit collection accounting

Migration `0018_debit_collections` adds nullable `collected_amount` and `shortfall`
TEXT columns to `debit_operations`. The existing `amount` stays the requested
amount. New values are decimal native-token amounts in wei, derived from the
confirmed Escrow `Debited` event before source finalization.

Historical completed rows remain null in both columns. The migration does not
rewrite audit payloads, frozen liabilities, signed bytes, transaction hashes,
retry state, or source keys. Null means unknown collection evidence, not zero.
Pending operations gain collection evidence when their receipt is processed.

A confirmed partial debit completes the chargeable event. Buffer clearing closes
the exact entry batch and records the unrecovered portion as a BYOS loss; no debt
is retained for later deposits. Worker recovery inspects the same persisted
transaction and records its receipt result without signing another debit.
An empty balance does not revert: the Escrow emits `Debited` with a zero
collection and the full shortfall, and the operation completes like any other
partial collection.

Financial audit payloads retain `amount` for actual collection and add
`requestedAmount` and `shortfall`. Older queued audit jobs may omit the new fields
and still render. Notifications and logs report the amounts separately. The admin
overview sums recorded shortfalls across all debit types; old payloads without
shortfall evidence contribute no recorded shortfall. Historical records are not
reinterpreted.

The contract owns the arithmetic invariant: collection plus shortfall equals the
request. The service trusts it and only verifies event identity (Escrow emitter,
sub-solver, reason, and exactly one debit event).

## Penalty ledger cutover (migration 0023)

Stop every old financial worker before applying migrations 0021 through 0023.
Drain old loose submissions before the v1 zero-slippage configuration cutover.
Keep the Escrow generation, signer and chain configuration of signed operations.

Unsigned revert and evidence-backed abandonment sources enter the penalty ledger.
Existing signed operations retain their original source and bytes and finish through
legacy recovery. Never insert a second liability for a signed source. A reserved nonce
also requires review if its source is corrected before signature: do not silently
abandon nonce space or create a replacement debit.

Inspect ledger source amount, exact batch membership, actual collection and recorded
collection shortfall separately. Closed shortfalls must not become debt against a new
deposit. A failed or uncertain collection keeps its liability reserved. Financial audit
outbox entries have stable identities and are re-enqueued after Redis outages.

Replicas must use the same database and Redis. Collection updates a shared balance
cache revision; candidates validated before that collection must be resubmitted.

## Shortfall and debit failure response (migration 0024)

Configure both SLACK_TOKEN and SLACK_CHANNEL to deliver incident alerts. Missing Slack
configuration does not stop a pause; undelivered incident notifications remain in Postgres.
The admin Escrow incidents page shows requested amount, collected amount, recorded
collection shortfall and response history, with an optional sub-solver filter.

A confirmed shortfall requests a global Escrow pause. Check the source and pause
transactions before manually calling unpause(). Never infer that bidding has stopped:
only collateral transfers and withdrawal executions are blocked. A new incident after
manual unpause can pause again; old completed incidents do not reactivate themselves.

For a reverted debit, use the saved block and transaction evidence to review the failure.
No automatic new debit is signed. Do not blindly resume consumed transaction bytes.
Unknown broadcasts recover the same bytes until the retry budget requires review.
Pause recovery follows the same signed-byte rule; a reverted pause needs manual action.

The database pool requires at least three connections for independent durable writes
while source and control locks are held. VALIDATION_CONCURRENCY enforces that minimum.
Stop old workers before applying migration 0024. Historical shortfalls are not backfilled
as new automatic pause incidents. No automatic freeze or unfreeze is introduced.

## Pending batches and operator nonce recovery

Apply the stack as one release with the old financial workers stopped. Migration
0021 deduplicates delivery entries, keeping one per proposal and preferring a
cleared row. Before running it, check whether any row it would remove belongs to
a frozen debit. Migration 0025 checks exact membership and amounts for unfinished
buffer debits, including on databases where 0021 already ran. If a batch fails
the check, inspect the source IDs, entries and stored receipts before continuing.
Preserve frozen liability and signed bytes until the operator reconciles the
operation. Take a fresh backup before repairing the affected ledger.

If the worker reports an unsigned debit nonce requiring recovery, use the operation
ID and the reserved operator nonce in the log. Check the stored transaction fields,
the operator address and chain, and both latest and pending transaction counts.
After addressing the cause of the failure, run
`pnpm --filter @byos/byos debit:resume <operation-id>` from a built release.
The worker retains the reserved nonce and uses any previously persisted signature.
If source evidence now conflicts, or the nonce has been consumed by a different
transaction, reconcile with the operator before resuming. Keep the nonce
reservation and counter intact during investigation.

A delivery with a nonzero token gap and a missing auction reference price stays
pending with its authenticated receipt delta. Restore the original auction's
buy-token reference price in proposal history once that evidence is available.
The worker then values the retained delta and records the ledger entry once.
Exact delivery completes immediately and creates no ledger entry.
