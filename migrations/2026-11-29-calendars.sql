BEGIN;

CREATE TABLE IF NOT EXISTS calendars (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    author_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('personal','user_created')),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
    color text NOT NULL CHECK (color IN ('iris','fern','ochre','rose'))
);
CREATE UNIQUE INDEX IF NOT EXISTS calendars_one_personal ON calendars(author_id) WHERE kind = 'personal';

CREATE TABLE IF NOT EXISTS calendar_participants (
    calendar_id uuid NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (calendar_id,user_id)
);
CREATE INDEX IF NOT EXISTS calendar_participants_user ON calendar_participants(user_id,calendar_id);

CREATE TABLE IF NOT EXISTS calendar_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_id uuid NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 1500),
    color text NOT NULL CHECK (color IN ('iris','fern','ochre','rose')),
    starts_at timestamptz, ends_at timestamptz,
    start_date date, end_date date,
    CHECK ((starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at AND start_date IS NULL AND end_date IS NULL)
        OR (start_date IS NOT NULL AND end_date IS NOT NULL AND end_date >= start_date AND starts_at IS NULL AND ends_at IS NULL))
);
CREATE INDEX IF NOT EXISTS calendar_events_timed ON calendar_events(calendar_id,starts_at,ends_at) WHERE starts_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS calendar_events_dates ON calendar_events(calendar_id,start_date,end_date) WHERE start_date IS NOT NULL;

CREATE OR REPLACE VIEW calendar_access AS
    SELECT c.id AS calendar_id, c.author_id AS viewer_id, c.kind FROM calendars c
    UNION ALL
    SELECT c.id, p.user_id, c.kind FROM calendars c JOIN calendar_participants p ON p.calendar_id=c.id
    WHERE c.kind='user_created' AND p.user_id<>c.author_id;

COMMIT;
