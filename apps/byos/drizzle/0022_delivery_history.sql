-- Preserve delivery evidence when settled live proposals are swept.
ALTER TABLE buffer_entries DROP CONSTRAINT IF EXISTS buffer_entries_proposal_id_fkey;
ALTER TABLE buffer_entries ADD CONSTRAINT buffer_entries_proposal_id_fkey
 FOREIGN KEY (proposal_id) REFERENCES proposals_log(id);
