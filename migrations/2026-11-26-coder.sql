BEGIN;

-- Task Coder run state and its permanent review handoff.
CREATE TABLE IF NOT EXISTS coder_run (
    id uuid PRIMARY KEY,
    pool_id uuid,
    task_id uuid NOT NULL UNIQUE REFERENCES task(id) ON DELETE CASCADE,
    task_public_id text NOT NULL,
    assigned_bot_id uuid NOT NULL REFERENCES users(id),
    created_by uuid NOT NULL REFERENCES users(id),
    change_name text NOT NULL,
    branch text NOT NULL,
    phase text NOT NULL DEFAULT 'queued' CHECK (phase IN
        ('queued','preparing','working','waiting','pausing','paused','publishing','ready_for_review','failed','resetting')),
    turn_id text NOT NULL DEFAULT '',
    slot text NOT NULL DEFAULT '',
    revision bigint NOT NULL DEFAULT 0,
    last_turn_seq bigint NOT NULL DEFAULT 0,
    input_seq bigint NOT NULL DEFAULT 0,
    entry_seq bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coder_run_assigned ON coder_run(assigned_bot_id,created_at,id);

CREATE TABLE IF NOT EXISTS coder_input (
    run_id uuid NOT NULL REFERENCES coder_run(id) ON DELETE CASCADE,
    seq bigint NOT NULL,
    id uuid NOT NULL UNIQUE,
    kind text NOT NULL CHECK (kind IN ('prompt','answer','pause','reset')),
    body text NOT NULL,
    turn_id text NOT NULL,
    question_id text NOT NULL,
    answers jsonb NOT NULL CHECK (jsonb_typeof(answers)='array'),
    created_by uuid NOT NULL REFERENCES users(id),
    PRIMARY KEY (run_id,seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS coder_input_answer ON coder_input(run_id,question_id) WHERE kind='answer';

CREATE TABLE IF NOT EXISTS coder_entry (
    run_id uuid NOT NULL REFERENCES coder_run(id) ON DELETE CASCADE,
    key text NOT NULL,
    first_seq bigint NOT NULL,
    seq bigint NOT NULL,
    content jsonb NOT NULL CHECK (jsonb_typeof(content)='object'),
    preview jsonb,
    PRIMARY KEY (run_id,key),
    UNIQUE (run_id,seq)
);
CREATE INDEX IF NOT EXISTS coder_entry_question ON coder_entry(run_id,(content->>'question_id')) WHERE content->>'kind'='question';

CREATE TABLE IF NOT EXISTS coder_catalog (
    pool_id uuid PRIMARY KEY,
    epoch bigint NOT NULL,
    available boolean NOT NULL,
    changes text[] NOT NULL,
    error text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Requests carry a hash only. A reset leaves spent user keys and a receipt
-- identifying the task and assigned pool for retries from a retired run.
CREATE TABLE IF NOT EXISTS coder_receipt (
    kind text NOT NULL CHECK (kind IN ('human','worker','reset')),
    scope_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    task_id uuid NOT NULL REFERENCES task(id) ON DELETE CASCADE,
    run_id uuid NOT NULL,
    fingerprint text NOT NULL,
    PRIMARY KEY (kind,scope_id,operation_id)
);
CREATE INDEX IF NOT EXISTS coder_receipt_run ON coder_receipt(run_id);

-- run_id is provenance. Completed handoffs belong to the task through a reset.
CREATE TABLE IF NOT EXISTS coder_publication (
    id uuid PRIMARY KEY,
    task_id uuid NOT NULL REFERENCES task(id) ON DELETE CASCADE,
    run_id uuid NOT NULL,
    change_name text NOT NULL,
    verified_at timestamptz NOT NULL,
    repositories jsonb NOT NULL CHECK (jsonb_typeof(repositories)='array')
);
CREATE INDEX IF NOT EXISTS coder_publication_task ON coder_publication(task_id,verified_at,id);

COMMIT;
