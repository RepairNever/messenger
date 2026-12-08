//go:build integration

package analytics_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"msgnr/internal/analytics"
	"msgnr/internal/storage"
	"msgnr/internal/testdb"
)

// Block the final object write while the session lock is held, then race Reset.
type gatedReportStore struct {
	storage.Storage
	put     chan struct{}
	proceed chan struct{}
}

func (s gatedReportStore) PutObject(ctx context.Context, key string, r io.Reader, n int64, mime string) error {
	close(s.put)
	select {
	case <-s.proceed:
	case <-ctx.Done():
		return ctx.Err()
	}
	return s.Storage.PutObject(ctx, key, r, n, mime)
}
func TestAnalyticReportRoundTripAndReset(t *testing.T) {
	e := newFlow(t)
	objects := testdb.NewMinio(t)
	e.analytics.SetReportStorage(objects)
	session, other := e.start(), e.start()
	worker := e.claim(session, true)
	// Include NUL and invalid UTF-8 to verify the download uses original bytes.
	data := bytes.Repeat([]byte{0, 255, 'x', '\n'}, (33<<20)/4)
	digest := sha256.Sum256(data)
	ref := &analytics.Diagnostic{Preview: "git push failed", SHA256: hex.EncodeToString(digest[:]), Size: int64(len(data))}
	input := worker.inputs()[0]
	entry := worker.update("error", &input.ID, analytics.Error{Code: "publication_recovery", Diagnostic: ref})
	get := "/api/analytics/sessions/" + session.ID + "/report?entry_id=" + entry.ID
	put := worker.path("/report?entry_id=" + entry.ID)
	request := func(method, path, token, lease string, body []byte) (*http.Response, error) {
		req, err := http.NewRequestWithContext(t.Context(), method, e.server.URL+path, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Analytics-Lease", lease)
		return e.server.Client().Do(req)
	}
	status := func(method, path, token, lease string, body []byte, want int) {
		t.Helper()
		res, err := request(method, path, token, lease, body)
		require.NoError(t, err)
		defer res.Body.Close()
		require.Equal(t, want, res.StatusCode)
	}
	status("GET", get, "invalid", "", nil, 401)
	status("GET", "/api/analytics/sessions/"+other.ID+"/report?entry_id="+entry.ID, e.humanToken, "", nil, 404)
	status("POST", put, e.botToken, "expired-lease", nil, 409)
	status("POST", put, e.botToken, worker.lease, []byte("short"), 400)
	data[0] = 1
	status("POST", put, e.botToken, worker.lease, data, 400)
	data[0] = 0
	status("GET", get, e.humanToken, "", nil, 503)
	status("POST", put, e.botToken, worker.lease, data, 200)
	res, err := request("GET", get, e.humanToken, "", nil)
	require.NoError(t, err)
	require.Equal(t, 200, res.StatusCode)
	require.Equal(t, int64(len(data)), res.ContentLength)
	got := sha256.New()
	_, err = io.Copy(got, res.Body)
	_ = res.Body.Close()
	require.NoError(t, err)
	require.Equal(t, digest[:], got.Sum(nil))
	page, err := e.analytics.ListEntries(t.Context(), uuid.MustParse(session.ID), 0, 100)
	require.NoError(t, err)
	raw, err := json.Marshal(page)
	require.NoError(t, err)
	require.Less(t, len(raw), 16<<10)
	gate := gatedReportStore{Storage: objects, put: make(chan struct{}), proceed: make(chan struct{})}
	e.analytics.SetReportStorage(gate)
	releasePut := sync.OnceFunc(func() { close(gate.proceed) })
	defer releasePut()
	uploadDone := make(chan error, 1)
	go func() {
		uploadDone <- e.analytics.UploadReport(t.Context(), uuid.MustParse(session.ID), e.bot, worker.lease, uuid.MustParse(entry.ID), bytes.NewReader(data), int64(len(data)))
	}()
	select {
	case <-gate.put:
	case <-time.After(10 * time.Second):
		t.Fatal("upload did not reach storage")
	}
	resetDone := make(chan error, 1)
	go func() {
		_, err := e.analytics.RequestReset(t.Context(), uuid.MustParse(session.TaskID), uuid.MustParse(session.ID), e.human)
		resetDone <- err
	}()
	select {
	case err := <-resetDone:
		require.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("object transfer blocked the reset request")
	}
	status("POST", put, e.botToken, worker.lease, nil, 409)
	purged := make(chan error, 1)
	go func() {
		_, err := e.analytics.CompleteReset(t.Context(), uuid.MustParse(session.ID), e.bot, worker.lease)
		purged <- err
	}()
	require.Eventually(t, func() bool {
		var blocked bool
		err := e.pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND mode='ExclusiveLock' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))`).Scan(&blocked)
		return err == nil && blocked
	}, 3*time.Second, 10*time.Millisecond, "purge must wait for the in-flight MinIO write")
	releasePut()
	require.NoError(t, <-uploadDone)
	require.NoError(t, <-purged)
	// A delayed retry targets the old analysis even after the task starts again.
	e.call("POST", "/api/tasks/"+session.TaskID+"/analytics", e.humanToken, "", map[string]string{"client_operation_id": uuid.NewString()}, 200, nil)
	status("POST", put, e.botToken, worker.lease, nil, 404)
	e.call("POST", worker.path("/reset-complete"), e.botToken, worker.lease, nil, 200, nil)
	status("GET", get, e.humanToken, "", nil, 404)
	_, _, _, err = objects.GetObject(t.Context(), "analytics/reports/"+session.ID+"/"+entry.ID+".txt")
	require.Error(t, err)
}

type interruptedDeleteStore struct {
	storage.Storage
	waitKey  string
	attempts map[string]int
}

func (s *interruptedDeleteStore) DeleteObject(ctx context.Context, key string) error {
	s.attempts[key]++
	if key == s.waitKey && s.attempts[key] == 1 {
		<-ctx.Done()
		return ctx.Err()
	}
	return s.Storage.DeleteObject(ctx, key)
}

func TestAnalyticResetResumesPartialReportPurge(t *testing.T) {
	e := newFlow(t)
	objects := testdb.NewMinio(t)
	store := &interruptedDeleteStore{Storage: objects, attempts: map[string]int{}}
	e.analytics.SetReportStorage(store)
	session := e.start()
	w := e.claim(session, true)
	id := uuid.MustParse(session.ID)
	data := []byte("report contents")
	digest := sha256.Sum256(data)
	ref := &analytics.Diagnostic{Preview: "diagnostic", SHA256: hex.EncodeToString(digest[:]), Size: int64(len(data))}
	var keys []string
	for range 3 {
		entry := w.update("error", nil, analytics.Error{Code: "internal_error", Diagnostic: ref})
		keys = append(keys, "analytics/reports/"+session.ID+"/"+entry.ID+".txt")
		require.NoError(t, e.analytics.UploadReport(t.Context(), id, e.bot, w.lease, uuid.MustParse(entry.ID), bytes.NewReader(data), int64(len(data))))
	}
	store.waitKey = keys[1]
	_, err := e.analytics.RequestReset(t.Context(), uuid.MustParse(session.TaskID), id, e.human)
	require.NoError(t, err)
	expiring, cancel := context.WithTimeout(t.Context(), 5100*time.Millisecond)
	defer cancel()
	_, err = e.analytics.CompleteReset(expiring, id, e.bot, w.lease)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	_, err = e.analytics.CompleteReset(t.Context(), id, e.bot, w.lease)
	require.NoError(t, err)
	require.Equal(t, map[string]int{keys[0]: 1, keys[1]: 2, keys[2]: 1}, store.attempts)
	for _, key := range keys {
		_, _, _, err := objects.GetObject(t.Context(), key)
		require.Error(t, err)
	}
}
