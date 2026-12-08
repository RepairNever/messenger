BEGIN;

-- Older multi-user fields can contain a mixture of UUID spellings and
-- unresolved values. Keep each unresolved value exactly as it was stored.
CREATE OR REPLACE FUNCTION pg_temp.canonical_task_user_id(entry jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
    raw text;
BEGIN
    IF jsonb_typeof(entry) <> 'string' THEN
        RETURN entry;
    END IF;
    raw := entry #>> '{}';
    IF raw COLLATE "C" ~* '^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        raw := substr(raw, 10);
    END IF;
    RETURN to_jsonb(raw::uuid::text);
EXCEPTION WHEN invalid_text_representation THEN
    RETURN entry;
END;
$$;

WITH normalized AS (
    SELECT v.id, v.value_json AS original,
           jsonb_agg(pg_temp.canonical_task_user_id(e.entry) ORDER BY e.ordinality) AS ids
    FROM task_field_value v
    JOIN task_field_definition f ON f.id = v.field_definition_id AND f.type = 'users'
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(v.value_json) = 'array' THEN v.value_json ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS e(entry, ordinality)
    GROUP BY v.id
)
UPDATE task_field_value v
SET value_json = n.ids
FROM normalized n
WHERE v.id = n.id AND v.value_json = n.original AND n.ids <> n.original;

DROP FUNCTION pg_temp.canonical_task_user_id(jsonb);

COMMIT;
