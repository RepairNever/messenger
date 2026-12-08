//go:build integration

package analytics_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"msgnr/internal/analytics"
)

func TestCoderRetiredOwnerRejectsNewInputsAndPreservesReplays(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	f.update(run, "preparing")
	f.update(run, "working")
	pause := analytics.CoderSubmit{OperationID: uuid.New(), RunID: run.ID, TurnID: run.TurnID, Kind: "pause"}

	// A temporarily offline owner can still process a command on its return.
	f.queryExec("UPDATE analytics_pool SET received_at=now()-interval '1 hour' WHERE pool_id=$1", f.poolID)
	require.Equal(t, "stale", f.snapshot("").Worker.State)
	f.human("POST", "/inputs", pause, 200, nil)
	f.update(run, "paused")
	f.register(uuid.NewString(), "1", 200)
	old := f.snapshot("")
	require.Equal(t, "retired", old.Worker.State)

	f.human("POST", "/inputs", pause, 200, nil)
	prompt := analytics.CoderSubmit{OperationID: uuid.New(), RunID: run.ID, Kind: "prompt", Body: "Keep these local edits"}
	var problem struct{ Code, Error string }
	f.human("POST", "/inputs", prompt, 409, &problem)
	require.Equal(t, "coder_pool_retired", problem.Code)
	require.Contains(t, problem.Error, "Reset Coder")
	prompt.OperationID = pause.OperationID
	f.human("POST", "/inputs", prompt, 409, &problem)
	require.Equal(t, "idempotency_conflict", problem.Code)

	after := f.snapshot("")
	require.Equal(t, old.Run, after.Run)
	require.Equal(t, old.Entries, after.Entries)
	f.human("POST", "/inputs", analytics.CoderSubmit{OperationID: uuid.New(), RunID: run.ID, Kind: "reset"}, 200, nil)
	require.Equal(t, "resetting", f.snapshot("").Run.Phase)
}

func TestCoderRetirementFencesConcurrentAnswer(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	f.update(run, "preparing")
	f.update(run, "working")
	question := analytics.CoderEntry{Key: "q/native", Kind: "question", TurnID: run.TurnID, QuestionID: "native", Status: "pending",
		Questions: []analytics.CoderQuestionItem{{Question: "Which target?", Options: []analytics.Option{{Label: "backend"}}}}}
	f.update(run, "waiting", question)
	before := f.snapshot("")

	// Hold the retirement UPDATE open as the answer arrives. An ordinary
	// SELECT would read the old active version and acknowledge the answer.
	retiring, err := f.pool.Begin(t.Context())
	require.NoError(t, err)
	defer retiring.Rollback(context.Background())
	_, err = retiring.Exec(t.Context(), "UPDATE analytics_pool SET active=false WHERE pool_id=$1", f.poolID)
	require.NoError(t, err)
	pid := int32(retiring.Conn().PgConn().PID())
	svc := analytics.NewService(f.pool, f.cfg, zap.NewNop())
	answer := analytics.CoderSubmit{OperationID: uuid.New(), RunID: run.ID, TurnID: run.TurnID, Kind: "answer",
		QuestionID: question.QuestionID, Answers: [][]string{{"backend"}}}
	result := make(chan error, 1)
	go func() {
		_, err := svc.SubmitCoder(t.Context(), f.task, f.flowEnv.human, answer)
		result <- err
	}()
	require.Eventually(t, func() bool {
		var waiting bool
		err := f.pool.QueryRow(t.Context(), "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)))", pid).Scan(&waiting)
		return err == nil && waiting
	}, 5*time.Second, 10*time.Millisecond)
	require.NoError(t, retiring.Commit(t.Context()))
	select {
	case err := <-result:
		require.ErrorIs(t, err, analytics.ErrCoderPoolRetired)
	case <-time.After(5 * time.Second):
		t.Fatal("answer did not return after pool retirement committed")
	}

	var problem struct{ Code string }
	f.human("POST", "/inputs", analytics.CoderSubmit{OperationID: uuid.New(), RunID: run.ID, TurnID: run.TurnID, Kind: "pause"}, 409, &problem)
	require.Equal(t, "coder_pool_retired", problem.Code)
	after := f.snapshot("")
	require.Equal(t, before.Entries, after.Entries)
	require.Equal(t, before.Run, after.Run)
}
