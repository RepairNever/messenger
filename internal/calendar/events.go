package calendar

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"msgnr/internal/gen/queries"
)

type eventFields struct {
	Title     string `json:"title"`
	Notes     string `json:"notes"`
	Color     string `json:"color"`
	StartsAt  string `json:"starts_at,omitempty"`
	EndsAt    string `json:"ends_at,omitempty"`
	StartDate string `json:"start_date,omitempty"`
	EndDate   string `json:"end_date,omitempty"`
}
type event struct {
	Revision   int       `json:"revision"`
	ID         uuid.UUID `json:"id"`
	CalendarID uuid.UUID `json:"calendar_id"`
	eventFields
}

type eventConflict struct{ Current event }

func (e *eventConflict) Error() string { return "event has changed" }

func eventDTO(e queries.CalendarEvent) event {
	out := event{Revision: e.Revision, ID: e.ID, CalendarID: e.CalendarID, eventFields: eventFields{Title: e.Title, Notes: e.Notes, Color: e.Color}}
	if e.StartsAt.Valid {
		out.StartsAt = e.StartsAt.Time.UTC().Format(time.RFC3339Nano)
		out.EndsAt = e.EndsAt.Time.UTC().Format(time.RFC3339Nano)
	} else {
		out.StartDate = e.StartDate.Time.Format(time.DateOnly)
		out.EndDate = e.EndDate.Time.Format(time.DateOnly)
	}
	return out
}
func (f eventFields) params(calendar uuid.UUID) (queries.CalendarInsertEventParams, error) {
	p := queries.CalendarInsertEventParams{CalendarID: calendar, Title: strings.TrimSpace(f.Title), Notes: strings.TrimSpace(f.Notes), Color: f.Color}
	if p.Title == "" || utf8.RuneCountInString(p.Title) > 120 || utf8.RuneCountInString(p.Notes) > 1500 || !validColor(p.Color) {
		return p, invalid
	}
	if f.StartDate != "" || f.EndDate != "" {
		start, e1 := time.Parse(time.DateOnly, f.StartDate)
		end, e2 := time.Parse(time.DateOnly, f.EndDate)
		if f.StartsAt != "" || f.EndsAt != "" || e1 != nil || e2 != nil || end.Before(start) {
			return p, invalid
		}
		p.StartDate = sql.NullTime{Time: start, Valid: true}
		p.EndDate = sql.NullTime{Time: end, Valid: true}
	} else {
		start, e1 := time.Parse(time.RFC3339Nano, f.StartsAt)
		end, e2 := time.Parse(time.RFC3339Nano, f.EndsAt)
		if e1 != nil || e2 != nil || !end.After(start) {
			return p, invalid
		}
		p.StartsAt = sql.NullTime{Time: start, Valid: true}
		p.EndsAt = sql.NullTime{Time: end, Valid: true}
	}
	return p, nil
}

// localDayStart takes a civil date encoded at midnight UTC. Using the offset
// from before the date selects the first occurrence of a repeated midnight.
func localDayStart(day time.Time, zone *time.Location) time.Time {
	_, before := day.Add(-24 * time.Hour).In(zone).Zone()
	start := day.Add(-time.Duration(before) * time.Second).In(zone)
	_, actual := start.Zone()
	if actual == before {
		return start
	}
	transition, _ := start.ZoneBounds()
	start = day.Add(-time.Duration(actual) * time.Second).In(zone)
	// When midnight was skipped, the day starts at the clock transition.
	if start.Before(transition) {
		return transition
	}
	return start
}

