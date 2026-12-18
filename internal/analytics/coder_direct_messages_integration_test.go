//go:build integration

package analytics

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"msgnr/internal/chat"
)

type coderDMFixture struct {
	*testEnvironment
	target PoolTarget
	run    CoderRun
}

func newCoderDMFixture(t *testing.T, e *testEnvironment, starter uuid.UUID) *coderDMFixture {
	t.Helper()
	ctx := t.Context()
	target := PoolTarget{PoolID: uuid.New()}
	epoch, err := e.svc.RegisterPool(ctx, e.bot, PoolRegistration{PoolID: target.PoolID, Incarnation: 1})
	require.NoError(t, err)
	target.Epoch = epoch.Epoch
	_, err = e.svc.ExchangePool(ctx, e.bot, PoolReport{PoolTarget: target, Sequence: 1, Snapshot: &PoolSnapshot{Slots: []PoolSlot{}, Queue: []PoolQueueEntry{}, Resets: []PoolReset{}}})
	require.NoError(t, err)
	require.NoError(t, e.svc.ReportCoderCatalog(ctx, e.bot, target, CoderCatalog{Available: true, Changes: []string{"add-alert"}}))
	run, err := e.svc.StartCoder(ctx, e.task(t, nil), starter, CoderStart{OperationID: uuid.New(), ChangeName: "add-alert", Branch: "feature/ana-1-add-alert"})
	require.NoError(t, err)
	return &coderDMFixture{testEnvironment: e, run: run, target: target}
}

func (f *coderDMFixture) update(t *testing.T, phase string, entries ...CoderEntry) {
	t.Helper()
	for i := range entries {
		entries[i].TurnID = f.run.TurnID
	}
	u := CoderUpdate{OperationID: uuid.New(), TurnID: f.run.TurnID, Phase: phase, Entries: entries}
	require.NoError(t, f.svc.ApplyCoderUpdate(t.Context(), f.bot, f.run.ID, f.target, u))
}

func (f *coderDMFixture) pendingDMs(t *testing.T) int {
	t.Helper()
	var count int
	require.NoError(t, f.pool.QueryRow(t.Context(), "SELECT count(*) FROM coder_dm_outbox WHERE run_id=$1", f.run.ID).Scan(&count))
	return count
}

