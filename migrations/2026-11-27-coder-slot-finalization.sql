BEGIN;

ALTER TABLE coder_run DROP CONSTRAINT IF EXISTS coder_run_phase_check;
-- A follow-up accepted just before the upgrade may never have reached Kilo.
-- Retain the user's text and publish a new entry sequence for open task pages.
WITH pending AS (
    SELECT e.run_id, e.key, r.entry_seq + row_number() OVER (PARTITION BY r.id ORDER BY i.seq) AS next_seq
    FROM coder_run r
    JOIN coder_input i ON i.run_id=r.id AND i.kind='prompt' AND i.seq>r.last_turn_seq
    JOIN coder_entry e ON e.run_id=r.id AND e.key='input/' || i.id::text
    WHERE r.phase='ready_for_review'
), cancelled AS (
    UPDATE coder_entry e SET seq=p.next_seq, content=e.content || '{"status":"cancelled"}'::jsonb,
        preview=e.preview || '{"status":"cancelled"}'::jsonb
    FROM pending p WHERE e.run_id=p.run_id AND e.key=p.key RETURNING e.run_id, e.seq
)
UPDATE coder_run r SET entry_seq=c.last_seq
FROM (SELECT run_id, max(seq) AS last_seq FROM cancelled GROUP BY run_id) c
WHERE r.id=c.run_id;

-- Published runs still hold their original slot. The owning worker must
-- acknowledge local cleanup before the task can display completion.
UPDATE coder_run SET phase='finalizing', revision=revision+1 WHERE phase='ready_for_review';
ALTER TABLE coder_run ADD CONSTRAINT coder_run_phase_check CHECK (phase IN
    ('queued','preparing','working','waiting','pausing','paused','publishing','finalizing','completed','failed','blocked','resetting'));

COMMIT;