func (h *Handler) rangeEvents(r *http.Request, actor uuid.UUID) (any, error) {
	values := r.URL.Query()
	zone, err := time.LoadLocation(values.Get("timezone"))
	if err != nil {
		return nil, invalid
	}
	dayStart, e1 := time.Parse(time.DateOnly, values.Get("from"))
	dayEnd, e2 := time.Parse(time.DateOnly, values.Get("until"))
	if e1 != nil || e2 != nil || !dayEnd.After(dayStart) || dayEnd.After(dayStart.AddDate(0, 0, 62)) {
		return nil, invalid
	}
	p := queries.CalendarRangeParams{
		Viewer: actor, Shared: h.shared && values.Get("personal_only") != "true",
		Since: localDayStart(dayStart, zone), Until: localDayStart(dayEnd, zone),
		SinceDay: dayStart, UntilDay: dayEnd,
	}
	if s := values.Get("calendar_id"); s != "" {
		id, err := parseID(s)
		if err != nil {
			return nil, err
		}
		if _, err = h.q.CalendarDescribe(r.Context(), queries.CalendarDescribeParams{ID: id, ViewerID: actor, Shared: p.Shared}); err != nil {
			return nil, err
		}
		p.Scope = uuid.NullUUID{UUID: id, Valid: true}
	}
	rows, err := h.q.CalendarRange(r.Context(), p)
	if err != nil {
		return nil, err
	}
	out := make([]event, 0, len(rows))
	for _, row := range rows {
		out = append(out, eventDTO(row))
	}
	return out, nil
}
func (h *Handler) readEvent(ctx context.Context, q *queries.Queries, raw string, actor uuid.UUID) (queries.CalendarEvent, error) {
	id, err := parseID(raw)
	if err != nil {
		return queries.CalendarEvent{}, err
	}
	return q.CalendarGetEvent(ctx, queries.CalendarGetEventParams{ID: id, ViewerID: actor, Shared: h.shared})
}
func (h *Handler) getEvent(r *http.Request, actor uuid.UUID) (any, error) {
	row, err := h.readEvent(r.Context(), h.q, r.PathValue("id"), actor)
	if err != nil {
		return nil, err
	}
	return eventDTO(row), nil
}

func (h *Handler) eventConflict(ctx context.Context, q *queries.Queries, id, actor uuid.UUID) error {
	current, err := q.CalendarGetEvent(ctx, queries.CalendarGetEventParams{ID: id, ViewerID: actor, Shared: h.shared})
	if err != nil {
		return err
	}
	return &eventConflict{Current: eventDTO(current)}
}

func (h *Handler) writeEvent(r *http.Request, actor uuid.UUID) (any, error) {
	ctx := r.Context()
	return h.transaction(ctx, func(q *queries.Queries) (any, error) {
		var input struct {
			Revision   int       `json:"revision"`
			CalendarID uuid.UUID `json:"calendar_id"`
			eventFields
		}
		var row queries.CalendarEvent
		var err error
		if r.Method == http.MethodPost {
			if decode(r, &input) != nil || input.CalendarID == uuid.Nil {
				return nil, invalid
			}
			row.CalendarID = input.CalendarID
		} else {
			row, err = h.readEvent(ctx, q, r.PathValue("id"), actor)
			if err != nil {
				return nil, err
			}
		}
		if _, err = h.owned(ctx, q, row.CalendarID, actor); err != nil {
			return nil, err
		}
		if r.Method == http.MethodDelete {
			revision, err := strconv.ParseInt(r.URL.Query().Get("revision"), 10, 32)
			if err != nil || revision < 1 {
				return nil, invalid
			}
			count, err := q.CalendarDeleteEvent(ctx, queries.CalendarDeleteEventParams{ID: row.ID, ExpectedRevision: int(revision)})
			if err == nil && count == 0 {
				return nil, h.eventConflict(ctx, q, row.ID, actor)
			}
			return nil, err
		}
		if r.Method == http.MethodPut {
			if decode(r, &input) != nil || input.Revision < 1 || (input.CalendarID != uuid.Nil && input.CalendarID != row.CalendarID) {
				return nil, invalid
			}
		}
		p, err := input.params(row.CalendarID)
		if err != nil {
			return nil, err
		}
		if r.Method == http.MethodPost {
			row, err = q.CalendarInsertEvent(ctx, p)
		} else {
			id := row.ID
			row, err = q.CalendarUpdateEvent(ctx, queries.CalendarUpdateEventParams{
				ID: id, ExpectedRevision: input.Revision, Title: p.Title, Color: p.Color, Notes: p.Notes,
				StartsAt: p.StartsAt, EndsAt: p.EndsAt, StartDate: p.StartDate, EndDate: p.EndDate,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return nil, h.eventConflict(ctx, q, id, actor)
			}
		}
		if err != nil {
			return nil, err
		}
		return eventDTO(row), nil
	})
}
