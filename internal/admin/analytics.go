package admin

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"msgnr/internal/analytics"
	"msgnr/internal/httputil"
)

func (h *Handler) analyticsOperations(w http.ResponseWriter, r *http.Request) {
	if h.analytics == nil {
		httputil.WriteJSON(w, 403, httputil.ErrorBody("OpenSpec analytics is disabled"))
		return
	}
	actor := principalFromCtx(r).UserID
	var out any
	var err error
	status := http.StatusOK
	if r.URL.Path == "/api/admin/openspec-analytics" {
		if r.Method != http.MethodGet {
			httputil.MethodNotAllowed(w)
			return
		}
		out, err = h.analytics.AdminStatus(r.Context(), actor)
	} else {
		if r.Method != http.MethodPost {
			httputil.MethodNotAllowed(w)
			return
		}
		var request analytics.AdminRequest
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF {
			// AdminOperate checks the effective feature and current role before request validation.
			request = analytics.AdminRequest{}
		}
		var action analytics.AdminAction
		action, err = h.analytics.AdminOperate(r.Context(), actor, request)
		out = action
		if action.CompletedAt == nil {
			status = http.StatusAccepted
		}
	}
	if err == nil {
		httputil.WriteJSON(w, status, out)
		return
	}
	var code string
	switch {
	case errors.Is(err, analytics.ErrBadRequest):
		status, code = 400, "bad_request"
	case errors.Is(err, analytics.ErrForbidden), errors.Is(err, analytics.ErrFeatureDisabled):
		status, code = 403, "forbidden"
	case errors.Is(err, analytics.ErrNotFound):
		status, code = 404, "not_found"
	case errors.Is(err, analytics.ErrStaleTarget):
		status, code = 409, "stale_target"
	case errors.Is(err, analytics.ErrWorkspaceResetRequired):
		status, code = 409, analytics.WorkspaceResetRequiredCode
	case errors.Is(err, analytics.ErrResetPending):
		status, code = 409, "reset_pending"
	case errors.Is(err, analytics.ErrIdempotencyConflict):
		status, code = 409, "idempotency_conflict"
	default:
		h.internalError(w, "analytics operations", err)
		return
	}
	httputil.WriteJSON(w, status, map[string]string{"code": code, "error": err.Error()})
}
