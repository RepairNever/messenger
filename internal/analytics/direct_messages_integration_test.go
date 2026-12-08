//go:build integration

package analytics

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"msgnr/internal/chat"
)

type dmRecorder struct {
	mu     sync.Mutex
	events []chat.DirectDelivery
}

func (r *dmRecorder) SendChatDirectServerEvents(events []chat.DirectDelivery) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, events...)
}

func TestIntegration_AnalyticsStarterDirectMessages(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	session, lease, start := analyticsClaim(t, e)
	snapshot, err := e.svc.q.AnalyticsSession(ctx, session)
	require.NoError(t, err)
	other := uuid.New()
	_, err = e.pool.Exec(ctx, `INSERT INTO users(id,email,password_hash,display_name,role) VALUES($1,'participant@example.invalid','x','Participant','member')`, other)
	require.NoError(t, err)
	var seq Sequence
	appendUpdate := func(kind, input string, data any) Entry {
		t.Helper()
		seq++
		req := updateRequest(seq, kind, input, data)
		entry, err := e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, req)
		require.NoError(t, err)
		replay, err := e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, req)
		require.NoError(t, err)
		require.Equal(t, entry.ID, replay.ID)
		return entry
	}
	prompt := func(body string) string {
		t.Helper()
		r, err := e.svc.SubmitInput(ctx, session, other, InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: body})
		require.NoError(t, err)
		return r.Input.ID
	}

	appendUpdate("phase", start, Phase{Phase: "exploring", Busy: true})
	appendUpdate("assistant", start, struct{}{})
	question := QuestionUpdate{ID: uuid.NewString(), RuntimeQuestionID: "q1", RuntimeSessionID: "kilo", Phase: "exploring", Items: []QuestionItem{{Question: "Which branch?", AllowCustom: true, Options: []Option{}}}}
	appendUpdate("question", start, question)
	revision := Sequence(1)
	question.ExpectedRevision, question.RuntimeQuestionID = &revision, "rebound"
	appendUpdate("question", start, question)
	revision = 2
	answer, err := e.svc.SubmitInput(ctx, session, other, InputRequest{ClientOperationID: uuid.NewString(), Kind: "answer", QuestionID: &question.ID, QuestionRevision: &revision, Answers: [][]string{{"master"}}})
	require.NoError(t, err)
	appendUpdate("question_resolved", start, QuestionResolved{QuestionID: question.ID, ExpectedRevision: 3, Status: "answered", AnswerInputID: &answer.Input.ID})
	appendUpdate("input_resolved", answer.Input.ID, Outcome{Outcome: "completed"})
	appendUpdate("input_resolved", start, Outcome{Outcome: "completed"})
	appendUpdate("input_resolved", start, Outcome{Outcome: "completed"})
	follow := prompt("Investigate another case")
	appendUpdate("input_resolved", follow, Outcome{Outcome: "completed"})

	var publishedInput string
	for _, command := range []string{"/openspec-propose", "/openspec-update-change"} {
		input := prompt(command)
		publishedInput = input
		appendUpdate("phase", input, Phase{Phase: "publishing", Busy: true})
		result := Result{InputID: input, ChangeName: "example", ArtifactPaths: []string{"changes/example/proposal.md"}, CommitSHA: strings.Repeat("a", 40), CommitURL: "https://gitlab.example/spec/-/commit/" + strings.Repeat("a", 40), RemoteBranch: "master", PublishedAt: time.Now().UTC()}
		appendUpdate("result", input, result)
		appendUpdate("result", input, result)
		// A reconciled result is authoritative even after the recorded phase changes.
		if command == "/openspec-update-change" {
			appendUpdate("phase", input, Phase{Phase: "validating", Busy: true})
		}
		appendUpdate("input_resolved", input, Outcome{Outcome: "completed"})
	}
	rejected := prompt("stop")
	appendUpdate("input_resolved", rejected, Outcome{Outcome: "cancelled"})
	appendUpdate("error", "", Error{Code: "prepare_failed", Retryable: true})
	// A blocker discovered after publication must still notify. A retry with a fresh
	// update ID points at the same terminal incident even if its input differs.
	blocker := appendUpdate("error", publishedInput, Error{Code: WorkspaceResetRequiredCode})
	repeated := appendUpdate("error", "", Error{Code: WorkspaceResetRequiredCode})
	require.Equal(t, blocker.ID, repeated.ID)
	// The first attempt sends the message, then loses its acknowledgement before restart.
	messages := chat.NewService(e.pool, e.svc.events)
	job, err := e.svc.q.AnalyticsClaimDM(ctx, e.bot)
	require.NoError(t, err)
	require.Equal(t, "question", job.Kind)
	require.Equal(t, []uuid.UUID{e.actor}, job.RecipientIds)
	require.Equal(t, e.bot, job.BotID)
	recorder := &dmRecorder{}
	require.NoError(t, deliverDirectMessage(ctx, messages, recorder, job))
	require.NotEmpty(t, recorder.events)
	_, err = e.svc.q.AnalyticsClaimDM(ctx, e.bot)
	require.ErrorIs(t, err, pgx.ErrNoRows, "later notifications must wait for the first claim")
	_, err = e.pool.Exec(ctx, `UPDATE analytics_dm_outbox SET available_at=now() WHERE entry_id=$1`, job.EntryID)
	require.NoError(t, err)
	restarted := NewService(e.pool, e.cfg, e.svc.log)
	run, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); restarted.RunDirectMessages(run, messages, recorder) }()
	t.Cleanup(func() { cancel(); <-done })
	require.Eventually(t, func() bool {
		var remaining int
		err := e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_dm_outbox`).Scan(&remaining)
		return err == nil && remaining == 0
	}, 10*time.Second, 20*time.Millisecond)
	rows, err := e.pool.Query(ctx, `SELECT m.body,m.sender_id,m.channel_id,me.kind,me.target_id,me.label,me.href,me.start_offset,me.end_offset FROM messages m JOIN message_entities me ON me.message_id=m.id ORDER BY m.channel_seq`)
	require.NoError(t, err)
	defer rows.Close()
	var bodies []string
	var channel uuid.UUID
	for rows.Next() {
		var body, kind, label, href string
		var sender, target, dm uuid.UUID
		var from, to int
		require.NoError(t, rows.Scan(&body, &sender, &dm, &kind, &target, &label, &href, &from, &to))
		require.Equal(t, e.bot, sender)
		require.Equal(t, snapshot.TaskID, target)
		require.Equal(t, "task", kind)
		require.Equal(t, "ANA-1", label)
		require.Equal(t, "/tasks/ana-1", href)
		require.Equal(t, label, body[from:to])
		if channel == uuid.Nil {
			channel = dm
		}
		require.Equal(t, channel, dm)
		bodies = append(bodies, body)
	}
	require.NoError(t, rows.Err())
	require.Equal(t, []string{
		"ANA-1 — The analytics agent needs your answer.",
		"ANA-1 — The analytics agent finished the prompt.",
		"ANA-1 — The analytics agent finished the prompt.",
		"ANA-1 — The analytics agent published the OpenSpec change.",
		"ANA-1 — The analytics agent published the OpenSpec change.",
		"ANA-1 — Analytics stopped because its workspace projects changed or a checkout is missing. Open the Analytic tab and choose Reset analytics to start again.",
	}, bodies)
	var members []uuid.UUID
	err = e.pool.QueryRow(ctx, `SELECT array_agg(user_id) FROM channel_members WHERE channel_id=$1`, channel).Scan(&members)
	require.NoError(t, err)
	require.ElementsMatch(t, []uuid.UUID{e.bot, e.actor}, members)
}

func TestIntegration_AnalyticsResetDropsPendingDM(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	session, lease, input := analyticsClaimForTask(t, e, e.task(t, nil), newDMStarter(t, e))
	row, err := e.svc.q.AnalyticsSession(ctx, session)
	require.NoError(t, err)
	_, err = e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, updateRequest(1, "phase", input, Phase{Phase: "exploring", Busy: true}))
	require.NoError(t, err)
	_, err = e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, updateRequest(2, "input_resolved", input, Outcome{Outcome: "completed"}))
	require.NoError(t, err)
	_, err = e.svc.RequestReset(ctx, row.TaskID, session, e.actor)
	require.NoError(t, err)
	_, err = e.svc.q.AnalyticsClaimDM(ctx, e.bot)
	require.ErrorIs(t, err, pgx.ErrNoRows)
	_, err = e.svc.CompleteReset(ctx, session, e.bot, lease.LeaseToken)
	require.NoError(t, err)
	var remaining int
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_dm_outbox`).Scan(&remaining))
	require.Zero(t, remaining)
}

