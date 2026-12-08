package botapi

import (
	"net/http"
	"strconv"
	"strings"

	"msgnr/internal/analytics"
	"msgnr/internal/auth"
	"msgnr/internal/httputil"
)

func (h *Handler) coder(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	svc := h.svc.analytics
	if svc == nil {
		h.analyticsError(w, analytics.ErrNotFound)
		return
	}
	if !svc.IsConfiguredBot(p.UserID) {
		h.analyticsError(w, analytics.ErrForbidden)
		return
	}
	pool, err := analytics.ParseID(r.Header.Get("X-Coder-Pool"))
	epoch, e := strconv.ParseInt(r.Header.Get("X-Coder-Epoch"), 10, 64)
	if err != nil || e != nil || epoch < 1 {
		h.analyticsError(w, analytics.ErrBadRequest)
		return
	}
	target := analytics.PoolTarget{PoolID: pool, Epoch: analytics.Sequence(epoch)}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/bot/v1/coder/"), "/")
	var result any = struct{}{}
	switch {
	case len(parts) == 1 && parts[0] == "catalog":
		if r.Method != http.MethodPost {
			h.methodNotAllowed(w)
			return
		}
		var body analytics.CoderCatalog
		if err = analyticsDecode(w, r, &body); err == nil {
			err = svc.ReportCoderCatalog(r.Context(), p.UserID, target, body)
		}
	case len(parts) == 1 && parts[0] == "runs":
		if r.Method != http.MethodGet {
			h.methodNotAllowed(w)
			return
		}
		var runs []analytics.CoderRun
		runs, err = svc.CoderListRuns(r.Context(), p.UserID, target)
		result = map[string]any{"runs": runs}
	case (len(parts) == 2 || len(parts) == 3) && parts[0] == "runs":
		id, e := analytics.ParseID(parts[1])
		if e != nil {
			h.analyticsError(w, e)
			return
		}
		if len(parts) == 2 {
			if r.Method != http.MethodGet {
				h.methodNotAllowed(w)
				return
			}
			var run analytics.CoderRun
			run, err = svc.CoderWorkerRun(r.Context(), p.UserID, id, target)
			result = map[string]any{"run": run}
			break
		}
		if parts[2] == "inputs" {
			if r.Method != http.MethodGet {
				h.methodNotAllowed(w)
				return
			}
			after, _, e := analyticsPage(r)
			if e != nil {
				h.analyticsError(w, e)
				return
			}
			var inputs []analytics.CoderInput
			inputs, err = svc.CoderInputs(r.Context(), p.UserID, id, target, after)
			result = map[string]any{"inputs": inputs}
			break
		}
		if r.Method != http.MethodPost {
			h.methodNotAllowed(w)
			return
		}
		switch parts[2] {
		case "updates":
			var body analytics.CoderUpdate
			if err = analyticsDecode(w, r, &body); err == nil {
				err = svc.ApplyCoderUpdate(r.Context(), p.UserID, id, target, body)
			}
		case "reset-complete":
			var req struct{}
			if err = analyticsDecode(w, r, &req); err == nil {
				err = svc.CompleteCoderReset(r.Context(), p.UserID, id, target)
			}
			result = map[string]any{"status": "completed", "run_id": id}
		default:
			err = analytics.ErrNotFound
		}
	default:
		err = analytics.ErrNotFound
	}
	if err != nil {
		h.analyticsError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httputil.WriteJSON(w, http.StatusOK, result)
}
