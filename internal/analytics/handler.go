package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"msgnr/internal/auth"
)

type Handler struct {
	svc    *Service
	verify func(context.Context, string) (auth.Principal, error)
}

func NewHandler(svc *Service, authSvc *auth.Service) *Handler {
	h := &Handler{svc: svc}
	if authSvc != nil {
		h.verify = authSvc.VerifyAccess
	}
	return h
}
func (h *Handler) RegisterRoutes(mux *http.ServeMux) {
	mux.Handle("/api/features", h)
	mux.Handle("/api/coder/tasks/", h)
	mux.Handle("/api/analytics/sessions/", h)
}
func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func writeError(w http.ResponseWriter, err error) {
	status, code, message := 500, "internal_error", "Analytics request failed"
	switch {
	case errors.Is(err, ErrReportUnavailable):
		status, code, message = http.StatusServiceUnavailable, "report_unavailable", err.Error()
	case errors.Is(err, ErrBadRequest):
		status, code, message = 400, "bad_request", err.Error()
	case errors.Is(err, ErrForbidden):
		status, code, message = 403, "forbidden", err.Error()
	case errors.Is(err, ErrFeatureDisabled):
		status, code, message = 403, "feature_disabled", err.Error()
	case errors.Is(err, ErrNotFound):
		status, code, message = 404, "not_found", err.Error()
	case errors.Is(err, ErrCoderState):
		status, code, message = 409, "coder_state_changed", err.Error()
	case errors.Is(err, ErrCoderPoolRetired):
		status, code, message = 409, "coder_pool_retired", err.Error()
	case errors.Is(err, ErrCoderCatalog):
		status, code, message = 409, "coder_catalog_unavailable", err.Error()
	case errors.Is(err, ErrCoderCleanup):
		status, code, message = 409, "coder_cleanup_unavailable", err.Error()
	case errors.Is(err, ErrWorkspaceResetRequired):
		status, code, message = 409, WorkspaceResetRequiredCode, err.Error()
	case errors.Is(err, ErrResetPending):
		status, code, message = 409, "reset_pending", err.Error()
	case errors.Is(err, ErrOperationRetired):
		status, code, message = 409, "operation_retired", err.Error()
	case errors.Is(err, ErrIdempotencyConflict):
		status, code, message = 409, "idempotency_conflict", err.Error()
	case errors.Is(err, ErrQuestionConflict):
		status, code, message = 409, "question_conflict", err.Error()
	}
	body := map[string]any{"error": message, "code": code}
	var questionErr *QuestionConflict
	if errors.As(err, &questionErr) {
		body["question"] = questionErr.Question
	}
	writeJSON(w, status, body)
}
func decodeRequest(w http.ResponseWriter, r *http.Request, out any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 32<<20)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil {
		return ErrBadRequest
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return ErrBadRequest
	}
	return nil
}
func pageParameters(r *http.Request) (int64, int, error) {
	var after int64
	limit := 100
	var err error
	if raw := r.URL.Query().Get("after_seq"); raw != "" {
		after, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || after < 0 {
			return 0, 0, ErrBadRequest
		}
	}
	if raw := r.URL.Query().Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > 200 {
			return 0, 0, ErrBadRequest
		}
	}
	return after, limit, nil
}
func methodNotAllowed(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeJSON(w, 405, map[string]string{"error": "Method not allowed", "code": "method_not_allowed"})
}
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw := r.Header.Get("Authorization")
	scheme, token, ok := strings.Cut(raw, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || strings.TrimSpace(token) == "" || h.verify == nil {
		writeJSON(w, 401, map[string]string{"error": "Interactive authentication required", "code": "unauthorized"})
		return
	}
	principal, err := h.verify(r.Context(), token)
	if err != nil {
		writeJSON(w, 401, map[string]string{"error": "Invalid or expired token", "code": "unauthorized"})
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/coder/tasks/") {
		h.coderTask(w, r, principal.UserID)
		return
	}
	if r.URL.Path == "/api/features" {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		features, err := h.svc.Features(r.Context())
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, 200, features)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/tasks/") {
		rest := strings.TrimPrefix(r.URL.Path, "/api/tasks/")
		rawID, ok := strings.CutSuffix(rest, "/analytics")
		if !ok {
			writeError(w, ErrNotFound)
			return
		}
		taskID, err := operationID(rawID)
		if err != nil {
			writeError(w, err)
			return
		}
		switch r.Method {
		case http.MethodGet:
			session, err := h.svc.GetTaskSession(r.Context(), taskID, principal.UserID)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, 200, map[string]any{"session": session})
		case http.MethodPost:
			var request struct {
				OperationID string `json:"client_operation_id"`
			}
			if err = decodeRequest(w, r, &request); err != nil {
				writeError(w, err)
				return
			}
			session, err := h.svc.Start(r.Context(), taskID, principal.UserID, request.OperationID)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, 200, map[string]any{"session": session})
		case http.MethodDelete:
			var req struct {
				ExpectedSessionID string `json:"expected_session_id"`
			}
			if err := decodeRequest(w, r, &req); err != nil {
				writeError(w, err)
				return
			}
			expected, err := operationID(req.ExpectedSessionID)
			if err != nil {
				writeError(w, err)
				return
			}
			reset, err := h.svc.RequestReset(r.Context(), taskID, expected, principal.UserID)
			if err != nil {
				writeError(w, err)
				return
			}
			status := http.StatusAccepted
			if reset.Status == "completed" {
				status = http.StatusOK
			}
			writeJSON(w, status, reset)
		default:
			methodNotAllowed(w, "GET, POST, DELETE")
		}
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/analytics/sessions/")
	parts := strings.Split(rest, "/")
	if len(parts) < 1 || len(parts) > 2 {
		writeError(w, ErrNotFound)
		return
	}
	id, err := operationID(parts[0])
	if err != nil {
		writeError(w, err)
		return
	}
	// SubmitInput authorizes in its write transaction and can recognize a spent
	// request key even after the original session has been deleted.
	if len(parts) != 2 || parts[1] != "inputs" || r.Method != http.MethodPost {
		if err = h.svc.AuthorizeHuman(r.Context(), id, principal.UserID); err != nil {
			writeError(w, err)
			return
		}
	}
	if len(parts) == 1 {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		snapshot, err := h.svc.GetSession(r.Context(), id)
		if err != nil {
			writeError(w, err)
			return
		}
		result := map[string]any{
			"session":                   snapshot.Session,
			"pending_questions":         snapshot.PendingQuestions,
			"result":                    snapshot.Result,
			"worker_lease_remaining_ms": snapshot.WorkerLeaseRemainingMS,
		}
		if snapshot.WorkspaceResetRequired {
			result["workspace_reset_required"] = true
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
	switch parts[1] {
	case "report":
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		entry, err := operationID(r.URL.Query().Get("entry_id"))
		if err != nil {
			writeError(w, err)
			return
		}
		body, size, err := h.svc.OpenReport(r.Context(), id, entry)
		if err != nil {
			writeError(w, err)
			return
		}
		defer body.Close()
		_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", "attachment; filename=\"analytic-"+entry.String()+".txt\"")
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		_, _ = io.Copy(w, body)
	case "entries":
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		after, limit, err := pageParameters(r)
		if err != nil {
			writeError(w, err)
			return
		}
		page, err := h.svc.ListEntries(r.Context(), id, after, limit)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, 200, page)
	case "inputs":
		if r.Method != http.MethodPost {
			methodNotAllowed(w, "POST")
			return
		}
		var req InputRequest
		if err = decodeRequest(w, r, &req); err != nil {
			writeError(w, err)
			return
		}
		receipt, err := h.svc.SubmitInput(r.Context(), id, principal.UserID, req)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, 200, receipt)
	default:
		writeError(w, ErrNotFound)
	}
}

// ParseID is shared with the static-token adapter; authentication stays separate.
func ParseID(value string) (uuid.UUID, error) { return operationID(value) }
