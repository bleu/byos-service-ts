# Active-active replicas and durable debit operations

Status: accepted

Spec: docs/shared/design-document.md#penalties
      https://bleu.github.io/byos-docs/design-document#penalties

## Context

The service's proposal state and solution attribution already live in Postgres, and BullMQ distributes a scheduled job through its shared Redis queue. Multiple replicas therefore improve HTTP availability and worker failover without requiring a leader.

The remaining replica-local inputs were the latest auction gas price and penalty retry maps. The latter is unsafe: a process can crash after submitting an irreversible escrow debit and before recording its result, and a replacement worker can construct a second debit.

## Decision

Every replica may serve both HTTP listeners and start every BullMQ worker. There is no leader election or designated worker replica.

`/solve` persists the valid auction `effectiveGasPrice` and its timestamp in Postgres. Validation workers refresh that shared value once per tick; `DEFAULT_GAS_PRICE` remains the fallback before the first auction.

Every chargeable event has one Postgres debit operation, protected by a unique source key. A worker owns an operation only through an expiring database lease. The operation records its attempts, retry state, errors, signed raw transaction and hash. It is signed and persisted before first broadcast. A successor inspects or rebroadcasts precisely those bytes; it never signs a replacement debit. After ten failed attempts it is parked in `needs_reconciliation` until an operator explicitly resumes it.

## Consequences

- A worker crash can delay a debit, but cannot cause a second debit for its event.
- Buffer ledger batches are chargeable events and use the same operation protocol.
- Fleet-wide RPC concurrency and deployment consistency remain operational concerns, outside this decision.

## Replica accounting and nonce allocation

Delivery entries have database-enforced proposal uniqueness. Batch membership,
amount and reservation commit in one transaction under an address-scoped lock.
This prevents separate snapshots from clearing uncharged entries. Reserved entries
continue to reduce admission collateral until collection is finalized.

Each operator transaction reserves a nonce in Postgres before signing. The nonce
belongs to its operation, survives retries before signing, and cannot be allocated
to another operation. Initial allocation accounts for legacy signed bytes that
might not have been broadcast. A changed operator identity cannot reuse a reservation.
This separates uniqueness across operations from the lease that owns one operation.

Replicas must share Postgres, Redis, chain, Escrow and operator identity. Independent
databases controlling the same Escrow/operator are unsupported. Stop old workers
before migration 0021; do not mix binaries without nonce coordination. The migration
removes duplicate delivery rows left by the earlier insert race, keeping one row per
proposal and preferring a cleared one. This is acceptable only because every live
sub-solver is internal, so a past double charge moves no external funds. Once external
sub-solvers are live, duplicates must be reconciled (and refunded) instead of deleted.

## Bid collateral across replicas

The final check and submitted proposal insert use a Postgres transaction-scoped
advisory lock keyed by sub-solver. All replicas serialize that decision against
the same rows. Postgres releases the lock on commit or rollback, and the service
returns a bid only after commit is confirmed. Quotes use neither the lock nor the
insert.
