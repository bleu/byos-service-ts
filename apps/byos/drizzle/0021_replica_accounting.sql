-- Stop old financial workers before applying this migration.
-- Refuse ambiguous history rather than delete evidence or guess which debit was valid.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM buffer_entries GROUP BY proposal_id HAVING count(*) > 1) THEN
  RAISE EXCEPTION 'Duplicate buffer entries require manual reconciliation before migration 0021';
 END IF;
END $$;
--> statement-breakpoint
DROP INDEX buffer_entries_proposal_id_idx;
CREATE UNIQUE INDEX buffer_entries_proposal_id_idx ON buffer_entries (proposal_id);
--> statement-breakpoint
CREATE TABLE operator_nonces (id TEXT PRIMARY KEY, next_nonce BIGINT NOT NULL CHECK (next_nonce >= 0));
ALTER TABLE debit_operations ADD COLUMN operator_key TEXT;
ALTER TABLE debit_operations ADD COLUMN operator_nonce BIGINT;
CREATE UNIQUE INDEX debit_operations_operator_nonce_idx ON debit_operations(operator_key, operator_nonce);
