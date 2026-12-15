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