func TestIntegration_CoderStarterDirectMessages(t *testing.T) {
	e := setupAnalytics(t)
	f := newCoderDMFixture(t, e, e.actor)
	ctx := t.Context()
	other := uuid.New()
	_, err := f.pool.Exec(ctx, "INSERT INTO users(id,email,password_hash,role) VALUES($1,'other@example.invalid','x','member')", other)
	require.NoError(t, err)
	f.update(t, "preparing")
	f.update(t, "working")

	question := CoderEntry{Key: "kilo/q1", Kind: "question", QuestionID: "q1", Status: "pending", Questions: []CoderQuestionItem{{Question: "Which target?", Options: []Option{{Label: "backend"}}}}}
	// If a later entry rejects the batch, the earlier question and its DM roll back together.
	rejected := question
	rejected.TurnID = f.run.TurnID
	err = f.svc.ApplyCoderUpdate(ctx, f.bot, f.run.ID, f.target, CoderUpdate{
		OperationID: uuid.New(), TurnID: f.run.TurnID, Entries: []CoderEntry{rejected, {}},
	})
	require.ErrorIs(t, err, ErrBadRequest)
	require.Zero(t, f.pendingDMs(t))
	f.update(t, "", question)
	f.update(t, "waiting", question)
	updated := question
	updated.Questions = []CoderQuestionItem{{Question: "Which target should we use?", Options: []Option{{Label: "backend"}}}}
	f.update(t, "", updated)
	_, err = f.svc.SubmitCoder(ctx, f.run.TaskID, other, CoderSubmit{OperationID: uuid.New(), RunID: f.run.ID, TurnID: f.run.TurnID, Kind: "answer", QuestionID: "q1", Answers: [][]string{{"backend"}}})
	require.NoError(t, err)
	question.Status = "answered"
	f.update(t, "working", question)
	question.Key, question.QuestionID, question.Status = "kilo/q2", "q2", "pending"
	question.Questions = []CoderQuestionItem{{Question: "Which release?"}}
	f.update(t, "waiting")
	f.update(t, "", question)
	f.update(t, "", question)
	_, err = f.svc.SubmitCoder(ctx, f.run.TaskID, other, CoderSubmit{OperationID: uuid.New(), RunID: f.run.ID, TurnID: f.run.TurnID, Kind: "pause"})
	require.NoError(t, err)
	require.Equal(t, 2, f.pendingDMs(t), "pausing and waiting alone must be silent")
	f.update(t, "paused")
	f.update(t, "paused")

	// A late acknowledgement may be lost even though Chat committed the first DM.
	messages := chat.NewService(f.pool, f.svc.events)
	recorder := &dmRecorder{}
	first, err := f.svc.q.CoderClaimDM(ctx, f.bot)
	require.NoError(t, err)
	require.Equal(t, []uuid.UUID{f.actor}, first.RecipientIds)
	require.NoError(t, deliverCoderDirectMessage(ctx, messages, recorder, first))
	_, err = f.svc.q.CoderClaimDM(ctx, f.bot)
	require.ErrorIs(t, err, pgx.ErrNoRows)
	_, err = f.pool.Exec(ctx, "UPDATE coder_dm_outbox SET available_at=now() WHERE id=$1", first.ID)
	require.NoError(t, err)

	resume := func() {
		t.Helper()
		r, err := f.svc.SubmitCoder(ctx, f.run.TaskID, other, CoderSubmit{OperationID: uuid.New(), RunID: f.run.ID, Kind: "prompt", Body: "Continue"})
		require.NoError(t, err)
		inputs, err := f.svc.CoderInputs(ctx, f.bot, r.ID, f.target, r.InputSeq-1)
		require.NoError(t, err)
		require.Len(t, inputs, 1)
		f.run.TurnID = inputs[0].TurnID
		f.update(t, "working")
	}
	resume()
	autoPause := CoderEntry{Key: "turn/" + f.run.TurnID + "/paused", Kind: "activity", Status: "paused", Title: "Some checklist items need a decision."}
	f.update(t, "paused", autoPause)
	f.update(t, "paused", autoPause)
	resume()
	f.update(t, "publishing")
	p := CoderPublication{ID: uuid.New(), RunID: f.run.ID, TaskID: f.run.TaskID, ChangeName: f.run.ChangeName, VerifiedAt: time.Now().UTC(),
		Repositories: []CoderRepository{{Name: "openspec", Role: "openspec", ProjectURL: "https://gitlab.example/team/openspec", Branch: f.run.Branch, BaseSHA: strings.Repeat("1", 40), CommitSHA: strings.Repeat("2", 40)}}}
	published := CoderUpdate{OperationID: uuid.New(), TurnID: f.run.TurnID, Phase: "finalizing", Publication: &p}
	require.NoError(t, f.svc.ApplyCoderUpdate(ctx, f.bot, f.run.ID, f.target, published))
	require.Equal(t, 4, f.pendingDMs(t), "publishing and finalizing precede slot release")
	f.update(t, "completed")
	f.update(t, "completed")
	require.Equal(t, 5, f.pendingDMs(t))

	restarted := NewService(f.pool, f.cfg, f.svc.log)
	drain, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); restarted.RunDirectMessages(drain, messages, recorder) }()
	t.Cleanup(func() { cancel(); <-done })
	require.Eventually(t, func() bool {
		var count int
		return f.pool.QueryRow(ctx, "SELECT count(*) FROM coder_dm_outbox").Scan(&count) == nil && count == 0
	}, 10*time.Second, 20*time.Millisecond)

	rows, err := f.pool.Query(ctx, "SELECT m.body,m.channel_id,m.sender_id,e.target_id,e.label,e.href FROM messages m JOIN message_entities e ON e.message_id=m.id AND e.kind='task' ORDER BY m.channel_seq")
	require.NoError(t, err)
	defer rows.Close()
	var bodies []string
	var channel uuid.UUID
	for rows.Next() {
		var sender, task, dm uuid.UUID
		var body, label, href string
		require.NoError(t, rows.Scan(&body, &dm, &sender, &task, &label, &href))
		require.Equal(t, f.bot, sender)
		require.Equal(t, f.run.TaskID, task)
		require.Equal(t, f.run.TaskPublicID, label)
		require.Equal(t, chat.TaskHref(label)+"#coder", href)
		require.True(t, strings.HasPrefix(body, label))
		require.Contains(t, body, "Coder")
		if channel == uuid.Nil {
			channel = dm
		}
		require.Equal(t, channel, dm)
		bodies = append(bodies, body)
	}
	require.NoError(t, rows.Err())
	require.Len(t, bodies, 5)
	require.Contains(t, bodies[0], "Which target?")
	require.Contains(t, bodies[1], "Which release?")
	require.Contains(t, strings.ToLower(bodies[2]), "pause")
	require.Contains(t, bodies[3], autoPause.Title)
	require.Contains(t, strings.ToLower(bodies[4]), "complet")
	var members []uuid.UUID
	require.NoError(t, f.pool.QueryRow(ctx, "SELECT array_agg(user_id) FROM channel_members WHERE channel_id=$1", channel).Scan(&members))
	require.ElementsMatch(t, []uuid.UUID{f.bot, f.actor}, members)
}

