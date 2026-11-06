//go:build integration

package analytics_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"msgnr/internal/analytics"
)

func TestTaskAnalyticsReset(t *testing.T) {
	e := newFlow(t)
	ctx := context.Background()
	old, other := e.start(), e.start()
	route := "/api/tasks/" + old.TaskID + "/analytics"
	request := map[string]string{"expected_session_id": old.ID}
	// Another person can also hold a Start receipt with the old task source.
	svc := analytics.NewService(e.pool, e.cfg, nil)
	colleague := uuid.New()
	_, err := e.pool.Exec(ctx, "INSERT INTO users(id,email,password_hash,role) VALUES ($1,'colleague@flow.invalid','x','member')", colleague)
	require.NoError(t, err)
	colleagueKey := uuid.NewString()
	shared, err := svc.Start(ctx, uuid.MustParse(old.TaskID), colleague, colleagueKey)
	require.NoError(t, err)
	require.Equal(t, old.ID, shared.ID)
	worker := e.claim(old, true)
	start := worker.inputs()[0]
	worker.ack(start.ID, "accepted")
	q := worker.question(start.ID, "exploring")
	answer := worker.answer(q, "Private answer")
	worker.phase("exploring", true, nil)
	e.call("POST", worker.path("/reset-complete"), e.botToken, worker.lease, nil, 409, nil)
	e.call("DELETE", route, e.humanToken, "", map[string]string{"expected_session_id": other.ID}, 404, nil)
	var reply map[string]string
	e.call("DELETE", route, e.humanToken, "", request, 202, &reply)
	require.Equal(t, map[string]string{"status": "pending", "session_id": old.ID}, reply)
	e.call("DELETE", route, e.humanToken, "", request, 202, nil)
	e.call("POST", route, e.humanToken, "", map[string]string{"client_operation_id": start.ClientOperationID}, 409, nil)
	e.call("POST", "/api/analytics/sessions/"+old.ID+"/inputs", e.humanToken, "", analytics.InputRequest{ClientOperationID: uuid.NewString(), Kind: "message", Body: "late"}, 409, nil)
	e.call("POST", worker.path("/ack"), e.botToken, worker.lease, analytics.AckRequest{AckID: uuid.NewString(), InputID: start.ID, Outcome: "accepted"}, 409, nil)
	e.call("POST", worker.path("/updates"), e.botToken, worker.lease, analytics.Update{ID: uuid.NewString(), ServiceSeq: worker.seq + 1, Kind: "progress", Data: json.RawMessage("{}")}, 409, nil)
	e.call("POST", worker.path("/reset-complete"), e.botToken, uuid.NewString(), nil, 409, nil)
	e.call("POST", worker.path("/reset-complete"), e.botToken, worker.lease, nil, 200, &reply)
	require.Equal(t, "completed", reply["status"])
	e.call("POST", worker.path("/reset-complete"), e.botToken, "", nil, 200, nil)
	for _, table := range []string{"analytics_entry", "analytics_input", "analytics_question", "analytics_dm_outbox", "analytics_receipt"} {
		var count int
		require.NoError(t, e.pool.QueryRow(ctx, "SELECT count(*) FROM "+table+" WHERE session_id=$1", old.ID).Scan(&count))
		require.Zero(t, count, table)
	}
	var count int
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_receipt
		WHERE kind='user' AND (scope_id, operation_id) IN (($1,$2),($1,$3),($4,$5))
		AND session_id IS NULL AND payload_hash IS NULL AND snapshot IS NULL AND entry_seq IS NULL AND task_id IS NULL`,
		e.human, start.ClientOperationID, answer.Input.ClientOperationID, colleague, colleagueKey).Scan(&count))
	require.Equal(t, 3, count, "keep only the operation keys for both users")
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_receipt
		WHERE kind='reset' AND scope_id=$1 AND operation_id=$2 AND task_id=$3
		AND session_id IS NULL AND payload_hash IS NULL AND snapshot IS NULL AND entry_seq IS NULL`,
		e.bot, old.ID, old.TaskID).Scan(&count))
	require.Equal(t, 1, count)
	require.NoError(t, e.pool.QueryRow(ctx, "SELECT count(*) FROM workspace_events WHERE event_type='analytics_session_updated' AND payload->>'taskId'=$1 AND payload->>'sessionId'=$2 AND payload->>'removed'='true'", old.TaskID, old.ID).Scan(&count))
	require.Equal(t, 1, count)
	require.NoError(t, e.pool.QueryRow(ctx, "SELECT count(*) FROM analytics_input WHERE session_id=$1", other.ID).Scan(&count))
	require.Equal(t, 1, count)
	var code struct{ Code string }
	e.call("POST", route, e.humanToken, "", map[string]string{"client_operation_id": start.ClientOperationID}, 409, &code)
	require.Equal(t, "operation_retired", code.Code)
	var lookup struct{ Session *analytics.Session }
	e.call("GET", route, e.humanToken, "", nil, 200, &lookup)
	require.Nil(t, lookup.Session)
	_, err = svc.Start(ctx, uuid.MustParse(old.TaskID), colleague, colleagueKey)
	require.ErrorIs(t, err, analytics.ErrOperationRetired)
	_, err = e.pool.Exec(ctx, "UPDATE task SET description='new source' WHERE id=$1", old.TaskID)
	require.NoError(t, err)
	e.call("POST", route, e.humanToken, "", map[string]string{"client_operation_id": uuid.NewString()}, 200, &lookup)
	require.NotNil(t, lookup.Session)
	require.NotEqual(t, old.ID, lookup.Session.ID)
	require.Equal(t, "new source", *lookup.Session.Source.Description)
	e.call("POST", route, e.humanToken, "", map[string]string{"client_operation_id": start.ClientOperationID}, 409, &code)
	require.Equal(t, "operation_retired", code.Code)
	e.call("POST", worker.path("/reset-complete"), e.botToken, worker.lease, nil, 200, &reply)
	require.Equal(t, map[string]string{"status": "completed", "session_id": old.ID}, reply)
	e.call("DELETE", route, e.humanToken, "", request, 200, nil)
	e.call("POST", "/api/analytics/sessions/"+lookup.Session.ID+"/inputs", e.humanToken, "", analytics.InputRequest{ClientOperationID: answer.Input.ClientOperationID, Kind: "message", Body: "stale"}, 409, &code)
	require.Equal(t, "operation_retired", code.Code)
	fresh := lookup.Session.ID
	e.call("GET", route, e.humanToken, "", nil, 200, &lookup)
	require.Equal(t, fresh, lookup.Session.ID)
	require.Nil(t, lookup.Session.ResetRequestedAt)
}

