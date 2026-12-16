ALTER TABLE audit_events ADD COLUMN dedup_key TEXT UNIQUE;
CREATE TABLE penalty_entries (
 id BIGSERIAL PRIMARY KEY,
 source_operation_id BIGINT NOT NULL UNIQUE REFERENCES debit_operations(id),
 proposal_id BIGINT NOT NULL REFERENCES proposals_log(id),
 attempt_id BIGINT REFERENCES settlement_attempts(id),
 collection_operation_id BIGINT REFERENCES debit_operations(id),
 closed BOOLEAN NOT NULL DEFAULT FALSE,
 audit_event JSONB,
 audit_enqueued BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX penalty_entries_collection_idx ON penalty_entries(collection_operation_id, closed);
-- Existing signed operations must finish with their original source and transaction.
-- New unsigned source operations enter the ledger when the worker next sees them.

CREATE TABLE collateral_state (
 sub_solver TEXT PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 1,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO collateral_state (sub_solver, revision, updated_at)
 SELECT sub_solver, count(DISTINCT transaction_hash), max(updated_at)
 FROM debit_operations WHERE collected_amount IS NOT NULL GROUP BY sub_solver;
