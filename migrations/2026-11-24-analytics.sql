-- One-time destructive analytics cutover. Stop the worker and pause new requests first.
BEGIN;

DO $$
BEGIN
    -- All previous versions used analytics_request_receipt. The remaining legacy
    -- names cover partially installed releases. A completed cutover has none.
    IF to_regclass('analytics_receipt') IS NULL
       OR to_regclass('analytics_request_receipt') IS NOT NULL
       OR to_regclass('analytics_update_receipt') IS NOT NULL
       OR to_regclass('analytics_delivery') IS NOT NULL
       OR to_regclass('analytics_completed_reset') IS NOT NULL
       OR to_regclass('analytics_retired_request') IS NOT NULL THEN
        IF to_regclass('analytics_receipt') IS NOT NULL THEN
            IF EXISTS (SELECT 1 FROM analytics_receipt) THEN
                RAISE EXCEPTION 'mixed analytics layouts: existing unified receipts prevent destructive cutover';
            END IF;
        END IF;
        -- Drop related tables in one statement to handle the input/question FK cycle.
        DROP TABLE IF EXISTS analytics_request_receipt, analytics_update_receipt, analytics_delivery,
            analytics_completed_reset, analytics_retired_request, analytics_receipt, analytics_dm_outbox,
            analytics_admin_action, analytics_pool, analytics_question, analytics_entry, analytics_input,
            analytics_session;
    END IF;
END $$;

