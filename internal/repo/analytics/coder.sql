-- name: CoderRunByTask :one
SELECT * FROM coder_run WHERE task_id=$1;
-- name: CoderRunLocked :one
SELECT * FROM coder_run WHERE id=$1 FOR UPDATE;
-- Hold the owning pool row against retirement until the human input commits.
-- name: CoderInputPoolActive :one
SELECT active FROM analytics_pool WHERE bot_id=$1 AND pool_id=$2 FOR SHARE;
-- name: CoderRuns :many
SELECT * FROM coder_run WHERE assigned_bot_id=$1 AND (pool_id IS NULL OR pool_id=sqlc.arg(pool_id)::uuid)
AND phase<>'completed' AND (sqlc.arg(enabled)::boolean OR phase IN ('finalizing','blocked','resetting')) ORDER BY created_at,id;
-- name: CoderRunCreate :one
INSERT INTO coder_run (id,task_id,task_public_id,assigned_bot_id,created_by,change_name,branch,turn_id)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *;
-- name: CoderRunUpdate :one
UPDATE coder_run SET phase=$2, turn_id=$3, slot=$4, revision=revision+1, entry_seq=$5,input_seq=$6,last_turn_seq=$7, pool_id=sqlc.narg(pool_id) WHERE id=$1 RETURNING *;
-- name: CoderRunDelete :exec
DELETE FROM coder_run WHERE id=$1;
-- name: CoderInputs :many
SELECT * FROM coder_input WHERE run_id=$1 AND seq>sqlc.arg(after_seq)::bigint ORDER BY seq LIMIT 200;
-- name: CoderInputCreate :exec
INSERT INTO coder_input(run_id,seq,id,kind,body,turn_id,question_id,answers,created_by)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);
-- name: CoderEntryUpsert :execrows
INSERT INTO coder_entry (run_id,key,first_seq,seq,content,preview) VALUES ($1,$2,$3,$3,$4,$5)
ON CONFLICT (run_id,key) DO UPDATE SET seq=excluded.seq,content=excluded.content,preview=excluded.preview
WHERE coder_entry.content IS DISTINCT FROM excluded.content;
-- name: CoderEntries :many
SELECT first_seq,seq,COALESCE(preview,content)::jsonb AS content FROM coder_entry WHERE run_id=$1 AND seq>sqlc.arg(after_seq)::bigint ORDER BY seq LIMIT 201;

-- The caller holds the run lock. Give each interrupted row a new sequence for
-- incremental readers and retain its original position and full tool capture.
-- name: CoderInterruptActivities :execrows
WITH unfinished AS (
    SELECT e.key, sqlc.arg(after_seq)::bigint + row_number() OVER (ORDER BY e.first_seq) AS next_seq
    FROM coder_entry e
    WHERE e.run_id=sqlc.arg(run_id)::uuid AND e.content->>'kind' IN ('tool','model','assistant')
      AND e.content->>'status' IN ('pending','running')
), interruption AS (
    SELECT jsonb_build_object('status','interrupted','finished_at',sqlc.arg(stopped_at)::timestamptz) AS fields
)
UPDATE coder_entry e SET seq=u.next_seq, content=e.content || i.fields, preview=e.preview || i.fields
FROM unfinished u CROSS JOIN interruption i
WHERE e.run_id=sqlc.arg(run_id)::uuid AND e.key=u.key;
-- name: CoderFindQuestion :one
SELECT * FROM coder_entry WHERE run_id=$1 AND content->>'kind'='question' AND content->>'question_id'=sqlc.arg(question_id)::text;
-- name: CoderGetEntry :one
SELECT * FROM coder_entry WHERE run_id=$1 AND key=$2;

-- name: CoderReceipt :one
SELECT * FROM coder_receipt WHERE kind=$1 AND scope_id=$2 AND operation_id=$3;
-- name: CoderSaveReceipt :exec
INSERT INTO coder_receipt(kind,scope_id,operation_id,task_id,run_id,fingerprint)
VALUES ($1,$2,$3,$4,$5,$6);
-- name: CoderSaveResetReceipt :exec
INSERT INTO coder_receipt(kind,scope_id,operation_id,task_id,run_id,fingerprint,cleanup_confirmed_by,cleanup_confirmed_at)
VALUES ('reset',sqlc.arg(pool_id)::uuid,sqlc.arg(run_id)::uuid,sqlc.arg(task_id)::uuid,sqlc.arg(run_id)::uuid,
    sqlc.arg(fingerprint),sqlc.narg(confirmed_by)::uuid,
    CASE WHEN sqlc.narg(confirmed_by)::uuid IS NOT NULL THEN clock_timestamp() END);
