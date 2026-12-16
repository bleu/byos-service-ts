-- UTF-8 fixes the digest input independently of the client encoding.
CREATE FUNCTION byos_source_digest(source text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT sha256(convert_to(source, 'UTF8')) $$;
--> statement-breakpoint
DROP INDEX debit_operations_source_idx;
CREATE UNIQUE INDEX debit_operations_source_idx
 ON debit_operations(source_kind, byos_source_digest(source_id));
--> statement-breakpoint
CREATE TABLE delivery_observations (
 proposal_id BIGINT PRIMARY KEY REFERENCES proposals_log(id),
 delta TEXT,
 completed BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX delivery_observations_pending_idx ON delivery_observations(proposal_id) WHERE NOT completed;
-- Carry over live work, without replaying historical settlements already swept.
INSERT INTO delivery_observations (proposal_id)
 SELECT p.id FROM proposals p WHERE p.status = 'settled'
 AND NOT EXISTS (SELECT 1 FROM buffer_entries b WHERE b.proposal_id = p.id);
CREATE FUNCTION queue_delivery_observation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status = 'settled' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
  INSERT INTO delivery_observations (proposal_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER queue_delivery_observation
 AFTER INSERT OR UPDATE OF status ON proposals_log
 FOR EACH ROW EXECUTE FUNCTION queue_delivery_observation();
--> statement-breakpoint
ALTER TABLE debit_operations ADD COLUMN audit_event JSONB;
CREATE INDEX debit_operations_audit_pending_idx ON debit_operations(id) WHERE audit_event IS NOT NULL;
--> statement-breakpoint
-- A deployment that ran an earlier 0021 variant may already have lost members.
-- Refuse to resume a frozen debit whose exact delivery entries cannot be matched.
DO $$ BEGIN
 IF EXISTS (
  SELECT 1 FROM debit_operations d
  WHERE d.source_kind = 'buffer' AND d.status NOT IN ('cancelled', 'completed')
  AND (
   d.source_id !~ ('^subsolver:' || d.sub_solver || ':entries:[1-9][0-9]*(,[1-9][0-9]*)*$')
   OR EXISTS (
    SELECT 1
    FROM unnest(string_to_array(split_part(d.source_id, ':', 4), ',')) member(id)
    LEFT JOIN buffer_entries b ON b.id::text = member.id AND b.sub_solver = d.sub_solver
    HAVING count(DISTINCT b.id) <> count(*) OR COALESCE(sum(b.native_token_amount::numeric), 0) <> d.amount::numeric
   )
  )
 ) THEN
  RAISE EXCEPTION 'Unfinished buffer debit membership or amount requires manual reconciliation';
 END IF;
END $$;
