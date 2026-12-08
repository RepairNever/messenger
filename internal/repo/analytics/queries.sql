-- name: AnalyticsActiveUser :one
SELECT EXISTS(SELECT 1 FROM users WHERE id=$1 AND status='active');
-- name: AnalyticsActiveBot :one
SELECT EXISTS(SELECT 1 FROM users WHERE id=$1 AND status='active' AND role='bot');
-- name: AnalyticsTask :one
SELECT id,public_id,title,description,updated_at FROM task WHERE id=$1;
-- name: AnalyticsTaskForStart :one
SELECT id,public_id,title,description,updated_at FROM task WHERE id=$1 FOR UPDATE;
-- name: AnalyticsSession :one
SELECT * FROM analytics_session WHERE id=$1;
-- name: AnalyticsSessionSnapshot :one
SELECT sqlc.embed(analytics_session),
       GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (lease_expires_at - clock_timestamp())) * 1000))::bigint AS worker_lease_remaining_ms
FROM analytics_session WHERE id=$1;
-- name: AnalyticsSessionForUpdate :one
SELECT * FROM analytics_session WHERE id=$1 FOR UPDATE;
-- name: AnalyticsSessionByTask :one
SELECT * FROM analytics_session WHERE task_id=$1;
-- name: AnalyticsSessionCreate :one
INSERT INTO analytics_session(id,task_id,task_public_id,assigned_bot_id,created_by,source) VALUES($1,$2,$3,$4,$5,$6) RETURNING *;
-- name: AnalyticsNextInput :one
UPDATE analytics_session SET last_input_seq=last_input_seq+1,updated_at=now() WHERE id=$1 RETURNING last_input_seq;
-- name: AnalyticsNextEntry :one
UPDATE analytics_session SET last_entry_seq=last_entry_seq+1,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *;
-- name: AnalyticsInputInsert :one
INSERT INTO analytics_input(id,session_id,input_seq,client_operation_id,kind,body,question_id,question_revision,answers,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *;
-- name: AnalyticsInput :one
SELECT * FROM analytics_input WHERE session_id=$1 AND id=$2;
-- name: AnalyticsEntryInsert :one
INSERT INTO analytics_entry(id,session_id,entry_seq,kind,input_id,body,data) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *;
-- name: AnalyticsInputEntry :one
SELECT * FROM analytics_entry WHERE session_id=$1 AND input_id=$2 AND kind='input';
-- name: AnalyticsEntries :many
SELECT * FROM analytics_entry WHERE session_id=$1 AND entry_seq>$2 ORDER BY entry_seq LIMIT $3;
-- name: AnalyticsQuestion :one
SELECT * FROM analytics_question WHERE session_id=$1 AND id=$2 FOR UPDATE;
-- name: AnalyticsPendingQuestions :many
SELECT * FROM analytics_question WHERE session_id=$1 AND status IN ('pending','submitted') ORDER BY id;
-- name: AnalyticsSubmitQuestion :exec
UPDATE analytics_question SET status='submitted',answer_input_id=$3,revision=revision+1 WHERE session_id=$1 AND id=$2;
-- name: AnalyticsGetReceipt :one
SELECT * FROM analytics_receipt WHERE kind=$1 AND scope_id=$2 AND operation_id=$3;

-- name: AnalyticsInsertReceipt :exec
INSERT INTO analytics_receipt(kind, scope_id, operation_id, session_id, payload_hash, entry_seq, snapshot)
VALUES (sqlc.arg(kind), sqlc.arg(scope_id), sqlc.arg(operation_id), sqlc.arg(session_id)::uuid,
        sqlc.arg(payload_hash)::text, sqlc.narg(entry_seq)::bigint, sqlc.narg(snapshot)::jsonb);

-- name: AnalyticsReceiptEntry :one
SELECT * FROM analytics_entry WHERE session_id=$1 AND entry_seq=$2;

-- name: AnalyticsPending :many
SELECT s.* FROM analytics_session s
WHERE s.assigned_bot_id=$1 AND s.id>$2 AND (
  s.reset_requested_at IS NOT NULL OR s.phase NOT IN ('completed','cancelled') OR
  EXISTS (SELECT 1 FROM analytics_admin_action a WHERE a.analysis_id=s.id AND a.kind='stop' AND a.completed_at IS NULL) OR EXISTS (
    SELECT 1 FROM analytics_input i WHERE i.session_id=s.id
    AND (i.delivery_outcome IS NULL OR i.execution_outcome IS NULL)
  )
) ORDER BY s.id LIMIT $3;
-- name: AnalyticsRecoveryAllowed :one
SELECT EXISTS (
  SELECT 1 FROM analytics_session s
  WHERE s.id=$1 AND (
    s.reset_requested_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM analytics_admin_action a WHERE a.analysis_id=s.id AND a.kind='stop' AND a.completed_at IS NULL)
    OR EXISTS (SELECT 1 FROM analytics_input i WHERE i.session_id=s.id AND i.kind='cancel' AND i.execution_outcome IS NULL)
    OR (s.lease_epoch>0 AND (s.phase NOT IN ('completed','cancelled')
        OR EXISTS (SELECT 1 FROM analytics_input i WHERE i.session_id=s.id AND i.execution_outcome IS NULL)))
  )
) AS allowed;
-- name: AnalyticsSetLease :one
UPDATE analytics_session SET lease_token=$2,lease_worker_id=$3,lease_epoch=lease_epoch+1,lease_expires_at=now()+interval '60 seconds' WHERE id=$1 RETURNING *;
-- name: AnalyticsRenewLease :one
UPDATE analytics_session SET lease_expires_at=now()+interval '60 seconds' WHERE id=$1 RETURNING *;
-- name: AnalyticsClearLease :exec
UPDATE analytics_session SET lease_token=NULL,lease_worker_id=NULL,lease_expires_at=NULL WHERE id=$1;
-- name: AnalyticsHasUnresolved :one
SELECT EXISTS(SELECT 1 FROM analytics_input i WHERE i.session_id=$1 AND i.execution_outcome IS NULL UNION ALL SELECT 1 FROM analytics_question q WHERE q.session_id=$1 AND q.status IN ('pending','submitted')) AS unresolved;
-- name: AnalyticsInputs :many
SELECT * FROM analytics_input WHERE session_id=$1 AND input_seq>$2 ORDER BY input_seq LIMIT $3;
-- name: AnalyticsSetServiceSequence :exec
UPDATE analytics_session SET last_service_seq=$2 WHERE id=$1;
-- name: AnalyticsSetDelivery :exec
UPDATE analytics_input SET delivery_outcome=$3 WHERE session_id=$1 AND id=$2;
-- name: AnalyticsSetExecution :exec
WITH resolved AS (
  UPDATE analytics_input SET execution_outcome=sqlc.arg(execution_outcome)
  WHERE session_id=sqlc.arg(session_id) AND id=sqlc.arg(id)
  RETURNING session_id,id,kind,execution_outcome
)
UPDATE analytics_admin_action a
SET acknowledged_at=coalesce(a.acknowledged_at,clock_timestamp()),completed_at=clock_timestamp(),outcome=i.execution_outcome
FROM resolved i
WHERE a.analysis_id=i.session_id AND a.input_id=i.id AND a.completed_at IS NULL
  AND i.kind='cancel' AND i.execution_outcome IN ('rejected','superseded','cancelled');