-- OpenSpec analytics transport
CREATE TABLE IF NOT EXISTS analytics_session (
 id uuid PRIMARY KEY,
 task_id uuid NOT NULL UNIQUE REFERENCES task(id) ON DELETE CASCADE,
 task_public_id text NOT NULL,
 assigned_bot_id uuid NOT NULL REFERENCES users(id),
 created_by uuid NOT NULL REFERENCES users(id),
 source jsonb NOT NULL,
 phase text NOT NULL DEFAULT 'queued' CHECK (phase IN ('queued','preparing','exploring','awaiting_input','proposing','validating','publishing','completed','cancelled','failed')),
 resume_phase text CHECK (resume_phase IN ('exploring','proposing')),
 busy boolean NOT NULL DEFAULT false,
 readiness boolean,
 revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
 last_input_seq bigint NOT NULL DEFAULT 0 CHECK (last_input_seq >= 0),
 last_entry_seq bigint NOT NULL DEFAULT 0 CHECK (last_entry_seq >= 0),
 last_service_seq bigint NOT NULL DEFAULT 0 CHECK (last_service_seq >= 0),
 result jsonb,
 lease_token text,
 lease_worker_id text,
 lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
 lease_expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 reset_requested_at timestamptz,
 CHECK ((phase='awaiting_input') = (resume_phase IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS analytics_session_assigned ON analytics_session(assigned_bot_id,id);
CREATE TABLE IF NOT EXISTS analytics_input (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES analytics_session(id) ON DELETE CASCADE,
 input_seq bigint NOT NULL CHECK (input_seq > 0),
 client_operation_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('start','message','answer','cancel')),
 body text NOT NULL DEFAULT '',
 question_id uuid,
 question_revision bigint CHECK (question_revision > 0),
 answers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(answers)='array'),
 delivery_outcome text CHECK (delivery_outcome IN ('accepted','rejected','superseded')),
 execution_outcome text CHECK (execution_outcome IN ('completed','rejected','superseded','cancelled')),
 created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(session_id,input_seq), UNIQUE(session_id,id),
 CHECK ((kind='answer') = (question_id IS NOT NULL AND question_revision IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS analytics_input_single_start ON analytics_input(session_id) WHERE kind='start';
CREATE INDEX IF NOT EXISTS analytics_input_pending ON analytics_input(session_id,input_seq) WHERE delivery_outcome IS NULL OR execution_outcome IS NULL;
CREATE TABLE IF NOT EXISTS analytics_entry (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES analytics_session(id) ON DELETE CASCADE,
 entry_seq bigint NOT NULL CHECK (entry_seq > 0),
 kind text NOT NULL CHECK (kind IN ('input','input_delivery','input_resolved','assistant','progress','question','question_resolved','summary','phase','error','result')),
 input_id uuid,
 body text NOT NULL DEFAULT '',
 data jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(session_id,entry_seq),
 FOREIGN KEY(session_id,input_id) REFERENCES analytics_input(session_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS analytics_entry_input_receipt ON analytics_entry(session_id,input_id) WHERE kind='input';
CREATE TABLE IF NOT EXISTS analytics_question (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES analytics_session(id) ON DELETE CASCADE,
 input_id uuid NOT NULL,
 runtime_question_id text NOT NULL,
 runtime_session_id text NOT NULL,
 phase text NOT NULL CHECK (phase IN ('exploring','proposing')),
 items jsonb NOT NULL CHECK (jsonb_typeof(items)='array'),
 status text NOT NULL CHECK (status IN ('pending','submitted','answered','superseded','cancelled')),
 revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
 answer_input_id uuid,
 UNIQUE(session_id,id),
 FOREIGN KEY(session_id,input_id) REFERENCES analytics_input(session_id,id),
 FOREIGN KEY(session_id,answer_input_id) REFERENCES analytics_input(session_id,id),
 CHECK (status NOT IN ('submitted','answered') OR answer_input_id IS NOT NULL)
);
DO $$ BEGIN
    ALTER TABLE analytics_input ADD CONSTRAINT analytics_input_question_fk
        FOREIGN KEY(session_id,question_id) REFERENCES analytics_question(session_id,id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS analytics_question_pending ON analytics_question(session_id,id) WHERE status IN ('pending','submitted');
-- User keys are scoped to the actor; worker keys are scoped to the live session.
-- After reset, keep only the user keys and one marker scoped to the assigned bot.
CREATE TABLE IF NOT EXISTS analytics_receipt (
    kind text NOT NULL,
    scope_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    session_id uuid REFERENCES analytics_session(id) ON DELETE CASCADE,
    payload_hash text,
    entry_seq bigint,
    snapshot jsonb,
    task_id uuid REFERENCES task(id) ON DELETE CASCADE,
    PRIMARY KEY (kind, scope_id, operation_id),
    FOREIGN KEY (session_id, entry_seq) REFERENCES analytics_entry(session_id, entry_seq),
    CHECK ((kind = 'reset') = (task_id IS NOT NULL)),
    CHECK ((session_id IS NULL) = (payload_hash IS NULL)),
    CHECK (kind IN ('user','reset') OR (session_id IS NOT NULL AND scope_id = session_id)),
    CHECK (CASE
        WHEN kind = 'user' AND session_id IS NOT NULL THEN num_nonnulls(entry_seq, snapshot) = 1
        WHEN kind = 'claim' THEN entry_seq IS NULL AND snapshot IS NOT NULL
        WHEN kind = 'update' THEN entry_seq IS NOT NULL AND snapshot IS NULL
        WHEN kind IN ('ack','release') THEN entry_seq IS NULL AND snapshot IS NULL
        WHEN kind IN ('user','reset') THEN session_id IS NULL AND entry_seq IS NULL AND snapshot IS NULL
        ELSE false
    END)
);
CREATE INDEX IF NOT EXISTS analytics_receipt_session ON analytics_receipt(session_id, entry_seq) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS analytics_receipt_reset ON analytics_receipt(operation_id) WHERE kind='reset';
CREATE INDEX IF NOT EXISTS analytics_receipt_task ON analytics_receipt(task_id) WHERE task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics_dm_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES analytics_session(id) ON DELETE CASCADE,
    entry_id uuid NOT NULL UNIQUE REFERENCES analytics_entry(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('question', 'finished', 'published')),
    available_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_dm_outbox_session_order ON analytics_dm_outbox(session_id, id);

-- Retain retired pool identities to fence delayed registrations after a volume replacement.
CREATE TABLE IF NOT EXISTS analytics_pool (
    bot_id uuid NOT NULL REFERENCES users(id),
    pool_id uuid NOT NULL,
    incarnation bigint NOT NULL CHECK (incarnation > 0),
    epoch bigint NOT NULL CHECK (epoch > 0),
    active boolean NOT NULL DEFAULT true,
    report_sequence bigint NOT NULL DEFAULT 0 CHECK (report_sequence >= 0),
    snapshot jsonb,
    report_hash text,
    received_at timestamptz,
    PRIMARY KEY (pool_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS analytics_pool_active ON analytics_pool(bot_id) WHERE active;

-- Deliberately no cascading references to the analysis, cancel input, task or user.
-- Operator history contains stable identifiers and bounded outcomes only.
CREATE TABLE IF NOT EXISTS analytics_admin_action (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    operation_id uuid NOT NULL UNIQUE,
    requested_by uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('stop','reset','drain','enable')),
    task_id uuid,
    analysis_id uuid,
    input_id uuid,
    pool_id uuid,
    slot text,
    generation bigint CHECK (generation >= 0),
    control_revision bigint CHECK (control_revision >= 0),
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    acknowledged_at timestamptz,
    completed_at timestamptz,
    outcome text CHECK (outcome IN ('released','reset_completed','rejected','superseded','cancelled','applied','stale_generation','stale_revision','unknown_slot','pool_replaced')),
    applied_revision bigint CHECK (applied_revision >= 0),
    CHECK ((completed_at IS NULL) = (outcome IS NULL)),
    CHECK ((kind IN ('stop','reset') AND task_id IS NOT NULL AND analysis_id IS NOT NULL AND pool_id IS NULL AND slot IS NULL AND generation IS NULL AND control_revision IS NULL) OR
           (kind IN ('drain','enable') AND task_id IS NULL AND analysis_id IS NULL AND pool_id IS NOT NULL AND slot IS NOT NULL AND generation IS NOT NULL AND control_revision IS NOT NULL)),
    CHECK ((kind='stop') = (input_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS analytics_admin_pending_pool ON analytics_admin_action(pool_id,seq) WHERE completed_at IS NULL;
CREATE INDEX IF NOT EXISTS analytics_admin_pending_analysis ON analytics_admin_action(analysis_id) WHERE completed_at IS NULL;

-- Install both analytics event types on databases predating the worker. Leave a
-- constraint which already includes them in place on subsequent applications.
DO $$
DECLARE
    current_check text;
BEGIN
    SELECT pg_get_constraintdef(oid) INTO current_check FROM pg_constraint
    WHERE conrelid='workspace_events'::regclass AND conname='workspace_events_event_type_check';
    IF current_check IS NULL OR position('''analytics_input_created''' IN current_check) = 0
       OR position('''analytics_session_updated''' IN current_check) = 0 THEN
        ALTER TABLE workspace_events DROP CONSTRAINT IF EXISTS workspace_events_event_type_check;
        ALTER TABLE workspace_events ADD CONSTRAINT workspace_events_event_type_check
            CHECK (event_type IN (
                'conversation_upserted',
                'conversation_removed',
                'membership_changed',
                'message_created',
                'message_updated',
                'message_deleted',
                'read_counter_updated',
                'notification_added',
                'notification_resolved',
                'call_invite_created',
                'call_invite_cancelled',
                'call_state_changed',
                'user_call_presence_changed',
                'thread_summary_updated',
                'reaction_updated',
                'user_identity_updated',
                'task_status_changed',
                'dm_history_cleared',
                'call_raised_hands_changed',
                'secret_history_invalidated',
                'task_comment_created',
                'spreadsheet_changed',
                'analytics_input_created',
                'analytics_session_updated'
              ));
    END IF;
END $$;

COMMIT;
