// Package calendar serves the personal and participant calendars of signed-in users.
package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"go.uber.org/zap"
	"msgnr/internal/auth"
	"msgnr/internal/gen/queries"
	"msgnr/internal/httputil"
)

type verifier interface {
	VerifyAccess(context.Context, string) (auth.Principal, error)
}
type Handler struct {
	db     *sql.DB
	q      *queries.Queries
	auth   verifier
	shared bool
	log    *zap.Logger
}

func NewHandler(pool *pgxpool.Pool, auth verifier, shared bool, log *zap.Logger) *Handler {
	db := stdlib.OpenDBFromPool(pool)
	return &Handler{db: db, q: queries.New(db), auth: auth, shared: shared, log: log}
}

var (
	invalid   = errors.New("invalid calendar request")
	forbidden = errors.New("calendar is read-only")
	changed   = errors.New("calendar participants have changed")
)

type endpoint func(*http.Request, uuid.UUID) (any, error)

func (h *Handler) RegisterRoutes(mux *http.ServeMux) {
	register := func(pattern string, status int, call endpoint) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "private, no-store")
			principal, err := h.auth.VerifyAccess(r.Context(), httputil.BearerToken(r))
			if err != nil {
				httputil.WriteJSON(w, 401, httputil.ErrorBody("authentication required"))
				return
			}
			if principal.Role == "bot" {
				httputil.WriteJSON(w, 403, httputil.ErrorBody("human account required"))
				return
			}
			var result any
			err = h.q.CalendarEnsurePersonal(r.Context(), principal.UserID)
			if err == nil {
				result, err = call(r, principal.UserID)
			}
			if err != nil {
				var conflict *eventConflict
				if errors.As(err, &conflict) {
					httputil.WriteJSON(w, http.StatusConflict, map[string]any{"error": conflict.Error(), "current": conflict.Current})
					return
				}
				code, message := 500, "calendar request failed"
				switch {
				case errors.Is(err, sql.ErrNoRows):
					code, message = 404, "calendar or event not found"
				case errors.Is(err, invalid):
					code, message = 400, err.Error()
				case errors.Is(err, changed):
					code, message = 409, err.Error()
				case errors.Is(err, forbidden):
					code, message = 403, err.Error()
				default:
					h.log.Error("calendar request failed", zap.Error(err))
				}
				httputil.WriteJSON(w, code, httputil.ErrorBody(message))
				return
			}
			if status == 204 {
				w.WriteHeader(status)
				return
			}
			httputil.WriteJSON(w, status, result)
		})
	}
	register("GET /api/calendars", 200, h.list)
	register("POST /api/calendars", 201, h.create)
	register("GET /api/calendars/{id}", 200, h.describe)
	register("GET /api/calendars/{id}/participants", 200, h.participants)
	register("PUT /api/calendars/{id}/participants", 204, h.replaceParticipants)
	register("GET /api/calendar/events", 200, h.rangeEvents)
	register("POST /api/calendar/events", 201, h.writeEvent)
	register("GET /api/calendar/events/{id}", 200, h.getEvent)
	register("PUT /api/calendar/events/{id}", 200, h.writeEvent)
	register("DELETE /api/calendar/events/{id}", 204, h.writeEvent)
}

func decode(r *http.Request, v any) error {
	if r.ContentLength > 1<<20 {
		return invalid
	}
	d := json.NewDecoder(io.LimitReader(r.Body, (1<<20)+1))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return invalid
	}
	if d.Decode(new(any)) != io.EOF {
		return invalid
	}
	return nil
}
func parseID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil || id == uuid.Nil {
		return uuid.Nil, invalid
	}
	return id, nil
}
func validColor(s string) bool { return s == "iris" || s == "fern" || s == "ochre" || s == "rose" }

