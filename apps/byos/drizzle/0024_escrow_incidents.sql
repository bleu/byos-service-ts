CREATE TABLE escrow_incidents (
 id BIGSERIAL PRIMARY KEY, operation_id BIGINT NOT NULL UNIQUE REFERENCES debit_operations(id),
 kind TEXT NOT NULL, sub_solver TEXT NOT NULL, status TEXT NOT NULL, details JSONB NOT NULL,
 notification_key TEXT NOT NULL DEFAULT '', pause_operation_id BIGINT REFERENCES debit_operations(id),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Historical collections are not fresh incidents. Create incidents when new
-- collection evidence is first recorded, not by backfilling old shortfalls.
