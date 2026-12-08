BEGIN;

CREATE TABLE IF NOT EXISTS coder_dm_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES coder_run(id) ON DELETE CASCADE,
    body text NOT NULL,
    available_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coder_dm_outbox_run_order ON coder_dm_outbox(run_id, id);

COMMIT;
