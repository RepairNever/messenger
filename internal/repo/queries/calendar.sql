-- name: CalendarEnsurePersonal :exec
INSERT INTO calendars(author_id,kind,name,color)
SELECT sqlc.arg(author_id)::uuid, 'personal', 'Personal', 'iris'
WHERE NOT EXISTS (SELECT 1 FROM calendars WHERE author_id=sqlc.arg(author_id) AND kind='personal')
ON CONFLICT (author_id) WHERE kind='personal' DO NOTHING;

-- name: CalendarList :many
SELECT c.*, ARRAY(SELECT p.user_id::text FROM calendar_participants p WHERE p.calendar_id=c.id ORDER BY p.user_id)::text[] AS participants
FROM calendar_access a JOIN calendars c ON c.id=a.calendar_id
WHERE a.viewer_id=sqlc.arg(viewer) AND (a.kind='personal' OR sqlc.arg(shared)::boolean)
ORDER BY c.kind,c.name,c.id;

-- name: CalendarCreate :one
INSERT INTO calendars(author_id,kind,name,color) VALUES ($1,'user_created',$2,$3) RETURNING id;

-- name: CalendarLock :one
SELECT c.* FROM calendars c JOIN calendar_access a ON c.id=a.calendar_id
WHERE c.id=$1 AND a.viewer_id=$2 AND (a.kind='personal' OR sqlc.arg(shared)::boolean)
FOR UPDATE OF c;

-- name: CalendarClearParticipants :exec
DELETE FROM calendar_participants WHERE calendar_id=$1;

-- name: CalendarAddParticipants :execrows
INSERT INTO calendar_participants(calendar_id,user_id)
SELECT sqlc.arg(calendar_id), u.id FROM users u WHERE u.id=ANY(sqlc.arg(member_ids)::uuid[])
AND ((u.status='active' AND u.role<>'bot') OR u.id=ANY(sqlc.arg(existing_ids)::uuid[]));

-- name: CalendarRange :many
SELECT e.* FROM calendar_events e JOIN calendar_access a ON a.calendar_id=e.calendar_id
WHERE a.viewer_id=sqlc.arg(viewer) AND (a.kind='personal' OR sqlc.arg(shared)::boolean)
AND (sqlc.narg(scope)::uuid IS NULL OR e.calendar_id=sqlc.narg(scope))
AND ((sqlc.arg(since)::timestamptz < sqlc.arg(until)::timestamptz
      AND e.starts_at < sqlc.arg(until)::timestamptz AND e.ends_at > sqlc.arg(since)::timestamptz)
 OR (e.start_date < sqlc.arg(until_day)::date AND e.end_date >= sqlc.arg(since_day)::date))
ORDER BY e.start_date,e.starts_at,e.title,e.id;

-- name: CalendarGetEvent :one
SELECT e.* FROM calendar_events e JOIN calendar_access a ON a.calendar_id=e.calendar_id
WHERE e.id=$1 AND a.viewer_id=$2 AND (a.kind='personal' OR sqlc.arg(shared)::boolean);

-- name: CalendarInsertEvent :one
INSERT INTO calendar_events(calendar_id,title,notes,color,starts_at,ends_at,start_date,end_date)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *;

-- name: CalendarUpdateEvent :one
UPDATE calendar_events
SET title=$2, notes=$3, color=$4, starts_at=$5, ends_at=$6, start_date=$7, end_date=$8,
    revision=revision+1
WHERE id=$1 AND revision=sqlc.arg(expected_revision)
RETURNING *;

-- name: CalendarDeleteEvent :execrows
DELETE FROM calendar_events WHERE id=$1 AND revision=sqlc.arg(expected_revision);

-- name: CalendarDescribe :one
SELECT c.*, ARRAY(SELECT p.user_id::text FROM calendar_participants p WHERE p.calendar_id=c.id ORDER BY p.user_id)::text[] AS participants
FROM calendar_access a JOIN calendars c ON c.id=a.calendar_id
WHERE c.id=$1 AND a.viewer_id=$2 AND (a.kind='personal' OR sqlc.arg(shared)::boolean);
