//go:build integration

package botapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"msgnr/internal/analytics"
	"msgnr/internal/tasks"
	"net/http"
	"testing"
)

func TestIntegration_AnalyticsBotHTTPAndEventAdmission(t *testing.T) {
	e := newBotEnv(t)
	ctx := context.Background()
	e.cfg.DayoffsEnabled = true
	e.cfg.OpenSpecAnalyticsEnabled = true
	e.cfg.OpenSpecAnalyticsBotUserID = e.botID.String()
	service := analytics.NewService(e.pool, e.cfg, zap.NewNop())
	e.botSvc.SetAnalyticsService(service)
	human := e.seedHuman(t, "Analyst")
	template, err := e.tasks.CreateTemplate(ctx, tasks.CreateTemplateParams{Prefix: "ANA", ActorID: human})
	require.NoError(t, err)
	status, err := e.tasks.CreateStatus(ctx, tasks.CreateStatusParams{Code: "analytic", Name: "Analytic", ActorID: human})
	require.NoError(t, err)
	task, err := e.tasks.CreateTask(ctx, tasks.CreateTaskParams{TemplateID: template.ID, StatusID: status.ID, Title: "Analyze", ActorID: human})
	require.NoError(t, err)
	session, err := service.Start(ctx, task.ID, human, uuid.NewString())
	require.NoError(t, err)
	call := func(method, path, token, lease string, body any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		request, err := http.NewRequest(method, e.ts.URL+path, bytes.NewReader(raw))
		require.NoError(t, err)
		request.Header.Set("Authorization", "Bearer "+token)
		if lease != "" {
			request.Header.Set("X-Analytics-Lease", lease)
		}
		response, err := e.ts.Client().Do(request)
		require.NoError(t, err)
		defer response.Body.Close()
		var result map[string]any
		require.NoError(t, json.NewDecoder(response.Body).Decode(&result))
		return response.StatusCode, result
	}
	code, flags := call("GET", "/api/bot/v1/features", e.token, "", nil)
	require.Equal(t, 200, code)
	require.Equal(t, true, flags["openspec_analytics"])
	require.Equal(t, float64(1), flags["analytics_api_version"])
	require.NotContains(t, flags, "dayoffs")
	code, list := call("GET", "/api/bot/v1/analytics/sessions?pending=true", e.token, "", nil)
	require.Equal(t, 200, code)
	require.Len(t, list["sessions"], 1)
	prefix := "/api/bot/v1/analytics/sessions/" + session.ID
	code, claim := call("POST", prefix+"/claim", e.token, "", map[string]string{"claim_id": uuid.NewString(), "worker_id": "fixture"})
	require.Equal(t, 200, code, claim)
	lease := claim["lease_token"].(string)
	code, inputs := call("GET", prefix+"/inputs?after_seq=0", e.token, "", nil)
	require.Equal(t, 200, code)
	require.Equal(t, "1", inputs["next_seq"])
	code, snapshot := call("GET", prefix, e.token, "", nil)
	require.Equal(t, 200, code)
	require.Equal(t, "0", snapshot["last_service_seq"])
	code, stream := call("GET", "/api/bot/v1/events?after_seq=0&wait_seconds=0&limit=100", e.token, "", nil)
	require.Equal(t, 200, code, stream)
	kinds := map[string]bool{}
	for _, raw := range stream["events"].([]any) {
		event := raw.(map[string]any)
		kinds[event["event_type"].(string)] = true
	}
	require.True(t, kinds["analytics_input_created"])
	require.True(t, kinds["analytics_session_updated"])
	other := uuid.New()
	otherToken := "other-analytics-" + uuid.NewString()
	_, err = e.pool.Exec(ctx, `INSERT INTO users(id,email,password_hash,role) VALUES($1,$2,'x','bot')`, other, other.String()+"@test.invalid")
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, `INSERT INTO integration_token(user_id,token_hash) VALUES($1,$2)`, other, hashToken(otherToken))
	require.NoError(t, err)
	code, _ = call("GET", prefix, otherToken, "", nil)
	require.Equal(t, 403, code)
	code, otherStream := call("GET", "/api/bot/v1/events?after_seq=0&wait_seconds=0&limit=100", otherToken, "", nil)
	require.Equal(t, 200, code)
	for _, raw := range otherStream["events"].([]any) {
		event := raw.(map[string]any)
		require.NotContains(t, []string{"analytics_input_created", "analytics_session_updated"}, event["event_type"])
	}
	update := map[string]any{"update_id": uuid.NewString(), "service_seq": "1", "kind": "progress", "body": "Working", "data": map[string]any{}}
	code, first := call("POST", prefix+"/updates", e.token, lease, update)
	require.Equal(t, 200, code, first)
	e.cfg.OpenSpecAnalyticsEnabled = false
	code, replay := call("POST", prefix+"/updates", e.token, lease, update)
	require.Equal(t, 200, code)
	require.Equal(t, first, replay)
	code, renew := call("POST", prefix+"/lease", e.token, lease, map[string]string{"worker_id": "fixture"})
	require.Equal(t, 200, code)
	require.Equal(t, false, renew["can_execute"])
	_, err = e.pool.Exec(ctx, `DELETE FROM workspace_events`)
	require.NoError(t, err)
	code, inputs = call("GET", prefix+"/inputs", e.token, "", nil)
	require.Equal(t, 200, code)
	require.Len(t, inputs["inputs"], 1)
	_, err = e.pool.Exec(ctx, `UPDATE integration_token SET revoked_at=now() WHERE token_hash=$1`, hashToken(e.token))
	require.NoError(t, err)
	code, _ = call("POST", prefix+"/updates", e.token, lease, update)
	require.Equal(t, 401, code)
}