func (h *Handler) list(r *http.Request, actor uuid.UUID) (any, error) {
	return h.q.CalendarList(r.Context(), queries.CalendarListParams{Viewer: actor, Shared: h.shared && r.URL.Query().Get("personal_only") != "true"})
}
func (h *Handler) calendar(r *http.Request, actor uuid.UUID) (queries.CalendarDescribeRow, error) {
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		return queries.CalendarDescribeRow{}, err
	}
	return h.q.CalendarDescribe(r.Context(), queries.CalendarDescribeParams{ID: id, ViewerID: actor, Shared: h.shared})
}
func (h *Handler) describe(r *http.Request, actor uuid.UUID) (any, error) {
	return h.calendar(r, actor)
}
func (h *Handler) participants(r *http.Request, actor uuid.UUID) (any, error) {
	c, err := h.calendar(r, actor)
	if err != nil {
		return nil, err
	}
	return c.Participants, nil
}

func (h *Handler) transaction(ctx context.Context, work func(*queries.Queries) (any, error)) (any, error) {
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	value, err := work(h.q.WithTx(tx))
	if err != nil {
		return nil, err
	}
	return value, tx.Commit()
}
func (h *Handler) owned(ctx context.Context, q *queries.Queries, id, actor uuid.UUID) (queries.Calendar, error) {
	c, err := q.CalendarLock(ctx, queries.CalendarLockParams{ID: id, ViewerID: actor, Shared: h.shared})
	if err == nil && c.AuthorID != actor {
		err = forbidden
	}
	return c, err
}
func (h *Handler) create(r *http.Request, actor uuid.UUID) (any, error) {
	if !h.shared {
		return nil, sql.ErrNoRows
	}
	var input struct {
		Name         string
		Color        string
		Participants []uuid.UUID
	}
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 60 {
		return nil, invalid
	}
	if input.Color == "" {
		input.Color = "fern"
	}
	if !validColor(input.Color) {
		return nil, invalid
	}
	ctx := r.Context()
	return h.transaction(ctx, func(q *queries.Queries) (any, error) {
		id, err := q.CalendarCreate(ctx, queries.CalendarCreateParams{AuthorID: actor, Name: input.Name, Color: input.Color})
		if err != nil {
			return nil, err
		}
		if err = setParticipants(ctx, q, id, actor, input.Participants, nil); err != nil {
			return nil, err
		}
		return q.CalendarDescribe(ctx, queries.CalendarDescribeParams{ID: id, ViewerID: actor, Shared: true})
	})
}
func setParticipants(ctx context.Context, q *queries.Queries, id, author uuid.UUID, ids, existing []uuid.UUID) error {
	for _, member := range ids {
		if member == author || member == uuid.Nil {
			return invalid
		}
	}
	if err := q.CalendarClearParticipants(ctx, id); err != nil {
		return err
	}
	count, err := q.CalendarAddParticipants(ctx, queries.CalendarAddParticipantsParams{CalendarID: id, MemberIds: ids, ExistingIds: existing})
	if err != nil {
		return err
	}
	if int(count) != len(ids) {
		return invalid
	}
	return nil
}
func (h *Handler) replaceParticipants(r *http.Request, actor uuid.UUID) (any, error) {
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	return h.transaction(r.Context(), func(q *queries.Queries) (any, error) {
		c, err := h.owned(r.Context(), q, id, actor)
		if err != nil {
			return nil, err
		}
		if c.Kind != "user_created" {
			return nil, forbidden
		}
		var input struct {
			Participants *[]uuid.UUID
			Previous     *[]string `json:"previous_participants"`
		}
		if decode(r, &input) != nil || input.Participants == nil {
			return nil, invalid
		}
		current, err := q.CalendarDescribe(r.Context(), queries.CalendarDescribeParams{ID: id, ViewerID: actor, Shared: h.shared})
		if err != nil {
			return nil, err
		}
		if input.Previous != nil {
			slices.Sort(*input.Previous)
			if !slices.Equal(current.Participants, *input.Previous) {
				return nil, changed
			}
		}
		existing := make([]uuid.UUID, len(current.Participants))
		for i, member := range current.Participants {
			existing[i], err = uuid.Parse(member)
			if err != nil {
				return nil, err
			}
		}
		return nil, setParticipants(r.Context(), q, id, actor, *input.Participants, existing)
	})
}