func TestTaskAnalyticsResetOfflineTerminalAndLeaseTakeover(t *testing.T) {
	ctx := context.Background()
	e := newFlow(t)
	old := e.start()
	route := "/api/tasks/" + old.TaskID + "/analytics"
	worker := e.claim(old, true)
	start := worker.inputs()[0]
	worker.ack(start.ID, "accepted")
	worker.resolved(start.ID, "completed")
	worker.phase("completed", false, nil)
	worker.release()

	// A terminal session has disappeared from the normal discovery list.
	var page analytics.SessionPage
	e.call("GET", "/api/bot/v1/analytics/sessions?pending=true", e.botToken, "", nil, 200, &page)
	require.Empty(t, page.Sessions)
	claim := analytics.ClaimRequest{WorkerID: "before-reset", ClaimID: uuid.NewString()}
	var original analytics.Claim
	e.call("POST", worker.path("/claim"), e.botToken, "", claim, 200, &original)
	e.call("DELETE", route, e.humanToken, "", map[string]string{"expected_session_id": old.ID}, 202, nil)
	e.cfg.OpenSpecAnalyticsEnabled = false
	var replay analytics.Claim
	e.call("POST", worker.path("/claim"), e.botToken, "", claim, 200, &replay)
	require.Equal(t, original.LeaseToken, replay.LeaseToken)
	require.False(t, replay.CanExecute)
	require.NotNil(t, replay.ResetRequestedAt)
	require.NotNil(t, replay.Session.ResetRequestedAt)
	var renewal analytics.Lease
	e.call("POST", worker.path("/lease"), e.botToken, original.LeaseToken, map[string]string{"worker_id": claim.WorkerID}, 200, &renewal)
	require.False(t, renewal.CanExecute)
	require.NotNil(t, renewal.ResetRequestedAt)
	e.call("GET", "/api/bot/v1/analytics/sessions?pending=true", e.botToken, "", nil, 200, &page)
	require.Len(t, page.Sessions, 1)
	require.NotNil(t, page.Sessions[0].ResetRequestedAt)
	_, err := e.pool.Exec(ctx, "UPDATE analytics_session SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", old.ID)
	require.NoError(t, err)
	e.call("POST", worker.path("/reset-complete"), e.botToken, original.LeaseToken, nil, 409, nil)
	recover := e.claim(old, false)

	// A separately authenticated bot cannot acknowledge another bot's data,
	// including by replay after the live lease and assignment row are gone.
	otherBot := uuid.New()
	otherToken := "fixture-" + uuid.NewString()
	sum := sha256.Sum256([]byte(otherToken))
	_, err = e.pool.Exec(ctx, "INSERT INTO users(id,email,password_hash,role) VALUES($1,'other@flow.invalid','x','bot')", otherBot)
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, "INSERT INTO integration_token(user_id,token_hash) VALUES($1,$2)", otherBot, hex.EncodeToString(sum[:]))
	require.NoError(t, err)
	e.call("POST", worker.path("/reset-complete"), otherToken, recover.lease, nil, 403, nil)
	e.call("POST", worker.path("/reset-complete"), e.botToken, recover.lease, nil, 200, nil)
	e.call("POST", worker.path("/reset-complete"), otherToken, "", nil, 403, nil)
	e.call("POST", worker.path("/reset-complete"), e.botToken, "", nil, 200, nil)
}

func TestTaskAnalyticsResetConcurrentStartAndCompletion(t *testing.T) {
	e := newFlow(t)
	old := e.start()
	worker := e.claim(old, true)
	ctx := context.Background()
	svc := analytics.NewService(e.pool, e.cfg, nil)
	sid, tid := uuid.MustParse(old.ID), uuid.MustParse(old.TaskID)
	_, err := svc.RequestReset(ctx, tid, sid, e.human)
	require.NoError(t, err)
	begin := make(chan struct{})
	complete := make(chan error, 1)
	go func() {
		<-begin
		_, err := svc.CompleteReset(ctx, sid, e.bot, worker.lease)
		complete <- err
	}()
	key := uuid.NewString()
	close(begin)
	fresh, err := svc.Start(ctx, tid, e.human, key)
	require.NoError(t, <-complete)
	if errors.Is(err, analytics.ErrResetPending) {
		fresh, err = svc.Start(ctx, tid, e.human, key)
	}
	require.NoError(t, err)
	require.NotEqual(t, old.ID, fresh.ID)
	_, err = svc.RequestReset(ctx, tid, sid, e.human)
	require.NoError(t, err)
	current, err := svc.GetTaskSession(ctx, tid, e.human)
	require.NoError(t, err)
	require.NotNil(t, current)
	require.Equal(t, fresh.ID, current.ID)
	require.Nil(t, current.ResetRequestedAt)
}