-- name: CoderReleaseReceipts :exec
DELETE FROM coder_receipt WHERE kind='worker' AND run_id=$1;
-- name: CoderRetireInputs :exec
UPDATE coder_receipt SET fingerprint='' WHERE kind='human' AND run_id=$1;
-- name: CoderPublicationCreate :execrows
INSERT INTO coder_publication (id,run_id,task_id,change_name,verified_at,repositories) VALUES ($1,$2,$3,$4,$5,$6)
ON CONFLICT (id) DO NOTHING;
-- name: CoderPublications :many
SELECT * FROM coder_publication WHERE task_id=$1 ORDER BY verified_at DESC,id;
-- name: CoderGetPublication :one
SELECT * FROM coder_publication WHERE id=$1 AND task_id=$2;

-- name: CoderCatalogUpsert :exec
INSERT INTO coder_catalog(pool_id,epoch,available,changes,error) VALUES ($1,$2,$3,$4,$5)
ON CONFLICT (pool_id) DO UPDATE SET epoch=excluded.epoch,available=excluded.available,changes=excluded.changes,
error=excluded.error,updated_at=clock_timestamp();
-- name: CoderCatalogForBot :one
SELECT c.* FROM coder_catalog c
JOIN analytics_pool p ON c.pool_id=p.pool_id AND c.epoch=p.epoch
WHERE p.bot_id=$1 AND p.active AND p.received_at > clock_timestamp()-interval '20 seconds'
AND c.updated_at > clock_timestamp()-interval '3 minutes';
-- name: CoderSuggestedChange :one
SELECT COALESCE(result->>'change_name','')::text FROM analytics_session WHERE task_id=$1 AND reset_requested_at IS NULL;

-- name: CoderPendingQuestion :one
SELECT EXISTS(SELECT 1 FROM coder_entry WHERE run_id=$1 AND content->>'kind'='question' AND content->>'turn_id'=sqlc.arg(turn_id)::text AND content->>'status' IN ('pending','submitted'));
-- name: CoderFindInput :one
SELECT * FROM coder_input WHERE run_id=$1 AND id=$2;
-- name: CoderEntryForTask :one
SELECT e.* FROM coder_entry e JOIN coder_run r ON r.id=e.run_id
WHERE r.task_id=$1 AND e.run_id=$2 AND e.key=$3;
-- name: CoderPendingPrompt :one
SELECT EXISTS(SELECT 1 FROM coder_input WHERE run_id=$1 AND kind='prompt' AND seq>sqlc.arg(last_turn_seq)::bigint);

-- name: CoderEnqueueDM :exec
INSERT INTO coder_dm_outbox(run_id, body) VALUES ($1, $2);

-- name: CoderClaimDM :one
WITH candidate AS (
    SELECT n.id, r.assigned_bot_id AS bot_id, r.task_id, t.public_id,
           ARRAY(SELECT u.id FROM users u
                 WHERE u.id IN (r.created_by, t.created_by) AND u.status = 'active' AND u.role <> 'bot')::uuid[] AS recipient_ids
    FROM coder_dm_outbox n
    JOIN coder_run r ON r.id = n.run_id
    JOIN task t ON t.id = r.task_id
    JOIN users b ON b.id = r.assigned_bot_id AND b.status = 'active' AND b.role = 'bot'
    WHERE r.assigned_bot_id = $1 AND r.phase <> 'resetting' AND n.available_at <= now()
      AND NOT EXISTS (SELECT 1 FROM coder_dm_outbox p WHERE p.run_id = n.run_id AND p.id < n.id)
    ORDER BY n.id LIMIT 1 FOR UPDATE OF n SKIP LOCKED
)
UPDATE coder_dm_outbox n SET available_at = now() + interval '30 seconds'
FROM candidate c WHERE n.id = c.id
RETURNING n.id, n.run_id, n.body, c.recipient_ids, c.bot_id, c.task_id, c.public_id;

-- name: CoderCompleteDM :exec
DELETE FROM coder_dm_outbox WHERE id = $1;