func TestIntegration_AnalyticsWorkspaceResetFencesNewInputs(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	session, lease, start := analyticsClaim(t, e)
	taskID := uuid.MustParse(lease.Session.TaskID)
	question := QuestionUpdate{ID: uuid.NewString(), RuntimeQuestionID: "q1", RuntimeSessionID: "kilo", Phase: "exploring", Items: []QuestionItem{{Question: "Which branch?", AllowCustom: true, Options: []Option{}}}}
	_, err := e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, updateRequest(1, "question", start, question))
	require.NoError(t, err)
	previous := InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: "Check the API"}
	first, err := e.svc.SubmitInput(ctx, session, e.actor, previous)
	require.NoError(t, err)
	_, err = e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, updateRequest(2, "error", "", Error{Code: WorkspaceResetRequiredCode}))
	require.NoError(t, err)

	// A late answer from an open browser must still direct the user to Reset
	// after the worker closes the question.
	_, err = e.svc.AppendUpdate(ctx, session, e.bot, lease.LeaseToken, updateRequest(3, "question_resolved", start, QuestionResolved{
		QuestionID: question.ID, ExpectedRevision: 1, Status: "cancelled",
	}))
	require.NoError(t, err)
	restarted := NewService(e.pool, e.cfg, e.svc.log)
	snapshot, err := restarted.GetSession(ctx, session)
	require.NoError(t, err)
	require.True(t, snapshot.WorkspaceResetRequired)
	replay, err := restarted.SubmitInput(ctx, session, e.actor, previous)
	require.NoError(t, err)
	require.Equal(t, first, replay)
	revision := Sequence(1)
	for _, req := range []InputRequest{
		{Kind: "answer", QuestionID: &question.ID, QuestionRevision: &revision, Answers: [][]string{{"master"}}},
		{Kind: "message", Body: "Continue"},
		{Kind: "cancel"},
	} {
		req.ClientOperationID = uuid.NewString()
		_, err := restarted.SubmitInput(ctx, session, e.actor, req)
		require.ErrorIs(t, err, ErrWorkspaceResetRequired)
	}
	_, err = e.pool.Exec(ctx, "UPDATE users SET role='admin' WHERE id=$1", e.actor)
	require.NoError(t, err)
	_, err = restarted.AdminOperate(ctx, e.actor, AdminRequest{OperationID: uuid.New(), Kind: "stop", TaskID: &taskID, AnalysisID: &session})
	require.ErrorIs(t, err, ErrWorkspaceResetRequired)
	_, err = restarted.RequestReset(ctx, taskID, session, e.actor)
	require.NoError(t, err)
	_, err = restarted.CompleteReset(ctx, session, e.bot, lease.LeaseToken)
	require.NoError(t, err)
	fresh, err := restarted.Start(ctx, taskID, e.actor, uuid.NewString())
	require.NoError(t, err)
	freshID := uuid.MustParse(fresh.ID)
	snapshot, err = restarted.GetSession(ctx, freshID)
	require.NoError(t, err)
	require.False(t, snapshot.WorkspaceResetRequired)
	_, err = restarted.SubmitInput(ctx, freshID, e.actor, InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: "Continue"})
	require.NoError(t, err)
}