-- name: AnalyticsControlEntry :one
SELECT * FROM analytics_entry WHERE session_id=$1 AND input_id=$2 AND kind=$3 ORDER BY entry_seq LIMIT 1;
-- name: AnalyticsWorkspaceResetEntry :one
SELECT * FROM analytics_entry
WHERE session_id = $1 AND kind = 'error' AND data->>'code' = 'workspace_reset_required'
ORDER BY entry_seq LIMIT 1;
-- name: AnalyticsReportEntries :many
SELECT id FROM analytics_entry WHERE session_id=$1 AND kind='error' AND data->'diagnostic'->>'sha256' <> '' ORDER BY entry_seq;
-- name: AnalyticsForgetPurgedReport :exec
UPDATE analytics_entry AS e SET data = e.data #- '{diagnostic,sha256}' #- '{diagnostic,size}'
WHERE e.session_id=sqlc.arg(session_id) AND e.id=sqlc.arg(id) AND e.kind='error'
  AND EXISTS (SELECT 1 FROM analytics_session AS s WHERE s.id=e.session_id AND s.reset_requested_at IS NOT NULL);
-- name: AnalyticsEntry :one
SELECT * FROM analytics_entry WHERE session_id=$1 AND id=$2;
-- name: AnalyticsSetPhase :exec
UPDATE analytics_session SET phase=$2,busy=$3,resume_phase=$4 WHERE id=$1;
-- name: AnalyticsSetReadiness :exec
UPDATE analytics_session SET readiness=$2 WHERE id=$1;
-- name: AnalyticsSetResult :exec
UPDATE analytics_session SET result=$2 WHERE id=$1;
-- name: AnalyticsQuestionInsert :one
INSERT INTO analytics_question(id,session_id,input_id,runtime_question_id,runtime_session_id,phase,items,status,revision) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',1) RETURNING *;
-- name: AnalyticsQuestionRebind :one
UPDATE analytics_question SET runtime_question_id=$3,runtime_session_id=$4,revision=revision+1 WHERE session_id=$1 AND id=$2 RETURNING *;
-- name: AnalyticsQuestionResolve :one
UPDATE analytics_question SET status=$3,answer_input_id=$4,revision=revision+1 WHERE session_id=$1 AND id=$2 RETURNING *;
-- name: AnalyticsLeaseActive :one
SELECT EXISTS(SELECT 1 FROM analytics_session s WHERE s.id=$1 AND s.lease_token=$2 AND s.lease_expires_at>clock_timestamp()) AS active;

