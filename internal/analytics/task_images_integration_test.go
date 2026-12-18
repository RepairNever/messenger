//go:build integration

package analytics_test

import (
	"bytes"
	"image"
	"image/png"
	"io"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"msgnr/internal/analytics"
	"msgnr/internal/tasks"
	"msgnr/internal/testdb"
)

func TestTaskImageDownloadRequiresCapturedReferenceAndLease(t *testing.T) {
	ctx := t.Context()
	e := newFlowWithAttachments(t, testdb.NewMinio(t))
	createTask := func() uuid.UUID {
		task, err := e.tasks.CreateTask(ctx, tasks.CreateTaskParams{TemplateID: e.template, StatusID: e.status, Title: "Image task", ActorID: e.human})
		require.NoError(t, err)
		return task.ID
	}
	task, other := createTask(), createTask()
	var img bytes.Buffer
	require.NoError(t, png.Encode(&img, image.NewRGBA(image.Rect(0, 0, 2, 2))))
	upload := func(owner uuid.UUID, data []byte) string {
		row, err := e.tasks.UploadAttachment(ctx, tasks.UploadAttachmentParams{TaskID: owner, ActorID: e.human, FileName: "diagram.png", MimeType: "image/png", Body: bytes.NewReader(data), Size: int64(len(data))}, 1, nil)
		require.NoError(t, err)
		return row.ID.String()
	}
	first, later, foreign := upload(task, img.Bytes()), upload(task, img.Bytes()), upload(other, img.Bytes())
	corrupt := upload(task, img.Bytes()[:img.Len()-6])
	fake := upload(task, []byte("not an image"))
	embed := func(id string) string {
		return "![diagram.png](msgnr-attachment://task/" + task.String() + "/" + id + ")\n"
	}
	edit := func(body string) {
		_, err := e.tasks.UpdateTask(ctx, task, tasks.UpdateTaskParams{Title: "Image task", Description: &body, StatusID: e.status, ActorID: e.human})
		require.NoError(t, err)
	}
	description := embed(first) + embed(first) + embed(foreign) + embed(corrupt) + embed(fake) + "Details"
	edit(description)
	s, err := e.analytics.Start(ctx, task, e.human, uuid.NewString())
	require.NoError(t, err)
	require.Len(t, s.Source.Images, 4)
	require.Equal(t, first, s.Source.Images[0].ID)
	require.Equal(t, description, *s.Source.Description)
	edit(embed(later))
	worker := e.claim(s, true)
	path := func(id string) string { return worker.path("/task-image?attachment_id=" + id) }
	get := func(id, lease string, status int) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, "GET", e.server.URL+path(id), nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+e.botToken)
		req.Header.Set("X-Analytics-Lease", lease)
		resp, err := e.server.Client().Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.Equal(t, status, resp.StatusCode, string(data))
		if status == 200 {
			require.Equal(t, img.Bytes(), data)
			require.Equal(t, "image/png", resp.Header.Get("Content-Type"))
			require.Contains(t, resp.Header.Get("Cache-Control"), "no-store")
			require.Contains(t, resp.Header.Get("Content-Disposition"), "diagram.png")
		} else {
			require.NotEqual(t, img.Bytes(), data)
		}
	}
	get(first, "", 409)
	get(first, uuid.NewString(), 409)
	get(first, worker.lease, 200)
	get(later, worker.lease, 404)
	get(foreign, worker.lease, 404)
	get(fake, worker.lease, 415)
	get(corrupt, worker.lease, 422)
	get("bad", worker.lease, 400)
	e.call("GET", "/api/bot/v1/attachments/"+first, e.botToken, "", nil, 404, nil)
	_, err = e.analytics.TaskImageOwner(ctx, uuid.MustParse(s.ID), uuid.New(), worker.lease, uuid.MustParse(first))
	require.ErrorIs(t, err, analytics.ErrForbidden)
	_, err = e.analytics.RequestReset(ctx, task, uuid.MustParse(s.ID), e.human)
	require.NoError(t, err)
	get(first, worker.lease, 409)
}
