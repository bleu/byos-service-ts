# Non-settlement penalties: rollout and reconciliation

Deploy this correction with all old BYOS replicas stopped. Mixed old/new penalty
workers are unsafe because the old binary charges from proposal loss alone.

1. Stop the old BYOS HTTP processes and workers, allowing in-flight jobs to finish.
2. Back up the database and record the deployed image/commit.
3. Run the usual migration/startup with the new image. Migration 0016 creates the
   evidence tables and parks unfinished legacy non-settlement debit operations.
4. Verify timeout and `SolverOutbid` losses do not produce debit operations. A
   driver must provide matching auction/solution start and abandonment evidence
   before any new non-settlement debit is eligible. Drivers that do not emit
   `settlementStarted` produce no automated non-settlement charges.
5. Review historical charges and parked operations before taking any financial
   recovery action. This change neither refunds collateral nor broadcasts old
   transactions automatically.

Review new cases (missing cap, unexpected merging, or contradictory outcomes):

```sql
SELECT id, attempt_key, proposal_id, sub_solver, status, reconciliation_reason,
       started_at, abandoned_at, outcome, penalty_cap, amount, penalty_tx_hash
FROM settlement_attempts
WHERE status = 'needs_reconciliation'
ORDER BY id;

SELECT * FROM settlement_notifications WHERE attempt_id = :attempt_id ORDER BY id;
```

Review legacy operations:

```sql
SELECT id, source_id, sub_solver, amount, reason, status, transaction_hash,
       raw_transaction IS NOT NULL AS signed, last_error
FROM debit_operations
WHERE source_kind = 'non-settlement'
ORDER BY id;
```

A signed transaction can already be in a node's mempool even if its receipt is
missing. Check its on-chain outcome before compensating or authorizing any further
action. Do not blindly resume legacy operations: resuming the debit operation alone
does not establish liability or connect it to a new evidence-backed attempt.

For already debited proposals, correlate `proposals_log.penalty_tx_hash` with audit
and driver evidence. `SolverOutbid`, timeout, and `UnknownOutput` alone are not
sufficient evidence. Record any compensation decision and transaction separately;
keep the original charge and evidence intact.

For a new evidence-backed attempt paused solely because its retry budget was
exhausted, the existing `resume-debit` command rechecks the stored start and
abandonment evidence and atomically resumes both attempt and operation. It refuses
legacy operations and attempts with a conflicting outcome or other reconciliation
reason. It always preserves previously signed transaction bytes.

## Failure reasons (COW-1318)

Driver cancellations now appear as `settleFailed` / `DriverCancelled`, even when
there was no start notification and no penalty is eligible. Reverts appear as
`settleFailed` / `SettlementReverted`. `penaltyTxHash` remains the escrow debit
hash; a cancellation supplies no settlement transaction hash.

Deploy all notification writers and penalty workers together: older revert workers
select by status alone and cannot safely process the new cancellation rows.
No schema migration or historical repair is required. Pending legacy revert rows
with a null reason and a settlement hash remain eligible for the existing revert
worker. Historical losses stay unchanged; future repair must use retained driver
evidence and a separately reviewed financial policy.

## Cancellation gas allowance

Non-settlement attempts use the frozen proposal cap plus a fixed allowance of
25,000 gas at the bid's auction `effectiveGasPrice`. The allowance approximates
the driver's cancellation self-transfer; it does not require a cancellation
receipt. Matching start and abandonment evidence remains mandatory.

Stop all notification writers and penalty workers before applying migration 0017
and deploying the updated service. The migration adds the attempt gas-price
snapshot and updates the eligibility constraint. Restart all replicas with the
same image. Verify a new `confirmed-abandonment-v2` attempt records
`amount = penalty_cap + 25000 * auction_gas_price` and repeated notifications
produce one debit operation. Mined settlement reverts retain their receipt-based
calculation.

Missing or malformed cap or gas-price snapshots require reconciliation; never
substitute a live gas price. Inspect `policy_version` and `auction_gas_price`
alongside the stored amount. Existing attempts and signed debit operations retain
their frozen amounts and transaction bytes through migration and recovery.
