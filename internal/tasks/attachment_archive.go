package tasks

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"
)

func (h *Handler) taskAttachmentsDownload(w http.ResponseWriter, r *http.Request, taskID uuid.UUID) {
	rows, err := h.svc.ListAttachments(r.Context(), taskID)
	if err != nil {
		h.serviceError(w, err)
		return
	}
	if len(rows) == 0 {
		writeJSON(w, http.StatusNotFound, errBody("no attachments"))
		return
	}
	store, err := h.svc.requireStore()
	if err != nil {
		h.serviceError(w, err)
		return
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+taskID.String()+`-attachments.zip"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	out := &archiveResponse{w: w}
	if err := writeAttachmentArchive(r.Context(), out, store, rows); err != nil {
		if !out.started {
			w.Header().Del("Content-Disposition")
			h.internalError(w, "download attachments", err)
			return
		}
		// A normal return would let the browser save a truncated ZIP as a success.
		if r.Context().Err() == nil {
			h.log.Error("tasks: stream attachments", zap.String("task_id", taskID.String()), zap.Error(err))
		}
		panic(http.ErrAbortHandler)
	}
}

type archiveResponse struct {
	w       http.ResponseWriter
	started bool
}

func (out *archiveResponse) Write(p []byte) (int, error) {
	// Large downloads can outlive the server's fixed request deadline.
	out.started = true
	_ = http.NewResponseController(out.w).SetWriteDeadline(time.Now().Add(time.Minute))
	return out.w.Write(p)
}

func writeAttachmentArchive(ctx context.Context, dst io.Writer, store Storage, rows []AttachmentRow) error {
	archive := zip.NewWriter(dst)
	used := make(map[string]int, len(rows))
	for _, row := range rows {
		entry, err := archive.CreateHeader(&zip.FileHeader{
			Name: archiveFileName(row.FileName, used), Modified: row.CreatedAt, Method: zip.Deflate,
		})
		if err != nil {
			return err
		}
		body, _, _, err := store.GetObject(ctx, row.StorageKey)
		if err != nil {
			return err
		}
		n, err := io.Copy(entry, body)
		body.Close()
		if err != nil {
			return err
		}
		if n != row.FileSize {
			return fmt.Errorf("attachment %s: expected %d bytes, got %d", row.ID, row.FileSize, n)
		}
	}
	return archive.Close()
}

// Keep entries flat and distinct even on case-insensitive filesystems.
func archiveFileName(raw string, used map[string]int) string {
	name := strings.TrimRight(strings.ReplaceAll(sanitiseFileName(raw), ":", "_"), " .")
	if name == "" {
		name = "file"
	}
	key := strings.ToLower(name)
	ext := path.Ext(name)
	if ext == name {
		ext = ""
	}
	candidate := name
	for used[strings.ToLower(candidate)] > 0 {
		used[key]++
		candidate = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), used[key], ext)
	}
	used[strings.ToLower(candidate)] = 1
	return candidate
}
