//go:build integration

package analytics

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func analyticsClaim(t *testing.T, e *testEnvironment) (uuid.UUID, LeaseResponse, string) {
	t.Helper()
	return analyticsClaimForTask(t, e, e.task(t, nil), e.actor)
}

func analyticsClaimForTask(t *testing.T, e *testEnvironment, task, starter uuid.UUID) (uuid.UUID, LeaseResponse, string) {
	t.Helper()
	s, err := e.svc.Start(t.Context(), task, starter, uuid.NewString())
	require.NoError(t, err)
	id := mustID(t, s.ID)
	claim, err := e.svc.Claim(context.Background(), id, e.bot, ClaimRequest{WorkerID: "worker", ClaimID: uuid.NewString()})
	require.NoError(t, err)
	inputs, err := e.svc.Inputs(context.Background(), id, e.bot, 0, 100)
	require.NoError(t, err)
	return id, claim, inputs.Inputs[0].ID
}
func updateRequest(seq Sequence, kind, input string, data any) UpdateRequest {
	raw, _ := json.Marshal(data)
	u := UpdateRequest{ID: uuid.NewString(), ServiceSeq: seq, Kind: kind, Data: raw}
	if input != "" {
		u.InputID = &input
	}
	return u
}
func eventCount(t *testing.T, e *testEnvironment) int {
	t.Helper()
	var count int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM workspace_events`).Scan(&count))
	return count
}
func TestIntegration_AnalyticsRecordedOutcomeCanAdvanceRejectedSequence(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	sessionID, claim, input := analyticsClaim(t, e)
	send := func(update UpdateRequest) (Entry, error) {
		return e.svc.AppendUpdate(ctx, sessionID, e.bot, claim.LeaseToken, update)
	}
	first, err := send(updateRequest(1, "input_resolved", input, Outcome{Outcome: "completed"}))
	require.NoError(t, err)
	_, err = send(updateRequest(2, "input_resolved", input, Outcome{Outcome: "cancelled"}))
	require.ErrorIs(t, err, ErrOutcomeConflict)

	page, err := e.svc.Inputs(ctx, sessionID, e.bot, 0, 1)
	require.NoError(t, err)
	require.Len(t, page.Inputs, 1)
	require.Equal(t, input, page.Inputs[0].ID)
	require.NotNil(t, page.Inputs[0].ExecutionOutcome)
	repair := updateRequest(2, "input_resolved", input, Outcome{Outcome: *page.Inputs[0].ExecutionOutcome})
	for i := 0; i < 2; i++ {
		existing, err := send(repair)
		require.NoError(t, err)
		require.Equal(t, first.ID, existing.ID)
	}
	_, err = send(updateRequest(3, "phase", "", Phase{Phase: "cancelled"}))
	require.NoError(t, err)
}

func TestIntegration_AnalyticsLeasesReceiptsAndDisable(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	s, err := e.svc.Start(ctx, e.task(t, nil), e.actor, uuid.NewString())
	require.NoError(t, err)
	id := mustID(t, s.ID)
	request := ClaimRequest{WorkerID: "worker", ClaimID: uuid.NewString()}
	first, err := e.svc.Claim(ctx, id, e.bot, request)
	require.NoError(t, err)
	require.True(t, first.CanExecute)
	require.InDelta(t, 60, time.Until(first.LeaseExpiresAt).Seconds(), 2)
	same, err := e.svc.Claim(ctx, id, e.bot, request)
	require.NoError(t, err)
	require.Equal(t, first.LeaseToken, same.LeaseToken)
	_, err = e.svc.Claim(ctx, id, uuid.New(), ClaimRequest{WorkerID: "intruder", ClaimID: uuid.NewString()})
	require.ErrorIs(t, err, ErrForbidden)
	_, err = e.svc.Claim(ctx, id, e.bot, ClaimRequest{WorkerID: "other", ClaimID: uuid.NewString()})
	require.ErrorIs(t, err, ErrLeaseConflict)
	_, err = e.svc.Renew(ctx, id, e.bot, first.LeaseToken, "wrong-worker")
	require.ErrorIs(t, err, ErrLeaseConflict)
	u := updateRequest(1, "progress", "", struct{}{})
	u.Body = "preserved progress"
	entry, err := e.svc.AppendUpdate(ctx, id, e.bot, first.LeaseToken, u)
	require.NoError(t, err)
	before := eventCount(t, e)
	_, err = e.pool.Exec(ctx, `UPDATE analytics_session SET lease_expires_at=now()-interval '1 second' WHERE id=$1`, id)
	require.NoError(t, err)
	replay, err := e.svc.AppendUpdate(ctx, id, e.bot, first.LeaseToken, u)
	require.NoError(t, err)
	require.Equal(t, entry, replay)
	require.Equal(t, before, eventCount(t, e))
	changed := u
	changed.Body = "changed"
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, first.LeaseToken, changed)
	require.ErrorIs(t, err, ErrIdempotencyConflict)
	second, err := e.svc.Claim(ctx, id, e.bot, ClaimRequest{WorkerID: "replacement", ClaimID: uuid.NewString()})
	require.NoError(t, err)
	require.Greater(t, second.LeaseEpoch, first.LeaseEpoch)
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, first.LeaseToken, updateRequest(2, "progress", "", struct{}{}))
	require.ErrorIs(t, err, ErrLeaseConflict)
	e.cfg.OpenSpecAnalyticsEnabled = false
	renewed, err := e.svc.Renew(ctx, id, e.bot, second.LeaseToken, "replacement")
	require.NoError(t, err)
	require.False(t, renewed.CanExecute)
	replay, err = e.svc.AppendUpdate(ctx, id, e.bot, first.LeaseToken, u)
	require.NoError(t, err)
	require.Equal(t, entry, replay)
	e.cfg.BotAPIEnabled = false
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, first.LeaseToken, u)
	require.ErrorIs(t, err, ErrForbidden)
}
func TestIntegration_AnalyticsQuestionsDeliveryAndResult(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	id, claim, start := analyticsClaim(t, e)
	ack := AckRequest{AckID: uuid.NewString(), InputID: start, Outcome: "accepted"}
	require.NoError(t, e.svc.Ack(ctx, id, e.bot, claim.LeaseToken, ack))
	before := eventCount(t, e)
	require.NoError(t, e.svc.Ack(ctx, id, e.bot, claim.LeaseToken, ack))
	require.Equal(t, before, eventCount(t, e))
	alias := ack
	alias.AckID = uuid.NewString()
	require.NoError(t, e.svc.Ack(ctx, id, e.bot, claim.LeaseToken, alias))
	require.Equal(t, before, eventCount(t, e))
	alias.Outcome = "rejected"
	require.ErrorIs(t, e.svc.Ack(ctx, id, e.bot, claim.LeaseToken, alias), ErrIdempotencyConflict)
	pending, err := e.svc.Pending(ctx, e.bot, "", 100)
	require.NoError(t, err)
	require.Len(t, pending.Sessions, 1, "accepted delivery must not hide unfinished work")
	qid := uuid.NewString()
	items := []QuestionItem{{Question: "Color?", Header: "Color", Options: []Option{{Label: "Blue"}}, AllowCustom: true}, {Question: "Regions?", Header: "Regions", Options: []Option{{Label: "EU"}, {Label: "US"}}, Multiple: true}}
	question := QuestionUpdate{ID: qid, RuntimeQuestionID: "que_1", RuntimeSessionID: "ses_1", Phase: "proposing", Items: items}
	// A worker can reuse an acknowledgement ID for an update, and a user
	// can independently use it for an answer.
	opened := updateRequest(1, "question", start, question)
	opened.ID = ack.AckID
	entry, err := e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, opened)
	require.NoError(t, err)
	var snapshot Question
	require.NoError(t, json.Unmarshal(entry.Data, &snapshot))
	require.Equal(t, Sequence(1), snapshot.Revision)
	revision := Sequence(1)
	answerRequest := InputRequest{ClientOperationID: opened.ID, Kind: "answer", QuestionID: &qid, QuestionRevision: &revision, Answers: [][]string{{"  custom\n"}, {"EU", "US"}}}
	answer, err := e.svc.SubmitInput(ctx, id, e.actor, answerRequest)
	require.NoError(t, err)
	after := Sequence(2)
	question.ExpectedRevision = &after
	question.RuntimeQuestionID = "que_restored"
	rebound, err := e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(2, "question", start, question))
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(rebound.Data, &snapshot))
	require.Equal(t, Sequence(3), snapshot.Revision)
	require.Equal(t, "submitted", snapshot.Status)
	require.Equal(t, &answer.Input.ID, snapshot.AnswerInputID)
	changed := question
	changed.Items = append([]QuestionItem{}, items...)
	changed.Items[0].Question = "Different?"
	changed.ExpectedRevision = &snapshot.Revision
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(3, "question", start, changed))
	require.ErrorIs(t, err, ErrQuestionConflict)
	resolution := QuestionResolved{QuestionID: qid, ExpectedRevision: 3, Status: "answered", AnswerInputID: &answer.Input.ID}
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(3, "question_resolved", start, resolution))
	require.NoError(t, err)
	inputs, err := e.svc.Inputs(ctx, id, e.bot, 0, 100)
	require.NoError(t, err)
	require.Len(t, inputs.Inputs, 2)
	require.Equal(t, &revision, inputs.Inputs[1].QuestionRevision)
	changedInput := ack
	changedInput.InputID = answer.Input.ID
	require.ErrorIs(t, e.svc.Ack(ctx, id, e.bot, claim.LeaseToken, changedInput), ErrIdempotencyConflict)
	replayedQuestion, err := e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, opened)
	require.NoError(t, err)
	require.Equal(t, entry, replayedQuestion, "replaying an answered question returns the original pending question entry")

	var count int
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM analytics_receipt
		WHERE operation_id=$1 AND session_id=$2 AND payload_hash IS NOT NULL AND snapshot IS NULL AND (
		    (kind='ack' AND scope_id=$2 AND entry_seq IS NULL) OR
		    (kind='update' AND scope_id=$2 AND entry_seq=$3) OR
		    (kind='user' AND scope_id=$4 AND entry_seq=$5)
		)`, opened.ID, id, int64(entry.EntrySeq), e.actor, int64(answer.Entry.EntrySeq)).Scan(&count))
	require.Equal(t, 3, count, "only inputs and updates need a transcript reference")
	for i, kind := range []string{"assistant", "progress", "summary", "phase", "error"} {
		var data any = struct{}{}
		switch kind {
		case "summary":
			data = Summary{Summary: "Decided", Decisions: []Decision{{Text: "Custom color", SourceEntryIDs: []string{answer.Entry.ID}}}, OpenQuestions: []string{}}
		case "phase":
			data = Phase{Phase: "publishing", Busy: true}
		case "error":
			data = Error{Code: "recoverable", Retryable: true}
		}
		_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(Sequence(i+4), kind, start, data))
		require.NoError(t, err)
	}
	e.cfg.OpenSpecAnalyticsEnabled = false
	result := Result{InputID: start, ChangeName: "example", ArtifactPaths: []string{"changes/example/proposal.md"}, CommitSHA: strings.Repeat("a", 40), CommitURL: "https://gitlab.example/spec/-/commit/" + strings.Repeat("a", 40), RemoteBranch: "master", PublishedAt: time.Now().UTC()}
	published, err := e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(9, "result", start, result))
	require.NoError(t, err)
	require.Equal(t, "result", published.Kind)
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(10, "input_resolved", start, Outcome{Outcome: "completed"}))
	require.NoError(t, err)
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(11, "input_resolved", answer.Input.ID, Outcome{Outcome: "completed"}))
	require.NoError(t, err)
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(12, "phase", start, Phase{Phase: "cancelled"}))
	require.NoError(t, err)
	final, err := e.svc.GetSession(ctx, id)
	require.NoError(t, err)
	require.NotNil(t, final.Result)
	require.Equal(t, result.CommitSHA, final.Result.CommitSHA)
	require.Empty(t, final.PendingQuestions)
	replayedAnswer, err := e.svc.SubmitInput(ctx, id, e.actor, answerRequest)
	require.NoError(t, err)
	require.Equal(t, answer, replayedAnswer, "an input retry returns the receipt from before execution")
	require.NoError(t, e.svc.Release(ctx, id, e.bot, claim.LeaseToken))
	e.cfg.OpenSpecAnalyticsEnabled = true
	next, err := e.svc.Claim(ctx, id, e.bot, ClaimRequest{WorkerID: "next", ClaimID: uuid.NewString()})
	require.NoError(t, err)
	require.NoError(t, e.svc.Release(ctx, id, e.bot, claim.LeaseToken))
	_, err = e.svc.Renew(ctx, id, e.bot, next.LeaseToken, "next")
	require.NoError(t, err)
	page, err := e.svc.ListEntries(ctx, id, 0, 200)
	require.NoError(t, err)
	deliveries, resolutions := 0, 0
	for _, entry := range page.Entries {
		if entry.Kind == "input_delivery" {
			deliveries++
		}
		if entry.Kind == "input_resolved" {
			resolutions++
		}
	}
	require.Equal(t, 1, deliveries)
	require.Equal(t, 2, resolutions)
}
func TestIntegration_AnalyticsReconciliationClaimsAndRollback(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	session, err := e.svc.Start(ctx, e.task(t, nil), e.actor, uuid.NewString())
	require.NoError(t, err)
	id := mustID(t, session.ID)
	e.cfg.OpenSpecAnalyticsEnabled = false
	_, err = e.svc.Claim(ctx, id, e.bot, ClaimRequest{WorkerID: "worker", ClaimID: uuid.NewString()})
	require.ErrorIs(t, err, ErrFeatureDisabled)
	_, err = e.svc.SubmitInput(ctx, id, e.actor, InputRequest{ClientOperationID: uuid.NewString(), Kind: "cancel"})
	require.NoError(t, err)
	claim, err := e.svc.Claim(ctx, id, e.bot, ClaimRequest{WorkerID: "worker", ClaimID: uuid.NewString()})
	require.NoError(t, err)
	require.False(t, claim.CanExecute)
	before := eventCount(t, e)
	_, err = e.svc.AppendUpdate(ctx, id, e.bot, claim.LeaseToken, updateRequest(1, "input", "", struct{}{}))
	require.ErrorIs(t, err, ErrBadRequest)
	require.Equal(t, before, eventCount(t, e))
	_, err = e.pool.Exec(ctx, `DELETE FROM workspace_events`)
	require.NoError(t, err)
	inputs, err := e.svc.Inputs(ctx, id, e.bot, 0, 1)
	require.NoError(t, err)
	require.True(t, inputs.HasMore)
	next, err := e.svc.Inputs(ctx, id, e.bot, int64(inputs.NextSeq), 100)
	require.NoError(t, err)
	require.Equal(t, "cancel", next.Inputs[0].Kind)
	pending, err := e.svc.Pending(ctx, e.bot, "", 100)
	require.NoError(t, err)
	require.Len(t, pending.Sessions, 1)
	_, err = e.pool.Exec(ctx, `UPDATE users SET status='blocked' WHERE id=$1`, e.bot)
	require.NoError(t, err)
	_, err = e.svc.Inputs(ctx, id, e.bot, 0, 100)
	require.ErrorIs(t, err, ErrForbidden)
}
