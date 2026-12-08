package analytics

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

func (h *Handler) coderTask(w http.ResponseWriter, r *http.Request, actor uuid.UUID) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/coder/tasks/"), "/")
	task, err := operationID(parts[0])
	if err != nil {
		writeError(w, ErrNotFound)
		return
	}
	var result any
	switch {
	case len(parts) == 1:
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		query := r.URL.Query()
		after, _, e := pageParameters(r)
		if e != nil {
			writeError(w, e)
			return
		}
		wait := 0
		if v := query.Get("wait_ms"); v != "" {
			wait, e = strconv.Atoi(v)
			if e != nil || wait < 0 || wait > 25000 {
				writeError(w, ErrBadRequest)
				return
			}
		}
		var run uuid.UUID
		if v := query.Get("run_id"); v != "" {
			run, e = operationID(v)
			if e != nil {
				writeError(w, e)
				return
			}
		}
		if wait > 0 {
			_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(time.Duration(wait)*time.Millisecond + 5*time.Second))
		}
		result, err = h.svc.WaitCoderTask(r.Context(), task, actor, run, after, query.Get("cursor"), time.Duration(wait)*time.Millisecond)
	case len(parts) == 2 && parts[1] == "entry":
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		query := r.URL.Query()
		run, e := operationID(query.Get("run_id"))
		key := query.Get("key")
		if e != nil || key == "" || len(key) > 1024 {
			writeError(w, ErrBadRequest)
			return
		}
		var item CoderEntry
		item, err = h.svc.CoderTaskEntry(r.Context(), task, actor, run, key)
		result = map[string]any{"entry": item}
	case len(parts) == 3 && parts[1] == "publications":
		if r.Method != http.MethodGet {
			methodNotAllowed(w, "GET")
			return
		}
		var id uuid.UUID
		id, err = operationID(parts[2])
		if err == nil {
			result, err = h.svc.CoderTaskPublication(r.Context(), task, actor, id)
		}
	case len(parts) == 2 && parts[1] == "confirm-cleanup":
		if r.Method != http.MethodPost {
			methodNotAllowed(w, "POST")
			return
		}
		var req CoderCleanupConfirmation
		if err = decodeRequest(w, r, &req); err == nil {
			err = h.svc.ConfirmCoderCleanup(r.Context(), task, actor, req)
		}
		result = map[string]any{"run_id": req.RunID}
	case len(parts) == 2 && oneOf(parts[1], "start", "inputs"):
		if r.Method != http.MethodPost {
			methodNotAllowed(w, "POST")
			return
		}
		var run CoderRun
		if parts[1] == "start" {
			var req CoderStart
			if err = decodeRequest(w, r, &req); err == nil {
				run, err = h.svc.StartCoder(r.Context(), task, actor, req)
			}
		} else {
			var req CoderSubmit
			if err = decodeRequest(w, r, &req); err == nil {
				run, err = h.svc.SubmitCoder(r.Context(), task, actor, req)
			}
		}
		result = map[string]any{"run": run}
	default:
		err = ErrNotFound
	}
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, result)
}
