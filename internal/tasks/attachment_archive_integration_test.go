//go:build integration

package tasks_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"

	"msgnr/internal/auth"
	"msgnr/internal/tasks"
	"msgnr/internal/testdb"
)

func TestIntegration_TaskAttachmentArchive(t *testing.T) {
	pool, _ := testdb.New(t)
	ctx := context.Background()
	store := testdb.NewMinio(t)
	svc := tasks.NewService(pool, store)
	actor := seedUser(t, ctx, pool)
	tpl := seedTemplate(t, ctx, svc, "ZIP", actor)
	status := seedStatus(t, ctx, svc, actor)
	task := seedTask(t, ctx, svc, tpl.ID, status.ID, actor, "Archive")
	other := seedTask(t, ctx, svc, tpl.ID, status.ID, actor, "Other")

	log := zap.NewNop()
	password, err := auth.HashPassword("test-password")
	require.NoError(t, err)
	var email string
	err = pool.QueryRow(ctx, "UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email", password, actor).Scan(&email)
	require.NoError(t, err)
	sessions := auth.NewRefreshSessionRepo(pool)
	authSvc := auth.NewService(auth.NewTokenManager("test-secret", time.Hour), sessions, auth.NewUserRepo(pool), pool, time.Hour, log)
	pair, _, err := authSvc.Login(ctx, email, "test-password", "test", "127.0.0.1")
	require.NoError(t, err)
	mux := http.NewServeMux()
	tasks.NewHandler(svc, authSvc, log, 50, 50, 200).RegisterRoutes(mux)
	request := func(method, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api/tasks/"+task.ID.String()+"/attachments/download", nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}
	require.Equal(t, http.StatusUnauthorized, request(http.MethodGet, "").Code)
	require.Equal(t, http.StatusMethodNotAllowed, request(http.MethodPost, pair.AccessToken).Code)
	require.Equal(t, http.StatusNotFound, request(http.MethodGet, pair.AccessToken).Code)

	upload := func(taskID uuid.UUID, content []byte) string {
		row, err := svc.UploadAttachment(ctx, tasks.UploadAttachmentParams{
			TaskID: taskID, ActorID: actor, FileName: "файл.txt",
			Body: bytes.NewReader(content), Size: int64(len(content)),
		}, 50, nil)
		require.NoError(t, err)
		return row.StorageKey
	}
	// Incompressible data ensures the response starts before the next object is opened.
	first := make([]byte, 64*1024)
	_, err = rand.Read(first)
	require.NoError(t, err)
	firstKey := upload(task.ID, first)
	upload(other.ID, []byte("other"))
	secondKey := upload(task.ID, []byte("two"))

	rec := request(http.MethodGet, pair.AccessToken)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "application/zip", rec.Header().Get("Content-Type"))
	require.Contains(t, rec.Header().Get("Content-Disposition"), ".zip")
	archive, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
	require.NoError(t, err)
	require.Len(t, archive.File, 2)
	for i, expected := range [][]byte{first, []byte("two")} {
		entry := archive.File[i]
		require.Equal(t, []string{"файл.txt", "файл (2).txt"}[i], entry.Name)
		reader, err := entry.Open()
		require.NoError(t, err)
		data, err := io.ReadAll(reader)
		require.NoError(t, err)
		require.NoError(t, reader.Close())
		require.Equal(t, expected, data)
	}

	// A missing object must fail the download, even after the first entry was sent.
	require.NoError(t, store.DeleteObject(ctx, secondKey))
	require.PanicsWithValue(t, http.ErrAbortHandler, func() { request(http.MethodGet, pair.AccessToken) })
	require.NoError(t, store.DeleteObject(ctx, firstKey))
	failed := request(http.MethodGet, pair.AccessToken)
	require.Equal(t, http.StatusInternalServerError, failed.Code)
	require.Empty(t, failed.Header().Get("Content-Disposition"))
}
