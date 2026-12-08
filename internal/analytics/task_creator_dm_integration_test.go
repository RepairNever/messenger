//go:build integration

package analytics

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"

	"msgnr/internal/chat"
)

func newDMStarter(t *testing.T, e *testEnvironment) uuid.UUID {
	t.Helper()
	starter := uuid.New()
	_, err := e.pool.Exec(t.Context(), "INSERT INTO users(id,email,password_hash,role) VALUES($1,'starter@example.invalid','x','member')", starter)
	require.NoError(t, err)
	return starter
}

func enqueueStageDMs(t *testing.T) (*coderDMFixture, uuid.UUID) {
	t.Helper()
	e := setupAnalytics(t)
	starter := newDMStarter(t, e)
	f := newCoderDMFixture(t, e, starter)
	f.update(t, "preparing")
	f.update(t, "failed")
	session, lease, input := analyticsClaimForTask(t, e, f.run.TaskID, starter)
	_, err := e.svc.AppendUpdate(t.Context(), session, e.bot, lease.LeaseToken, updateRequest(1, "phase", input, Phase{Phase: "exploring", Busy: true}))
	require.NoError(t, err)
	_, err = e.svc.AppendUpdate(t.Context(), session, e.bot, lease.LeaseToken, updateRequest(2, "input_resolved", input, Outcome{Outcome: "completed"}))
	require.NoError(t, err)
	return f, starter
}

func TestIntegration_TaskCreatorDMsRetryPartialDelivery(t *testing.T) {
	f, starter := enqueueStageDMs(t)
	ctx := t.Context()
	messages := chat.NewService(f.pool, f.svc.events)
	creatorChat, err := messages.CreateOrOpenDirectMessage(ctx, f.bot, f.actor)
	require.NoError(t, err)
	// Only the creator's conversation rejects writes during the first attempt.
	_, err = f.pool.Exec(ctx, fmt.Sprintf("ALTER TABLE messages ADD CONSTRAINT fail_creator_dm CHECK (channel_id <> '%s'::uuid)", creatorChat.DM.ConversationID))
	require.NoError(t, err)

	runUntil := func(log *zap.Logger, done func() bool) {
		t.Helper()
		worker := NewService(f.pool, f.cfg, log)
		run, cancel := context.WithCancel(ctx)
		stopped := make(chan struct{})
		go func() {
			defer close(stopped)
			worker.RunDirectMessages(run, messages, &dmRecorder{})
		}()
		defer func() { cancel(); <-stopped }()
		require.Eventually(t, done, 10*time.Second, 20*time.Millisecond)
	}
	core, warnings := observer.New(zap.WarnLevel)
	runUntil(zap.New(core), func() bool { return warnings.FilterMessage("Task DM delivery will retry").Len() == 2 })
	const counts = `SELECT (SELECT count(*) FROM analytics_dm_outbox), (SELECT count(*) FROM coder_dm_outbox), (SELECT count(*) FROM messages)`
	var analytic, coder, sent int
	require.NoError(t, f.pool.QueryRow(ctx, counts).Scan(&analytic, &coder, &sent))
	require.Equal(t, []int{1, 1, 2}, []int{analytic, coder, sent})

	_, err = f.pool.Exec(ctx, `ALTER TABLE messages DROP CONSTRAINT fail_creator_dm;
		UPDATE analytics_dm_outbox SET available_at=now(); UPDATE coder_dm_outbox SET available_at=now()`)
	require.NoError(t, err)
	runUntil(f.svc.log, func() bool {
		return f.pool.QueryRow(ctx, counts).Scan(&analytic, &coder, &sent) == nil && analytic == 0 && coder == 0
	})
	require.Equal(t, 4, sent)
	rows, err := f.pool.Query(ctx, `SELECT peer.user_id, m.sender_id, m.body, e.target_id, e.label, e.href
		FROM messages m JOIN channels c ON c.id=m.channel_id AND c.kind='dm'
		JOIN channel_members peer ON peer.channel_id=m.channel_id AND peer.user_id<>m.sender_id
		JOIN message_entities e ON e.message_id=m.id AND e.kind='task'`)
	require.NoError(t, err)
	defer rows.Close()
	type notice struct {
		recipient  uuid.UUID
		body, href string
	}
	var got []notice
	for rows.Next() {
		var n notice
		var sender, task uuid.UUID
		var label string
		require.NoError(t, rows.Scan(&n.recipient, &sender, &n.body, &task, &label, &n.href))
		require.Equal(t, f.bot, sender)
		require.Equal(t, f.run.TaskID, task)
		require.Equal(t, f.run.TaskPublicID, label)
		got = append(got, n)
	}
	require.NoError(t, rows.Err())
	var want []notice
	for _, recipient := range []uuid.UUID{starter, f.actor} {
		want = append(want, notice{recipient, "ANA-1 — The analytics agent finished the prompt.", "/tasks/ana-1"},
			notice{recipient, "ANA-1 — Coder failed.", "/tasks/ana-1#coder"})
	}
	require.ElementsMatch(t, want, got)
}

func TestIntegration_TaskCreatorDMRecipientEligibility(t *testing.T) {
	f, starter := enqueueStageDMs(t)
	ctx := t.Context()
	for _, tc := range []struct {
		name, status, role string
		ineligible, want   uuid.UUID
	}{
		{"blocked starter", "blocked", "member", starter, f.actor},
		{"blocked creator", "blocked", "member", f.actor, starter},
		{"bot starter", "active", "bot", starter, f.actor},
		{"bot creator", "active", "bot", f.actor, starter},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.pool.Exec(ctx, "UPDATE users SET status=$2, role=$3 WHERE id=$1", tc.ineligible, tc.status, tc.role)
			require.NoError(t, err)
			t.Cleanup(func() {
				_, err := f.pool.Exec(ctx, "UPDATE users SET status='active', role='member' WHERE id=$1", tc.ineligible)
				require.NoError(t, err)
			})
			_, err = f.pool.Exec(ctx, "UPDATE analytics_dm_outbox SET available_at=now(); UPDATE coder_dm_outbox SET available_at=now()")
			require.NoError(t, err)
			analytic, err := f.svc.q.AnalyticsClaimDM(ctx, f.bot)
			require.NoError(t, err)
			coder, err := f.svc.q.CoderClaimDM(ctx, f.bot)
			require.NoError(t, err)
			require.Equal(t, []uuid.UUID{tc.want}, analytic.RecipientIds)
			require.Equal(t, []uuid.UUID{tc.want}, coder.RecipientIds)
		})
	}
}
