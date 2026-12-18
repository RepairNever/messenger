package botapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"go.uber.org/zap"
	"msgnr/internal/analytics"
	"msgnr/internal/auth"
	"msgnr/internal/httputil"
)

func (h *Handler) analyticsError(w http.ResponseWriter, err error) {
	status, code, message := 500, "internal_error", "Analytics request failed"
	switch {
	case errors.Is(err, analytics.ErrCoderState):
		status, code, message = 409, "coder_state_changed", err.Error()
	case errors.Is(err, analytics.ErrStaleTarget):
		status, code, message = 409, "stale_target", err.Error()
	case errors.Is(err, analytics.ErrBadRequest):
		status, code, message = 400, "bad_request", err.Error()
	case errors.Is(err, analytics.ErrForbidden):
		status, code, message = 403, "forbidden", err.Error()
	case errors.Is(err, analytics.ErrFeatureDisabled):
		status, code, message = 403, "feature_disabled", err.Error()
	case errors.Is(err, analytics.ErrNotFound):
		status, code, message = 404, "not_found", err.Error()
	case errors.Is(err, analytics.ErrResetPending):
		status, code, message = 409, "reset_pending", err.Error()
	case errors.Is(err, analytics.ErrResetNotRequested):
		status, code, message = 409, "reset_not_requested", err.Error()
	case errors.Is(err, analytics.ErrIdempotencyConflict):
		status, code, message = 409, "idempotency_conflict", err.Error()
	case errors.Is(err, analytics.ErrLeaseConflict):
		status, code, message = 409, "lease_conflict", err.Error()
	case errors.Is(err, analytics.ErrSequenceConflict):
		status, code, message = 409, "sequence_conflict", err.Error()
	case errors.Is(err, analytics.ErrQuestionConflict):
		status, code, message = 409, "question_conflict", err.Error()
	case errors.Is(err, analytics.ErrOutcomeConflict):
		status, code, message = 409, "outcome_conflict", err.Error()
	default:
		h.log.Error("botapi: analytics", zap.Error(err))
	}
	body := map[string]any{"error": message, "code": code}
	var conflict *analytics.QuestionConflict
	if errors.As(err, &conflict) {
		body["question"] = conflict.Question
	}
	httputil.WriteJSON(w, status, body)
}
func analyticsDecode(w http.ResponseWriter, r *http.Request, out any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 32<<20)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return analytics.ErrBadRequest
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return analytics.ErrBadRequest
	}
	return nil
}
func analyticsPage(r *http.Request) (int64, int, error) {
	var after int64
	limit := 100
	var err error
	if raw := r.URL.Query().Get("after_seq"); raw != "" {
		after, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || after < 0 {
			return 0, 0, analytics.ErrBadRequest
		}
	}
	if raw := r.URL.Query().Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > 200 {
			return 0, 0, analytics.ErrBadRequest
		}
	}
	return after, limit, nil
}
func (h *Handler) analyticsRouter(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	svc := h.svc.analytics
	if svc == nil {
		h.analyticsError(w, analytics.ErrNotFound)
		return
	}
	const base = "/api/bot/v1/analytics/sessions"
	path := r.URL.Path
	var result any
	var err error
	if path == "/api/bot/v1/features" || path == base {
		if r.Method != http.MethodGet {
			h.methodNotAllowed(w)
			return
		}
		if path == "/api/bot/v1/features" {
			result, err = svc.BotFeatures(r.Context(), p.UserID)
		} else {
			_, limit, pageErr := analyticsPage(r)
			if pageErr != nil {
				h.analyticsError(w, pageErr)
				return
			}
			if pending := r.URL.Query().Get("pending"); pending != "" && pending != "true" {
				h.analyticsError(w, analytics.ErrBadRequest)
				return
			}
			result, err = svc.Pending(r.Context(), p.UserID, r.URL.Query().Get("cursor"), limit)
		}
	} else {
		parts := strings.Split(strings.TrimPrefix(path, base+"/"), "/")
		if len(parts) > 2 {
			h.analyticsError(w, analytics.ErrNotFound)
			return
		}
		id, parseErr := analytics.ParseID(parts[0])
		if parseErr != nil {
			h.analyticsError(w, parseErr)
			return
		}
		endpoint := ""
		if len(parts) == 2 {
			endpoint = parts[1]
		}
		if endpoint == "task-image" {
			h.analyticsTaskImage(w, r, p, id)
			return
		}
		// Completion can be replayed after the live session has been purged.
		// CompleteReset checks assignment against either the session or its receipt.
		if endpoint != "reset-complete" {
			if err = svc.AuthorizeBot(r.Context(), id, p.UserID); err != nil {
				h.analyticsError(w, err)
				return
			}
		}
		expectedMethod := http.MethodPost
		if endpoint == "" || endpoint == "entries" || endpoint == "inputs" {
			expectedMethod = http.MethodGet
		}
		if r.Method != expectedMethod {
			h.methodNotAllowed(w)
			return
		}
		token := r.Header.Get("X-Analytics-Lease")
		switch endpoint {
		case "":
			var snapshot analytics.SessionSnapshot
			snapshot, err = svc.GetSession(r.Context(), id)
			result = snapshot.Snapshot
		case "entries", "inputs":
			after, limit, pageErr := analyticsPage(r)
			if pageErr != nil {
				h.analyticsError(w, pageErr)
				return
			}
			if endpoint == "entries" {
				result, err = svc.ListEntries(r.Context(), id, after, limit)
			} else {
				result, err = svc.Inputs(r.Context(), id, p.UserID, after, limit)
			}
		case "claim":
			var req analytics.ClaimRequest
			if err = analyticsDecode(w, r, &req); err == nil {
				result, err = svc.Claim(r.Context(), id, p.UserID, req)
			}
		case "lease":
			var req struct {
				WorkerID string `json:"worker_id"`
			}
			if err = analyticsDecode(w, r, &req); err == nil {
				result, err = svc.Renew(r.Context(), id, p.UserID, token, req.WorkerID)
			}
		case "report":
			entryID, parseErr := analytics.ParseID(r.URL.Query().Get("entry_id"))
			if parseErr != nil {
				h.analyticsError(w, parseErr)
				return
			}
			// Report transfers outlive JSON request deadlines. Authentication and a
			// lease are required before the service accepts any bytes.
			rc := http.NewResponseController(w)
			_ = rc.SetReadDeadline(time.Time{})
			_ = rc.SetWriteDeadline(time.Time{})
			err = svc.UploadReport(r.Context(), id, p.UserID, token, entryID, r.Body, r.ContentLength)
			result = struct{}{}
		case "updates":
			var req analytics.UpdateRequest
			if err = analyticsDecode(w, r, &req); err == nil {
				var entry analytics.Entry
				entry, err = svc.AppendUpdate(r.Context(), id, p.UserID, token, req)
				result = map[string]any{"entry": entry}
			}
		case "ack":
			var req analytics.AckRequest
			if err = analyticsDecode(w, r, &req); err == nil {
				err = svc.Ack(r.Context(), id, p.UserID, token, req)
			}
			result = map[string]any{}
		case "reset-complete":
			// Removing large numbers of reports can outlive a JSON response deadline.
			_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
			result, err = svc.CompleteReset(r.Context(), id, p.UserID, token)
		case "release":
			err = svc.Release(r.Context(), id, p.UserID, token)
			result = map[string]any{}
		default:
			err = analytics.ErrNotFound
		}
	}
	if err != nil {
		h.analyticsError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, result)
}

