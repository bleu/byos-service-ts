-- Stop old financial workers before applying this migration.
-- Duplicates can only come from the pre-0021 insert race (check, then insert).
-- Only internal sub-solvers are live, so any double charge is internal: keep one
-- row per proposal, preferring a cleared row so the ledger matches collections.
DELETE FROM buffer_entries b
USING (
 SELECT id, row_number() OVER (PARTITION BY proposal_id ORDER BY cleared DESC, id) AS rn
 FROM buffer_entries
) d
WHERE b.id = d.id AND d.rn > 1;
--> statement-breakpoint
DROP INDEX buffer_entries_proposal_id_idx;
CREATE UNIQUE INDEX buffer_entries_proposal_id_idx ON buffer_entries (proposal_id);
--> statement-breakpoint
CREATE TABLE operator_nonces (id TEXT PRIMARY KEY, next_nonce BIGINT NOT NULL CHECK (next_nonce >= 0));
ALTER TABLE debit_operations ADD COLUMN operator_key TEXT;
ALTER TABLE debit_operations ADD COLUMN operator_nonce BIGINT;
CREATE UNIQUE INDEX debit_operations_operator_nonce_idx ON debit_operations(operator_key, operator_nonce);