-- name: AnalyticsMarkReset :one
UPDATE analytics_session SET reset_requested_at=clock_timestamp(), updated_at=clock_timestamp(), revision=revision+1 WHERE id=$1 RETURNING *;

-- name: AnalyticsLockResetTask :one
SELECT t.id FROM task t WHERE t.id IN (
 SELECT s.task_id FROM analytics_session s WHERE s.id=$1
 UNION ALL SELECT r.task_id FROM analytics_receipt r WHERE r.kind='reset' AND r.operation_id=$1
) FOR UPDATE OF t;

-- name: AnalyticsCompletedReset :one
SELECT task_id::uuid AS task_id, scope_id AS assigned_bot_id FROM analytics_receipt
WHERE kind='reset' AND operation_id=$1;

-- name: AnalyticsCompleteReset :exec
INSERT INTO analytics_receipt(kind, scope_id, operation_id, task_id)
VALUES ('reset', sqlc.arg(assigned_bot_id), sqlc.arg(session_id), sqlc.arg(task_id)::uuid);

-- name: AnalyticsRetireRequests :exec
UPDATE analytics_receipt SET session_id=NULL, payload_hash=NULL, entry_seq=NULL, snapshot=NULL
WHERE session_id=sqlc.arg(session_id)::uuid AND kind='user';

-- name: AnalyticsDeleteSession :exec
DELETE FROM analytics_session WHERE id=$1;

-- name: AnalyticsEnqueueDM :exec
INSERT INTO analytics_dm_outbox (session_id, entry_id, kind)
SELECT sqlc.arg(session_id)::uuid, sqlc.arg(entry_id)::uuid, sqlc.arg(kind)::text
WHERE NOT sqlc.arg(prompt_completed)::boolean OR NOT EXISTS (
    SELECT 1 FROM analytics_entry
    WHERE session_id = sqlc.arg(session_id) AND input_id = sqlc.narg(input_id)::uuid AND kind = 'result'
);

