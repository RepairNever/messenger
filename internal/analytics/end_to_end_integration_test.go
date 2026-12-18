//go:build integration

package analytics_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"msgnr/internal/admin"
	"msgnr/internal/analytics"
	"msgnr/internal/auth"
	"msgnr/internal/botapi"
	"msgnr/internal/config"
	"msgnr/internal/events"
	"msgnr/internal/integrations"
	"msgnr/internal/tasks"
	"msgnr/internal/testdb"
)

type flowEnv struct {
	analytics            *analytics.Service
	t                    *testing.T
	pool                 *pgxpool.Pool
	cfg                  *config.Config
	server               *httptest.Server
	tasks                *tasks.Service
	human, bot           uuid.UUID
	authSvc              *auth.Service
	humanToken, botToken string
	template, status     uuid.UUID
}

func newFlow(t *testing.T) *flowEnv {
	t.Helper()
	return newFlowWithAttachments(t, nil)
}

func newFlowWithAttachments(t *testing.T, store tasks.Storage) *flowEnv {
	t.Helper()
	pool, _ := testdb.New(t)
	ctx := context.Background()
	log := zap.NewNop()
	e := &flowEnv{t: t, pool: pool, human: uuid.New(), bot: uuid.New(), botToken: "fixture-" + uuid.NewString()}
	password, err := auth.HashPassword("fixture-password")
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO users(id,email,password_hash,role) VALUES($1,'human@flow.invalid',$2,'member'),($3,'bot@flow.invalid','x','bot')`, e.human, password, e.bot)
	require.NoError(t, err)
	sum := sha256.Sum256([]byte(e.botToken))
	_, err = pool.Exec(ctx, `INSERT INTO integration_token(user_id,token_hash) VALUES($1,$2)`, e.bot, hex.EncodeToString(sum[:]))
	require.NoError(t, err)
	tokens := auth.NewTokenManager("fixture-signing-key-not-a-deployment-secret", time.Hour)
	authSvc := auth.NewService(tokens, auth.NewRefreshSessionRepo(pool), auth.NewUserRepo(pool), pool, time.Hour, log)
	e.authSvc = authSvc
	pair, _, err := authSvc.Login(ctx, "human@flow.invalid", "fixture-password", "fixture", "127.0.0.1")
	require.NoError(t, err)
	e.humanToken = pair.AccessToken
	e.cfg = &config.Config{BotAPIEnabled: true, OpenSpecAnalyticsEnabled: true, OpenSpecAnalyticsBotUserID: e.bot.String(), BotAPIRateLimitRPS: 10000, BotAPIRateLimitBurst: 100000, BotAPIEventsMaxLimit: 500, BotAPIMaxWaitSeconds: 30, BotAPIMaxConcurrentPolls: 2}
	svc := analytics.NewService(pool, e.cfg, log)
	e.analytics = svc
	handler := analytics.NewHandler(svc, authSvc)
	e.tasks = tasks.NewService(pool, store)
	taskHandler := tasks.NewHandler(e.tasks, authSvc, log, 50, 50, 200)
	taskHandler.SetAnalyticsHandler(handler)
	botSvc := botapi.NewService(pool, events.NewStore(pool), events.NewBus(log), nil, e.tasks, nil, nil, integrations.NewService(pool, e.tasks, nil, log), e.cfg, log)
	botSvc.SetAnalyticsService(svc)
	t.Cleanup(botSvc.Close)
	mux := http.NewServeMux()
	adminHandler := admin.NewHandler(admin.NewService(pool), authSvc, nil, log, e.cfg)
	adminHandler.SetAnalyticsService(svc)
	adminHandler.RegisterRoutes(mux)
	handler.RegisterRoutes(mux)
	taskHandler.RegisterRoutes(mux)
	botapi.NewHandler(botSvc, log).RegisterRoutes(mux)
	e.server = httptest.NewServer(mux)
	t.Cleanup(e.server.Close)
	template, err := e.tasks.CreateTemplate(ctx, tasks.CreateTemplateParams{Prefix: "FLOW", ActorID: e.human})
	require.NoError(t, err)
	e.template = template.ID
	status, err := e.tasks.CreateStatus(ctx, tasks.CreateStatusParams{Code: "open", Name: "Open", ActorID: e.human})
	require.NoError(t, err)
	e.status = status.ID
	return e
}
func (e *flowEnv) call(method, path, token, lease string, body any, status int, out any) {
	e.t.Helper()
	raw, err := json.Marshal(body)
	require.NoError(e.t, err)
	req, err := http.NewRequest(method, e.server.URL+path, bytes.NewReader(raw))
	require.NoError(e.t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Analytics-Lease", lease)
	response, err := e.server.Client().Do(req)
	require.NoError(e.t, err)
	defer response.Body.Close()
	var data json.RawMessage
	require.NoError(e.t, json.NewDecoder(response.Body).Decode(&data))
	require.Equal(e.t, status, response.StatusCode, string(data))
	if out != nil {
		require.NoError(e.t, json.Unmarshal(data, out))
	}
}
func (e *flowEnv) start() analytics.Session {
	e.t.Helper()
	description := "  Original task\n\nλ **verbatim**\n"
	task, err := e.tasks.CreateTask(context.Background(), tasks.CreateTaskParams{TemplateID: e.template, StatusID: e.status, Title: "Analyze", Description: &description, ActorID: e.human})
	require.NoError(e.t, err)
	req := map[string]string{"client_operation_id": uuid.NewString()}
	path := "/api/tasks/" + task.ID.String() + "/analytics"
	e.call("POST", path, e.humanToken, "", req, 200, nil) // reply deliberately discarded
	var response struct {
		Session analytics.Session `json:"session"`
	}
	e.call("POST", path, e.humanToken, "", req, 200, &response)
	require.Equal(e.t, description, *response.Session.Source.Description)
	var count int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM analytics_input WHERE session_id=$1 AND kind='start'`, response.Session.ID).Scan(&count))
	require.Equal(e.t, 1, count)
	return response.Session
}
func (e *flowEnv) input(session, kind, body string, question *analytics.Question, answers [][]string) analytics.InputReceipt {
	req := analytics.InputRequest{ClientOperationID: uuid.NewString(), Kind: kind, Body: body, Answers: answers}
	if question != nil {
		req.QuestionID = &question.ID
		req.QuestionRevision = &question.Revision
	}
	var receipt analytics.InputReceipt
	e.call("POST", "/api/analytics/sessions/"+session+"/inputs", e.humanToken, "", req, 200, &receipt)
	return receipt
}

