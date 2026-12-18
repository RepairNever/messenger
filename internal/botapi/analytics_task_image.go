package botapi

import (
	"bytes"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"

	"github.com/google/uuid"
	_ "golang.org/x/image/webp"
	"msgnr/internal/analytics"
	"msgnr/internal/auth"
	"msgnr/internal/httputil"
	"msgnr/internal/tasks"
)

// The wire budget leaves room for base64 and text in a native session.
// Bound decompression independently before decoding untrusted uploads.
const (
	maxTaskImageBytes  = 16 << 20
	maxTaskImagePixels = 25_000_000
)

func (h *Handler) analyticsTaskImage(w http.ResponseWriter, r *http.Request, p auth.Principal, session uuid.UUID) {
	if r.Method != http.MethodGet {
		h.methodNotAllowed(w)
		return
	}
	attachment, err := analytics.ParseID(r.URL.Query().Get("attachment_id"))
	if err != nil {
		h.analyticsError(w, err)
		return
	}
	ctx := r.Context()
	task, err := h.svc.analytics.TaskImageOwner(ctx, session, p.UserID, r.Header.Get("X-Analytics-Lease"), attachment)
	if err != nil {
		h.analyticsError(w, err)
		return
	}
	if h.svc.tasksSvc == nil {
		h.analyticsError(w, analytics.ErrNotFound)
		return
	}
	body, size, _, name, err := h.svc.tasksSvc.DownloadAttachment(ctx, task, attachment)
	if errors.Is(err, tasks.ErrNotFound) {
		h.analyticsError(w, analytics.ErrNotFound)
		return
	}
	if err != nil {
		h.internalError(w, "analytics task image", err)
		return
	}
	defer body.Close()
	if size > maxTaskImageBytes {
		httputil.WriteJSON(w, 413, httputil.ErrorBody("task image exceeds 16 MiB"))
		return
	}
	data, err := io.ReadAll(io.LimitReader(body, maxTaskImageBytes+1))
	if err != nil {
		h.internalError(w, "read analytics task image", err)
		return
	}
	if len(data) > maxTaskImageBytes {
		httputil.WriteJSON(w, 413, httputil.ErrorBody("task image exceeds 16 MiB"))
		return
	}
	if size >= 0 && int64(len(data)) != size {
		httputil.WriteJSON(w, 422, httputil.ErrorBody("incomplete task image"))
		return
	}
	// A Markdown label, filename or uploaded Content-Type alone does not
	// establish that this is a decodable raster image.
	contentType := http.DetectContentType(data)
	switch contentType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
	default:
		httputil.WriteJSON(w, 415, httputil.ErrorBody("unsupported task image format"))
		return
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		httputil.WriteJSON(w, 422, httputil.ErrorBody("invalid task image"))
		return
	}
	if cfg.Width > maxTaskImagePixels/cfg.Height {
		httputil.WriteJSON(w, 413, httputil.ErrorBody("task image exceeds 25 megapixels"))
		return
	}
	if _, _, err = image.Decode(bytes.NewReader(data)); err != nil {
		httputil.WriteJSON(w, 422, httputil.ErrorBody("invalid task image"))
		return
	}
	h.writeAttachment(w, attachment, bytes.NewReader(data), int64(len(data)), contentType, name)
}
