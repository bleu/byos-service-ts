# Audit remediation implementation record

The stack implements the decisions made during the review of COW-1370, COW-1371
and COW-1372. Baseline: dev with service PRs #185, #186, #187 and #193 included.
The [coverage matrix](audit-remediation-findings.md) maps all 1 critical and 16 high
review files to their implementation or existing mitigation.

## Service PR order

| PR | Base | Main change |
| --- | --- | --- |
| [#196](https://github.com/bleu/byos-service-ts/pull/196) | dev | Unique delivery sources, atomic batch reservation and durable operator nonce allocation |
| [#197](https://github.com/bleu/byos-service-ts/pull/197) | #196 branch | Zero-only v1 slippage configuration and retained delivery totals |
| [#198](https://github.com/bleu/byos-service-ts/pull/198) | #197 branch | Separate penalty ledger, collection triggers and collateral reservation |
| [#199](https://github.com/bleu/byos-service-ts/pull/199) | #198 branch | Global pause on shortfall, durable incident alerts, admin visibility and terminal reverted debits |
| [#200](https://github.com/bleu/byos-service-ts/pull/200) | #199 branch | Operator gas headroom and gas policy alignment |
| [#201](https://github.com/bleu/byos-service-ts/pull/201) | #200 branch | Redirect rejection, duplicate forwarding and stale replica state protection |
| Financial recovery guards (this PR) | #201 branch | Prefetch revision fencing, signer-scoped nonce recovery, receipt-status verification and separate pending-balance visibility |

The final follow-up also pins the complete specification and tests collection/pause
against the current embedded Escrow generation. Keep the stack together for release;
individual intermediate PRs are review slices, not separate deployment approvals.

## Confirmed policy

- Keep the configurable slippage feature, but default both limits to zero and reject
  nonzero values during v1 configuration parsing. Signed minimum and quote must be equal.
- Observe every successful settlement. Retain gross positive, gross negative and net
  delivery slippage separately from penalties. Delivery credits do not offset penalties.
- Accumulate revert and evidence-backed non-settlement liabilities. Collect the full
  pending penalty balance at or above MIN_COLLATERAL / 5, or when pending penalties
  reduce available collateral below minimum. No age-triggered collection.
- Reserve pending liabilities before collection, including during uncertain outcomes
  or manual reconciliation. A confirmed partial collection closes its batch. Record
  requested amount, actual collection and collection shortfall; do not charge a closed
  shortfall against future deposits.
- A confirmed shortfall, including zero collection, requests global Escrow.pause().
  Notify Slack; unpause is manual. Never automatically freeze/unfreeze addresses.
  Bidding and settlement continue under normal collateral checks; deposits/debits remain
  available. Paused/frozen status alone does not ban funded addresses from bidding.
- Do not automatically retry or replace a confirmed reverted debit. Save transaction
  hash, block number, block timestamp, calldata, from and to. Keep liability reserved.
  Reverted or uncertain debit outcomes alone do not trigger a pause.
- Recover uncertain pause transactions with their original bytes and bounded attempts.
  A confirmed reverted pause requires manual reconciliation. Slack failure cannot prevent
  pause recovery. Completed incidents do not reactivate after a manual unpause.
- Supported replicas share Postgres, Redis, chain, Escrow and operator identity.
  Independent databases controlling the same Escrow/operator are unsupported.
- Keep the route budget's post-execution check. There is no new hard route gas cap.
  Keep signed-allowance pricing and the existing 30k buffer. Operator transaction limits
  have independent headroom; this is not an extra penalty or gas-cut charge.

## Existing dependencies and retained limits

- Existing [service #194](https://github.com/bleu/byos-service-ts/pull/194) is expected
  to merge directly into main. It is not required to merge into dev. Production startup
  must use its nonblank bearer and submitter requirements at rollout.
- Merge existing [spec #40](https://github.com/bleu/byos-docs/pull/40), then the
  [spec companion #41](https://github.com/bleu/byos-docs/pull/41). Refresh the submodule
  commit if either is squash-merged. The final service stack pins the companion revision.
- Open service #128 proposes separate sell-order pricing changes and is not a dependency.
  Existing #195 token-list work is also separate from this stack.
- Transfer cooldowns and global pause mitigate immediate collateral escape. Automatic
  recipient tracing/recovery is not implemented. Manual recovery must respect the traced
  collateral cap. Arbitrarily long outages retain shortfall risk.
- The signed route allowance is checked after execution. Reverted execution can exceed
  it before failing, bounded by the driver transaction limit. Actual receipt cost remains
  the revert liability basis. Refund/outside-body variance remains an accepted estimate risk.

## Validation and rollout

Local checks cover unit, DB, Redis, integration, type checks, lint/OpenAPI and focused
real-Escrow Anvil tests. Full Docker CoW-stack E2E tests are not part of the local run.
See PR descriptions for counts and focused cases. No live deployment was performed.

Stop old HTTP/financial writers before the coordinated cutover. Apply migrations 0021
through 0025 in journal order. Reconcile duplicate delivery history before 0021; do not
erase financial evidence to make a migration pass. Preserve old signed operations,
contract generation, amounts and nonce reservations. Drain old loose submissions.

Set both slippage limits to zero. Configure Slack token/channel for delivery. The database
pool minimum is three connections; production defaults to 50. Use shared stores for replicas.
Do not reset Redis/database auction ID markers during normal operation. If the driver
auction sequence is deliberately reset, coordinate marker reset with all writers stopped.