-- name: AnalyticsClaimDM :one
WITH candidate AS (
    SELECT n.id, s.assigned_bot_id AS bot_id, s.task_id, t.public_id,
           ARRAY(SELECT u.id FROM users u
                 WHERE u.id IN (s.created_by, t.created_by) AND u.status = 'active' AND u.role <> 'bot')::uuid[] AS recipient_ids,
           CASE WHEN e.kind = 'error' THEN e.data->>'code' ELSE n.kind END::text AS notification
    FROM analytics_dm_outbox n
    JOIN analytics_entry e ON e.id = n.entry_id
    JOIN analytics_session s ON s.id = n.session_id
    JOIN task t ON t.id = s.task_id
    JOIN users b ON b.id = s.assigned_bot_id AND b.status = 'active' AND b.role = 'bot'
    WHERE s.assigned_bot_id = $1 AND s.reset_requested_at IS NULL AND n.available_at <= now()
      AND NOT EXISTS (SELECT 1 FROM analytics_dm_outbox p WHERE p.session_id = n.session_id AND p.id < n.id)
    ORDER BY n.id LIMIT 1 FOR UPDATE OF n SKIP LOCKED
)
UPDATE analytics_dm_outbox n SET available_at = now() + interval '30 seconds'
FROM candidate c WHERE n.id = c.id
RETURNING n.entry_id, c.notification AS kind, c.recipient_ids, c.bot_id, c.task_id, c.public_id;

-- name: AnalyticsCompleteDM :exec
DELETE FROM analytics_dm_outbox WHERE entry_id = $1;

-- name: AnalyticsAdminAllowed :one
SELECT EXISTS (SELECT 1 FROM users WHERE id=$1 AND status='active' AND role IN ('admin','owner'));

-- Serialize register/exchange/receipts and a slot confirmation for this bot, even before first registration.
-- name: AnalyticsPoolLock :exec
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(bot_id)::uuid::text, 1095782476));

-- name: AnalyticsActivePool :one
SELECT * FROM analytics_pool WHERE bot_id=$1 AND active;

-- A null owner requests the active pool. An assigned run must only consult its own pool.
-- name: AnalyticsPoolHeartbeat :one
SELECT pool_id, active, report_sequence,
    (CASE WHEN active AND report_sequence > 0 AND received_at IS NOT NULL THEN
    greatest(0, least(15000, floor(extract(epoch FROM (received_at + interval '15 seconds' - clock_timestamp())) * 1000)))
    ELSE 0 END)::bigint AS fresh_for_ms
FROM analytics_pool WHERE bot_id=sqlc.arg(bot_id)::uuid AND
    CASE WHEN sqlc.narg(owner_pool)::uuid IS NULL THEN active ELSE pool_id=sqlc.narg(owner_pool)::uuid END;

-- name: AnalyticsPoolSeen :one
SELECT EXISTS (SELECT 1 FROM analytics_pool WHERE pool_id=$1);

-- name: AnalyticsPoolCreate :exec
INSERT INTO analytics_pool(bot_id,pool_id,incarnation,epoch) VALUES($1,$2,$3,$4);

-- name: AnalyticsPoolRestart :exec
UPDATE analytics_pool SET incarnation=$3,epoch=$4,report_sequence=0,report_hash=NULL WHERE bot_id=$1 AND pool_id=$2;

-- name: AnalyticsPoolRetire :exec
UPDATE analytics_pool SET active=false WHERE bot_id=$1 AND pool_id=$2;

-- name: AnalyticsPoolCancelCommands :exec
UPDATE analytics_admin_action SET completed_at=clock_timestamp(),outcome='pool_replaced'
WHERE pool_id=$1 AND completed_at IS NULL;

-- name: AnalyticsPoolStoreReport :exec
UPDATE analytics_pool SET report_sequence=$3, snapshot=$4, report_hash=$5, received_at=clock_timestamp()
WHERE bot_id=$1 AND pool_id=$2;

-- name: AnalyticsPoolCommands :many
SELECT * FROM analytics_admin_action WHERE pool_id=$1 AND completed_at IS NULL ORDER BY seq LIMIT 100;

