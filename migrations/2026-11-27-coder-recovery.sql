BEGIN;

ALTER TABLE coder_run DROP CONSTRAINT IF EXISTS coder_run_phase_check;
ALTER TABLE coder_run ADD CONSTRAINT coder_run_phase_check CHECK (phase IN
    ('queued','preparing','working','waiting','pausing','paused','publishing','ready_for_review','finalizing','completed','failed','blocked','resetting'));

-- A manual reset acknowledgement keeps the confirming administrator and database time.
ALTER TABLE coder_receipt ADD COLUMN IF NOT EXISTS cleanup_confirmed_by uuid;
ALTER TABLE coder_receipt ADD COLUMN IF NOT EXISTS cleanup_confirmed_at timestamptz;

COMMIT;