func TestIntegration_CoderFailureBlockAndSilentReset(t *testing.T) {
	e := setupAnalytics(t)
	f := newCoderDMFixture(t, e, newDMStarter(t, e))
	ctx := t.Context()
	f.update(t, "preparing")
	failed := CoderEntry{Key: "turn/" + f.run.TurnID + "/failed", Kind: "error", Status: "failed", Title: "Kilo could not open its session."}
	f.update(t, "failed", failed)
	f.update(t, "failed", failed)
	first, err := f.svc.q.CoderClaimDM(ctx, f.bot)
	require.NoError(t, err)
	require.Contains(t, first.Body, failed.Title)
	require.NoError(t, f.svc.q.CoderCompleteDM(ctx, first.ID))
	f.update(t, "failed", failed)
	require.Zero(t, f.pendingDMs(t), "a reconnect after delivery must not notify again")

	blocker := CoderEntry{Key: "turn/" + f.run.TurnID + "/blocked", Kind: "error", Status: "blocked", Title: "Git push failed in backend."}
	f.update(t, "blocked", blocker)
	f.update(t, "blocked")
	job, err := f.svc.q.CoderClaimDM(ctx, f.bot)
	require.NoError(t, err)
	require.Contains(t, job.Body, blocker.Title)
	_, err = f.pool.Exec(ctx, "UPDATE coder_dm_outbox SET available_at=now() WHERE id=$1", job.ID)
	require.NoError(t, err)
	_, err = f.svc.SubmitCoder(ctx, f.run.TaskID, f.actor, CoderSubmit{RunID: f.run.ID, OperationID: uuid.New(), Kind: "reset"})
	require.NoError(t, err)
	_, err = f.svc.q.CoderClaimDM(ctx, f.bot)
	require.ErrorIs(t, err, pgx.ErrNoRows, "stop claiming when Reset has been accepted")
	require.NoError(t, f.svc.CompleteCoderReset(ctx, f.bot, f.run.ID, f.target))
	require.Zero(t, f.pendingDMs(t))
	_, err = f.svc.q.CoderClaimDM(ctx, f.bot)
	require.ErrorIs(t, err, pgx.ErrNoRows, "Reset must not enqueue a DM")
}

func TestIntegration_CoderDatabaseSetupPauseNotifiesOnce(t *testing.T) {
	e := setupAnalytics(t)
	f := newCoderDMFixture(t, e, e.actor)
	f.update(t, "preparing")
	entry := CoderEntry{Key: "turn/" + f.run.TurnID + "/database-setup", Kind: "error", Status: "paused", Title: "Coder database setup: project trade: install extension pg_example"}
	f.update(t, "paused", entry)
	f.update(t, "paused", entry)
	require.Equal(t, 1, f.pendingDMs(t))
	notice, err := f.svc.q.CoderClaimDM(t.Context(), f.bot)
	require.NoError(t, err)
	require.Contains(t, notice.Body, "project trade")
}