-- name: AnalyticsPoolSlotChanged :one
SELECT EXISTS(SELECT 1 FROM analytics_admin_action
 WHERE pool_id=$1 AND slot=$2 AND generation=$3 AND
 ((completed_at IS NULL AND control_revision=$4) OR applied_revision>$4 OR outcome='stale_generation'));

-- name: AnalyticsAdminActionAdd :exec
INSERT INTO analytics_admin_action(operation_id,requested_by,kind,task_id,analysis_id,input_id,pool_id,slot,generation,control_revision)
VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);

-- name: AnalyticsAdminActions :many
SELECT sqlc.embed(analytics_admin_action), coalesce(nullif(u.display_name,''),u.email,'')::text AS requester_name,
       coalesce(t.public_id,'')::text AS task_key, coalesce(t.title,'')::text AS caption
FROM analytics_admin_action LEFT JOIN users u ON u.id=analytics_admin_action.requested_by
LEFT JOIN task t ON t.id=analytics_admin_action.task_id
WHERE analytics_admin_action.operation_id=sqlc.narg(operation_id)::uuid OR
      (sqlc.narg(operation_id)::uuid IS NULL AND
       (analytics_admin_action.completed_at IS NULL OR analytics_admin_action.seq IN
        (SELECT recent.seq FROM analytics_admin_action recent ORDER BY recent.seq DESC LIMIT 100)))
ORDER BY analytics_admin_action.seq DESC;

-- name: AnalyticsAdminAnalyses :many
SELECT s.id AS analysis_id,s.task_id,t.public_id AS task_key,t.title AS caption,s.created_by AS initiator_id,
       coalesce(nullif(u.display_name,''),u.email)::text AS initiator_name,s.phase,s.reset_requested_at
FROM analytics_session s JOIN task t ON t.id=s.task_id JOIN users u ON u.id=s.created_by
ORDER BY s.updated_at DESC,s.id;

-- name: AnalyticsPoolReceipt :exec
UPDATE analytics_admin_action SET acknowledged_at=clock_timestamp(),completed_at=clock_timestamp(),outcome=$2,applied_revision=$3
WHERE operation_id=$1;

-- name: AnalyticsAdminStopAck :exec
UPDATE analytics_admin_action SET acknowledged_at=coalesce(acknowledged_at,clock_timestamp())
WHERE analysis_id=$1 AND input_id=$2 AND completed_at IS NULL;

-- name: AnalyticsAdminStopConfirmed :exec
UPDATE analytics_admin_action SET acknowledged_at=coalesce(acknowledged_at,clock_timestamp()),completed_at=clock_timestamp(),outcome='released'
WHERE analysis_id=$1 AND input_id=$2 AND kind='stop' AND completed_at IS NULL;

-- name: AnalyticsAdminStopReleased :exec
UPDATE analytics_admin_action a SET acknowledged_at=coalesce(a.acknowledged_at,clock_timestamp()),completed_at=clock_timestamp(),
 outcome=CASE WHEN i.execution_outcome='completed' THEN 'released' ELSE i.execution_outcome END
FROM analytics_input i WHERE a.analysis_id=$1 AND a.input_id=i.id AND i.execution_outcome IS NOT NULL AND a.completed_at IS NULL;

-- name: AnalyticsAdminResetAck :exec
UPDATE analytics_admin_action SET acknowledged_at=clock_timestamp()
WHERE analysis_id=ANY(sqlc.arg(analysis_ids)::uuid[]) AND kind='reset' AND acknowledged_at IS NULL;

-- name: AnalyticsAdminResetCompleted :exec
UPDATE analytics_admin_action SET acknowledged_at=CASE WHEN kind='reset' THEN coalesce(acknowledged_at,clock_timestamp()) ELSE acknowledged_at END,
 completed_at=clock_timestamp(), outcome=CASE WHEN kind='reset' THEN 'reset_completed' ELSE 'superseded' END
WHERE analysis_id=$1 AND completed_at IS NULL;