type scriptedAgent struct {
	e              *flowEnv
	session, lease string
	seq            analytics.Sequence
}

func (e *flowEnv) claim(s analytics.Session, executable bool) *scriptedAgent {
	var grant analytics.Claim
	e.call("POST", "/api/bot/v1/analytics/sessions/"+s.ID+"/claim", e.botToken, "", analytics.ClaimRequest{WorkerID: "scripted-service", ClaimID: uuid.NewString()}, 200, &grant)
	require.Equal(e.t, executable, grant.CanExecute)
	var snap analytics.Snapshot
	e.call("GET", "/api/bot/v1/analytics/sessions/"+s.ID, e.botToken, "", nil, 200, &snap)
	return &scriptedAgent{e: e, session: s.ID, lease: grant.LeaseToken, seq: snap.LastServiceSeq}
}
func (a *scriptedAgent) path(endpoint string) string {
	return "/api/bot/v1/analytics/sessions/" + a.session + endpoint
}
func (a *scriptedAgent) inputs() []analytics.Input {
	var page analytics.InputPage
	a.e.call("GET", a.path("/inputs"), a.e.botToken, "", nil, 200, &page)
	return page.Inputs
}
func (a *scriptedAgent) ack(id, outcome string) {
	a.e.call("POST", a.path("/ack"), a.e.botToken, a.lease, analytics.AckRequest{AckID: uuid.NewString(), InputID: id, Outcome: outcome}, 200, nil)
}
func (a *scriptedAgent) update(kind string, input *string, data any) analytics.Entry {
	a.seq++
	raw, err := json.Marshal(data)
	require.NoError(a.e.t, err)
	req := analytics.Update{ID: uuid.NewString(), ServiceSeq: a.seq, Kind: kind, InputID: input, Data: raw}
	var response struct {
		Entry analytics.Entry `json:"entry"`
	}
	a.e.call("POST", a.path("/updates"), a.e.botToken, a.lease, req, 200, &response)
	return response.Entry
}
func (a *scriptedAgent) question(input, phase string) analytics.Question {
	data := analytics.QuestionUpdate{ID: uuid.NewString(), RuntimeQuestionID: uuid.NewString(), RuntimeSessionID: "native-session", Phase: phase, Items: []analytics.QuestionItem{{Question: "Which behavior?", Header: "Behavior", Options: []analytics.Option{{Label: "Keep", Description: "Retain current behavior"}}, AllowCustom: true}}}
	entry := a.update("question", &input, data)
	var q analytics.Question
	require.NoError(a.e.t, json.Unmarshal(entry.Data, &q))
	return q
}
func (a *scriptedAgent) resolved(id, outcome string) {
	a.update("input_resolved", &id, analytics.Outcome{Outcome: outcome})
}
func (a *scriptedAgent) phase(value string, busy bool, resume *string) {
	a.update("phase", nil, analytics.Phase{Phase: value, Busy: busy, ResumePhase: resume})
}
func (a *scriptedAgent) release() {
	a.e.call("POST", a.path("/release"), a.e.botToken, a.lease, nil, 200, nil)
}
func (a *scriptedAgent) answer(q analytics.Question, value string) analytics.InputReceipt {
	answer := a.e.input(a.session, "answer", "", &q, [][]string{{value}})
	a.ack(answer.Input.ID, "accepted")
	a.update("question_resolved", nil, analytics.QuestionResolved{QuestionID: q.ID, ExpectedRevision: q.Revision + 1, Status: "answered", AnswerInputID: &answer.Input.ID})
	a.resolved(answer.Input.ID, "completed")
	return answer
}