func (h *Handler) analyticsPool(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	svc := h.svc.analytics
	if svc == nil {
		h.analyticsError(w, analytics.ErrNotFound)
		return
	}
	if !svc.IsConfiguredBot(p.UserID) {
		h.analyticsError(w, analytics.ErrForbidden)
		return
	}
	if r.Method != http.MethodPost {
		h.methodNotAllowed(w)
		return
	}
	var result any
	var err error
	r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
	switch r.URL.Path {
	case "/api/bot/v1/analytics/pool/register":
		var req analytics.PoolRegistration
		if err = analyticsDecode(w, r, &req); err == nil {
			result, err = svc.RegisterPool(r.Context(), p.UserID, req)
		}
	case "/api/bot/v1/analytics/pool/exchange":
		var req analytics.PoolReport
		if err = analyticsDecode(w, r, &req); err == nil {
			result, err = svc.ExchangePool(r.Context(), p.UserID, req)
		}
	case "/api/bot/v1/analytics/pool/receipts":
		var req analytics.PoolAck
		if err = analyticsDecode(w, r, &req); err == nil {
			err = svc.AckPool(r.Context(), p.UserID, req)
			result = struct{}{}
		}
	default:
		err = analytics.ErrNotFound
	}
	if err != nil {
		h.analyticsError(w, err)
		return
	}
	httputil.WriteJSON(w, 200, result)
}
