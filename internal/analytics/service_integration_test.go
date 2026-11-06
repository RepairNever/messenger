//go:build integration

package analytics

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"msgnr/internal/auth"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"msgnr/internal/config"
	"msgnr/internal/testdb"
)

type testEnvironment struct {
	pool                         *pgxpool.Pool
	svc                          *Service
	cfg                          *config.Config
	actor, bot, template, status uuid.UUID
	count                        int
}

func setupAnalytics(t *testing.T) *testEnvironment {
	t.Helper()
	pool, _ := testdb.New(t)
	ctx := context.Background()
	e := &testEnvironment{pool: pool, actor: uuid.New(), bot: uuid.New(), template: uuid.New(), status: uuid.New()}
	_, err := pool.Exec(ctx, `INSERT INTO users(id,email,password_hash,display_name,role) VALUES($1,$2,'x','Human','member'),($3,$4,'x','Bot','bot')`, e.actor, uuid.NewString()+"@test.invalid", e.bot, uuid.NewString()+"@test.invalid")
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO task_template(id,prefix,created_by,updated_by) VALUES($1,'ANA',$2,$2)`, e.template, e.actor)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO task_status(id,code,name,created_by) VALUES($1,'analytics','Analytics fixture',$2)`, e.status, e.actor)
	require.NoError(t, err)
	e.cfg = &config.Config{BotAPIEnabled: true, OpenSpecAnalyticsEnabled: true, OpenSpecAnalyticsBotUserID: e.bot.String()}
	e.svc = NewService(pool, e.cfg, zap.NewNop())
	return e
}
func (e *testEnvironment) task(t *testing.T, description *string) uuid.UUID {
	t.Helper()
	e.count++
	id := uuid.New()
	_, err := e.pool.Exec(context.Background(), `INSERT INTO task(id,public_id,template_id,template_snapshot_prefix,sequence_number,title,description,status_id,created_by,updated_by) VALUES($1,$2,$3,'ANA',$4,'Original title',$5,$6,$7,$7)`, id, fmt.Sprintf("ANA-%d", e.count), e.template, e.count, description, e.status, e.actor)
	require.NoError(t, err)
	return id
}
func mustID(t *testing.T, id string) uuid.UUID {
	t.Helper()
	v, err := uuid.Parse(id)
	require.NoError(t, err)
	return v
}
func TestIntegration_AnalyticsHumanStartAndOrdering(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	description := "  # Task\n\n```go\nfmt.Println(\"λ\")\n```\n"
	task := e.task(t, &description)
	var wg sync.WaitGroup
	results := make(chan Session, 2)
	failures := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := e.svc.Start(ctx, task, e.actor, uuid.NewString())
			results <- s
			failures <- err
		}()
	}
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		require.NoError(t, err)
	}
	first := <-results
	second := <-results
	require.Equal(t, first.ID, second.ID)
	require.Equal(t, description, *first.Source.Description)
	hash := sha256.Sum256([]byte(description))
	require.Equal(t, hex.EncodeToString(hash[:]), *first.Source.DescriptionSHA256)
	var starts int64
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_input WHERE session_id=$1 AND kind='start'`, first.ID).Scan(&starts))
	require.Equal(t, int64(1), starts)
	_, err := e.pool.Exec(ctx, `UPDATE task SET description='edited later' WHERE id=$1`, task)
	require.NoError(t, err)
	replay, err := e.svc.Start(ctx, task, e.actor, uuid.NewString())
	require.NoError(t, err)
	require.Equal(t, description, *replay.Source.Description)
	_, err = e.pool.Exec(ctx, `UPDATE analytics_session SET phase='completed' WHERE id=$1`, first.ID)
	require.NoError(t, err)
	completed, err := e.svc.Start(ctx, task, e.actor, uuid.NewString())
	require.NoError(t, err)
	require.Equal(t, "completed", completed.Phase)
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_input WHERE session_id=$1 AND kind='start'`, first.ID).Scan(&starts))
	require.Equal(t, int64(1), starts)
	sid := mustID(t, first.ID)
	key := uuid.NewString()
	req := InputRequest{ClientOperationID: key, Kind: "message", Body: "  /opsx-propose before readiness\n"}
	receipt, err := e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.NoError(t, err)
	require.Equal(t, req.Body, receipt.Input.Body)
	require.Equal(t, Sequence(2), receipt.Input.InputSeq)
	again, err := e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.NoError(t, err)
	require.Equal(t, receipt, again)
	req.Body += "changed"
	_, err = e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.ErrorIs(t, err, ErrIdempotencyConflict)
	other := e.task(t, nil)
	_, err = e.svc.Start(ctx, other, e.actor, key)
	require.ErrorIs(t, err, ErrIdempotencyConflict)
	page, err := e.svc.ListEntries(ctx, sid, 0, 100)
	require.NoError(t, err)
	require.Len(t, page.Entries, 2)
	require.False(t, page.HasMore)
	for _, description := range []*string{nil, new(string)} {
		s, err := e.svc.Start(ctx, e.task(t, description), e.actor, uuid.NewString())
		require.NoError(t, err)
		require.Equal(t, description, s.Source.Description)
		if description == nil {
			require.Nil(t, s.Source.DescriptionSHA256)
		} else {
			require.NotNil(t, s.Source.DescriptionSHA256)
		}
	}
}
func TestIntegration_AnalyticsConcurrentStartKeyAcrossTasks(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	key := uuid.NewString()
	start := make(chan struct{})
	results := make(chan error, 2)
	tasks := []uuid.UUID{e.task(t, nil), e.task(t, nil)}
	for _, task := range tasks {
		go func(taskID uuid.UUID) {
			<-start
			_, err := e.svc.Start(ctx, taskID, e.actor, key)
			results <- err
		}(task)
	}
	close(start)
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	require.NoError(t, first)
	require.ErrorIs(t, second, ErrIdempotencyConflict)
	var count int
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_session WHERE task_id IN ($1,$2)`, tasks[0], tasks[1]).Scan(&count))
	require.Equal(t, 1, count)
}

func TestIntegration_AnalyticsFeatureDisableAndReceipts(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	task := e.task(t, nil)
	startKey := uuid.NewString()
	s, err := e.svc.Start(ctx, task, e.actor, startKey)
	require.NoError(t, err)
	sid := mustID(t, s.ID)
	req := InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: "exact saved input"}
	saved, err := e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.NoError(t, err)
	e.cfg.OpenSpecAnalyticsEnabled = false
	replay, err := e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.NoError(t, err)
	require.Equal(t, saved, replay)
	_, err = e.svc.Start(ctx, task, e.actor, startKey)
	require.NoError(t, err)
	_, err = e.svc.Start(ctx, e.task(t, nil), e.actor, uuid.NewString())
	require.ErrorIs(t, err, ErrFeatureDisabled)
	_, err = e.svc.SubmitInput(ctx, sid, e.actor, InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: "new work"})
	require.ErrorIs(t, err, ErrFeatureDisabled)
	cancel := InputRequest{ClientOperationID: uuid.NewString(), Kind: "cancel"}
	first, err := e.svc.SubmitInput(ctx, sid, e.actor, cancel)
	require.NoError(t, err)
	second, err := e.svc.SubmitInput(ctx, sid, e.actor, cancel)
	require.NoError(t, err)
	require.Equal(t, first, second)
	snap, err := e.svc.GetSession(ctx, sid)
	require.NoError(t, err)
	require.NotNil(t, snap.PendingQuestions)
	e.cfg.OpenSpecAnalyticsEnabled = true
	e.cfg.BotAPIEnabled = false
	e.cfg.DayoffsEnabled = true
	flags, err := e.svc.Features(ctx)
	require.NoError(t, err)
	require.False(t, flags.OpenSpecAnalytics)
	require.True(t, flags.Dayoffs)
	e.cfg.BotAPIEnabled = true
	_, err = e.pool.Exec(ctx, `UPDATE users SET status='blocked' WHERE id=$1`, e.bot)
	require.NoError(t, err)
	flags, err = e.svc.Features(ctx)
	require.NoError(t, err)
	require.False(t, flags.OpenSpecAnalytics)
}
func TestIntegration_AnalyticsAnswersAreImmutableAndAliasRetries(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	s, err := e.svc.Start(ctx, e.task(t, nil), e.actor, uuid.NewString())
	require.NoError(t, err)
	sid := mustID(t, s.ID)
	var initiating string
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT id::text FROM analytics_input WHERE session_id=$1`, sid).Scan(&initiating))
	qid := uuid.NewString()
	items := []QuestionItem{{Question: "Choose", Header: "Choice", Options: []Option{{Label: "Blue", Description: "Blue"}}, AllowCustom: true}}
	raw, _ := json.Marshal(items)
	_, err = e.pool.Exec(ctx, `INSERT INTO analytics_question(id,session_id,input_id,runtime_question_id,runtime_session_id,phase,items,status,revision) VALUES($1,$2,$3,'que_native','ses_native','exploring',$4,'pending',1)`, qid, sid, initiating, raw)
	require.NoError(t, err)
	rev := Sequence(1)
	req := InputRequest{ClientOperationID: uuid.NewString(), Kind: "answer", QuestionID: &qid, QuestionRevision: &rev, Answers: [][]string{{"  синий\n"}}}
	first, err := e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.NoError(t, err)
	require.Equal(t, &rev, first.Input.QuestionRevision)
	require.Nil(t, first.Input.ExecutionOutcome)
	snapshot, err := e.svc.GetSession(ctx, sid)
	require.NoError(t, err)
	require.Len(t, snapshot.PendingQuestions, 1)
	require.Equal(t, "submitted", snapshot.PendingQuestions[0].Status)
	require.Equal(t, Sequence(2), snapshot.PendingQuestions[0].Revision)
	_, err = e.pool.Exec(ctx, `UPDATE analytics_input SET delivery_outcome='accepted' WHERE id=$1`, first.Input.ID)
	require.NoError(t, err)
	req.ClientOperationID = uuid.NewString()
	alias, err := e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.NoError(t, err)
	require.Equal(t, first, alias)
	req.ClientOperationID = uuid.NewString()
	req.Answers = [][]string{{"different"}}
	_, err = e.svc.SubmitInput(ctx, sid, e.actor, req)
	require.ErrorIs(t, err, ErrQuestionConflict)
	var conflict *QuestionConflict
	require.ErrorAs(t, err, &conflict)
	require.Equal(t, "submitted", conflict.Question.Status)
	var count int
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_input WHERE session_id=$1 AND kind='answer'`, sid).Scan(&count))
	require.Equal(t, 1, count)
	// A command remains a message while a question is submitted.
	_, err = e.svc.SubmitInput(ctx, sid, e.actor, InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: "/opsx-propose now"})
	require.NoError(t, err)
}

func TestIntegration_AnalyticsHTTPTransport(t *testing.T) {
	e := setupAnalytics(t)
	h := NewHandler(e.svc, nil)
	h.verify = func(_ context.Context, token string) (auth.Principal, error) {
		if token != "human-token" {
			return auth.Principal{}, errors.New("invalid")
		}
		return auth.Principal{UserID: e.actor, Role: "member"}, nil
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	mux.Handle("/api/tasks/", h)
	task := e.task(t, nil)
	request := func(method, path, body string) (int, []byte) {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer human-token")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w.Code, w.Body.Bytes()
	}
	code, body := request("GET", "/api/features", "")
	require.Equal(t, 200, code)
	var flags map[string]any
	require.NoError(t, json.Unmarshal(body, &flags))
	require.Subset(t, flags, map[string]any{
		"openspec_analytics":    true,
		"analytics_api_version": float64(1),
		"dayoffs":               false,
	})
	code, body = request("GET", "/api/tasks/"+task.String()+"/analytics", "")
	require.Equal(t, 200, code)
	require.JSONEq(t, `{"session":null}`, string(body))
	code, body = request("POST", "/api/tasks/"+task.String()+"/analytics", `{"client_operation_id":"`+uuid.NewString()+`"}`)
	require.Equal(t, 200, code, string(body))
	var started struct {
		Session Session `json:"session"`
	}
	require.NoError(t, json.Unmarshal(body, &started))
	prefix := "/api/analytics/sessions/" + started.Session.ID
	code, body = request("GET", prefix, "")
	require.Equal(t, 200, code)
	var snapshot map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(body, &snapshot))
	require.Equal(t, "[]", string(snapshot["pending_questions"]))
	require.Equal(t, "null", string(snapshot["result"]))
	require.NotContains(t, snapshot, "lease_token")
	require.NotContains(t, snapshot, "last_service_seq")
	code, _ = request("GET", prefix+"/entries?after_seq=-1", "")
	require.Equal(t, 400, code)
	code, _ = request("POST", prefix+"/inputs", `{"client_operation_id":"`+uuid.NewString()+`","kind":"message","body":"valid","unknown":true}`)
	require.Equal(t, 400, code)
	code, body = request("POST", prefix+"/inputs", `{"client_operation_id":"`+uuid.NewString()+`","kind":"message","body":"  free text\n"}`)
	require.Equal(t, 200, code, string(body))
	var received InputReceipt
	require.NoError(t, json.Unmarshal(body, &received))
	require.Equal(t, "  free text\n", received.Input.Body)
	code, body = request("GET", prefix+"/entries?limit=1", "")
	require.Equal(t, 200, code)
	var page EntryPage
	require.NoError(t, json.Unmarshal(body, &page))
	require.True(t, page.HasMore)
	require.Equal(t, Sequence(1), page.NextSeq)
	e.cfg.OpenSpecAnalyticsEnabled = false
	code, body = request("POST", prefix+"/inputs", `{"client_operation_id":"`+uuid.NewString()+`","kind":"message","body":"fresh"}`)
	require.Equal(t, 403, code)
	require.Contains(t, string(body), "feature_disabled")
	code, _ = request("POST", prefix+"/inputs", `{"client_operation_id":"`+uuid.NewString()+`","kind":"cancel","body":""}`)
	require.Equal(t, 200, code)
}