func TestHumanSnapshotReportsAnalyticsWorkerLease(t *testing.T) {
	e := newFlow(t)
	session := e.start()
	url := "/api/analytics/sessions/" + session.ID
	freshness := func() int64 {
		t.Helper()
		var snapshot struct {
			Remaining *int64 `json:"worker_lease_remaining_ms"`
		}
		e.call("GET", url, e.humanToken, "", nil, 200, &snapshot)
		require.NotNil(t, snapshot.Remaining)
		return *snapshot.Remaining
	}
	require.Zero(t, freshness(), "queued before claim")
	agent := e.claim(session, true)
	require.InDelta(t, 60_000, freshness(), 2_000)
	var botSnapshot map[string]json.RawMessage
	e.call("GET", agent.path(""), e.botToken, "", nil, 200, &botSnapshot)
	require.NotContains(t, botSnapshot, "worker_lease_remaining_ms")
	_, err := e.pool.Exec(context.Background(), "UPDATE analytics_session SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", session.ID)
	require.NoError(t, err)
	require.Zero(t, freshness(), "expired worker")
}

func TestEndToEndAnalyticsConversation(t *testing.T) {
	e := newFlow(t)
	s := e.start()
	a := e.claim(s, true)
	initial := a.inputs()[0]
	a.ack(initial.ID, "accepted")
	q := a.question(initial.ID, "exploring")
	a.answer(q, " Custom λ\nvalue ")
	text := e.input(s.ID, "message", "  Keep all retries visible\n", nil, nil)
	a.ack(text.Input.ID, "accepted")
	a.resolved(text.Input.ID, "completed")
	command := e.input(s.ID, "message", "/opsx-propose improve-retries", nil, nil)
	require.Equal(t, "/opsx-propose improve-retries", command.Input.Body)
	var before analytics.Snapshot
	e.call("GET", a.path(""), e.botToken, "", nil, 200, &before)
	require.Nil(t, before.Session.Readiness)
	a.ack(command.Input.ID, "accepted")
	a.phase("proposing", true, nil)
	proposalQuestion := a.question(command.Input.ID, "proposing")
	a.answer(proposalQuestion, "Keep")
	a.phase("publishing", true, nil)
	// The remote result was confirmed just before the feature was disabled.
	e.cfg.OpenSpecAnalyticsEnabled = false
	var renewal analytics.Lease
	e.call("POST", a.path("/lease"), e.botToken, a.lease, map[string]string{"worker_id": "scripted-service"}, 200, &renewal)
	require.False(t, renewal.CanExecute)
	result := analytics.Result{InputID: command.Input.ID, ChangeName: "improve-retries", ArtifactPaths: []string{"openspec/changes/improve-retries/proposal.md"}, CommitSHA: "0123456789abcdef0123456789abcdef01234567", CommitURL: "https://gitlab.test/specs/-/commit/0123456789abcdef0123456789abcdef01234567", RemoteBranch: "master", PublishedAt: time.Now().UTC()}
	a.seq++
	data, _ := json.Marshal(result)
	update := analytics.Update{ID: uuid.NewString(), ServiceSeq: a.seq, InputID: &command.Input.ID, Kind: "result", Data: data}
	e.call("POST", a.path("/updates"), e.botToken, a.lease, update, 200, nil) // dropped success reply
	var replay struct {
		Entry analytics.Entry `json:"entry"`
	}
	e.call("POST", a.path("/updates"), e.botToken, a.lease, update, 200, &replay)
	require.Equal(t, "result", replay.Entry.Kind)
	var count int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM analytics_entry WHERE session_id=$1 AND kind='result'`, s.ID).Scan(&count))
	require.Equal(t, 1, count)
	a.resolved(initial.ID, "completed")
	a.resolved(command.Input.ID, "completed")
	a.phase("completed", false, nil)
	a.release()
	var snap analytics.Snapshot
	e.call("GET", "/api/analytics/sessions/"+s.ID, e.humanToken, "", nil, 200, &snap)
	require.Equal(t, result.CommitSHA, snap.Result.CommitSHA)
	// Authenticated retries still obey token revocation, even when a receipt exists.
	_, err := e.pool.Exec(context.Background(), `UPDATE integration_token SET revoked_at=now() WHERE user_id=$1`, e.bot)
	require.NoError(t, err)
	e.call("POST", a.path("/updates"), e.botToken, a.lease, update, 401, nil)
	var page analytics.EntryPage
	after := "0"
	last := analytics.Sequence(0)
	total := 0
	for {
		e.call("GET", "/api/analytics/sessions/"+s.ID+"/entries?limit=2&after_seq="+after, e.humanToken, "", nil, 200, &page)
		for _, entry := range page.Entries {
			require.Greater(t, entry.EntrySeq, last)
			last = entry.EntrySeq
			total++
		}
		if !page.HasMore {
			break
		}
		after = strconv.FormatInt(int64(page.NextSeq), 10)
	}
	require.Greater(t, total, 20)
}

func TestEndToEndAnalyticsUpdateReplacesLatestPublication(t *testing.T) {
	e := newFlow(t)
	s := e.start()
	a := e.claim(s, true)
	initial := a.inputs()[0]
	a.ack(initial.ID, "accepted")
	a.resolved(initial.ID, "completed")

	var publications []analytics.Result
	for _, step := range []struct{ command, sha string }{
		{"/opsx-propose", "1111111111111111111111111111111111111111"},
		{"/opsx-update", "2222222222222222222222222222222222222222"},
	} {
		message := e.input(s.ID, "message", step.command, nil, nil)
		if len(publications) > 0 {
			a = e.claim(s, true)
			var before analytics.Snapshot
			e.call("GET", a.path(""), e.botToken, "", nil, 200, &before)
			require.Equal(t, publications[0].CommitSHA, before.Result.CommitSHA)
		}
		a.ack(message.Input.ID, "accepted")
		a.phase("publishing", true, nil)
		result := analytics.Result{
			InputID: message.Input.ID, ChangeName: "improve-retries",
			ArtifactPaths: []string{"openspec/changes/improve-retries/proposal.md"},
			CommitSHA:     step.sha, CommitURL: "https://gitlab.test/specs/-/commit/" + step.sha,
			RemoteBranch: "master", PublishedAt: time.Now().UTC(),
		}
		a.update("result", &message.Input.ID, result)
		a.resolved(message.Input.ID, "completed")
		a.phase("completed", false, nil)
		a.release()
		publications = append(publications, result)
	}

	var snapshot analytics.Snapshot
	humanPath := "/api/analytics/sessions/" + s.ID
	e.call("GET", humanPath, e.humanToken, "", nil, 200, &snapshot)
	require.Equal(t, publications[1], *snapshot.Result)
	var history analytics.EntryPage
	e.call("GET", humanPath+"/entries", e.humanToken, "", nil, 200, &history)
	var results []analytics.Result
	for _, entry := range history.Entries {
		if entry.Kind == "result" {
			var result analytics.Result
			require.NoError(t, json.Unmarshal(entry.Data, &result))
			results = append(results, result)
		}
	}
	require.Equal(t, publications, results)
}

func TestEndToEndAnalyticsQueuedAndWaitingCancellation(t *testing.T) {
	e := newFlow(t)
	queued := e.start()
	waiting := e.start()
	parallel := e.start()
	waitAgent := e.claim(waiting, true)
	start := waitAgent.inputs()[0]
	waitAgent.ack(start.ID, "accepted")
	question := waitAgent.question(start.ID, "exploring")
	exploring := "exploring"
	waitAgent.phase("awaiting_input", false, &exploring)
	other := e.claim(parallel, true)
	otherStart := other.inputs()[0]
	other.ack(otherStart.ID, "accepted")
	other.phase("exploring", true, nil)
	cancelQueued := e.input(queued.ID, "cancel", "", nil, nil)
	e.cfg.OpenSpecAnalyticsEnabled = false
	queuedAgent := e.claim(queued, false)
	queuedStart := queuedAgent.inputs()[0]
	queuedAgent.ack(queuedStart.ID, "superseded")
	queuedAgent.resolved(queuedStart.ID, "cancelled")
	queuedAgent.ack(cancelQueued.Input.ID, "accepted")
	queuedAgent.resolved(cancelQueued.Input.ID, "completed")
	queuedAgent.phase("cancelled", false, nil)
	queuedAgent.release()
	e.cfg.OpenSpecAnalyticsEnabled = true
	cancelWaiting := e.input(waiting.ID, "cancel", "", nil, nil)
	waitAgent.ack(cancelWaiting.Input.ID, "accepted")
	waitAgent.update("question_resolved", nil, analytics.QuestionResolved{QuestionID: question.ID, ExpectedRevision: question.Revision, Status: "cancelled"})
	waitAgent.resolved(start.ID, "cancelled")
	waitAgent.resolved(cancelWaiting.Input.ID, "completed")
	waitAgent.phase("cancelled", false, nil)
	waitAgent.release()
	other.update("progress", nil, struct{}{})
	other.resolved(otherStart.ID, "completed")
	other.phase("completed", false, nil)
	other.release()
	continuation := e.input(waiting.ID, "message", "Continue with a different scope", nil, nil)
	resumed := e.claim(waiting, true)
	inputs := resumed.inputs()
	require.Equal(t, continuation.Input.ID, inputs[len(inputs)-1].ID)
	require.Equal(t, "accepted", *inputs[0].DeliveryOutcome)
	require.Equal(t, "cancelled", *inputs[0].ExecutionOutcome)
	var epoch int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT lease_epoch FROM analytics_session WHERE id=$1`, waiting.ID).Scan(&epoch))
	require.Equal(t, 2, epoch)
	var snapshot analytics.Snapshot
	e.call("GET", resumed.path(""), e.botToken, "", nil, 200, &snapshot)
	require.Empty(t, snapshot.PendingQuestions)
	// Durable discovery still sees continuation after workspace-event retention loss.
	_, err := e.pool.Exec(context.Background(), `DELETE FROM workspace_events`)
	require.NoError(t, err)
	var pending analytics.SessionPage
	e.call("GET", "/api/bot/v1/analytics/sessions?pending=true", e.botToken, "", nil, 200, &pending)
	require.Len(t, pending.Sessions, 1, fmt.Sprint(pending))
	require.Equal(t, waiting.ID, pending.Sessions[0].ID)
}
