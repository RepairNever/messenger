//go:build integration

package analytics_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"msgnr/internal/analytics"
	"msgnr/internal/tasks"
)

type coderFixture struct {
	*flowEnv
	poolID      uuid.UUID
	epochHeader string
	task        uuid.UUID
	path        string
}

func newCoderFixture(t *testing.T) *coderFixture {
	t.Helper()
	e := newFlow(t)
	pool := uuid.New()
	epoch := e.register(pool.String(), "1", 200)
	report := map[string]any{"pool_id": pool, "epoch": epoch, "sequence": "1", "snapshot": map[string]any{"capacity": 0, "available": 0, "slots": []any{}, "queue": []any{}, "resets": []any{}}}
	e.call("POST", botPool+"/exchange", e.botToken, "", report, 200, nil)
	task, err := e.tasks.CreateTask(context.Background(), tasks.CreateTaskParams{TemplateID: e.template, StatusID: e.status, Title: "Private task caption", ActorID: e.human})
	require.NoError(t, err)
	return &coderFixture{flowEnv: e, poolID: pool, epochHeader: epoch, task: task.ID, path: "/api/coder/tasks/" + task.ID.String()}
}
func (f *coderFixture) worker(method, path string, body any, status int, out any) {
	f.t.Helper()
	data, err := json.Marshal(body)
	require.NoError(f.t, err)
	req, err := http.NewRequest(method, f.server.URL+"/api/bot/v1/coder/"+path, bytes.NewReader(data))
	require.NoError(f.t, err)
	req.Header.Set("Authorization", "Bearer "+f.botToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Coder-Pool", f.poolID.String())
	req.Header.Set("X-Coder-Epoch", f.epochHeader)
	response, err := f.server.Client().Do(req)
	require.NoError(f.t, err)
	defer response.Body.Close()
	var raw json.RawMessage
	require.NoError(f.t, json.NewDecoder(response.Body).Decode(&raw))
	require.Equal(f.t, status, response.StatusCode, string(raw))
	if out != nil {
		require.NoError(f.t, json.Unmarshal(raw, out))
	}
}
func (f *coderFixture) human(method, suffix string, body any, status int, out any) {
	f.t.Helper()
	f.call(method, f.path+suffix, f.humanToken, "", body, status, out)
}
func (f *coderFixture) snapshot(query string) analytics.CoderSnapshot {
	f.t.Helper()
	var snap analytics.CoderSnapshot
	f.human("GET", query, nil, 200, &snap)
	return snap
}
func (f *coderFixture) startCoder() (analytics.CoderRun, analytics.CoderStart) {
	f.t.Helper()
	req := analytics.CoderStart{OperationID: uuid.New(), ChangeName: "add-alert", Branch: "feature/dev-1-alert"}
	var out struct{ Run analytics.CoderRun }
	f.human("POST", "/start", req, 200, &out)
	return out.Run, req
}
func (f *coderFixture) update(run analytics.CoderRun, phase string, entries ...analytics.CoderEntry) {
	f.t.Helper()
	f.worker("POST", "runs/"+run.ID.String()+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), TurnID: run.TurnID, Phase: phase, Entries: entries}, 200, nil)
}
func TestCoderHTTPActivityPauseAndHandoff(t *testing.T) {
	f := newCoderFixture(t)
	f.human("POST", "/start", analytics.CoderStart{OperationID: uuid.New(), ChangeName: "add-alert", Branch: "valid"}, 409, nil)
	f.call("GET", f.path, f.botToken, "", nil, 401, nil)
	f.call("GET", "/api/bot/v1/coder/runs", f.humanToken, "", nil, 401, nil)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"other-task", "add-alert"}}, 200, nil)
	initial := f.snapshot("")
	require.Nil(t, initial.Run)
	require.Empty(t, initial.SuggestedChange)
	require.Equal(t, []string{"add-alert", "other-task"}, initial.Catalog.Changes)
	// A parked page observes a Start in another browser without a Coder run ID.
	req, err := http.NewRequest("GET", f.server.URL+f.path+"?cursor="+initial.Cursor+"&wait_ms=15000", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+f.humanToken)
	live := make(chan *http.Response, 1)
	go func() { resp, _ := f.server.Client().Do(req); live <- resp }()
	run, start := f.startCoder()
	select {
	case resp := <-live:
		require.NotNil(t, resp)
		var wake analytics.CoderSnapshot
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&wake))
		resp.Body.Close()
		require.NotNil(t, wake.Run)
		require.Equal(t, run.ID, wake.Run.ID)
	case <-time.After(5 * time.Second):
		t.Fatal("waiting task missed a Start from another client")
	}
	same, _ := f.startCoder()
	require.Equal(t, run.ID, same.ID)
	f.human("POST", "/start", start, 200, nil)
	changed := start
	changed.Branch = "feature/other"
	f.human("POST", "/start", changed, 409, nil)
	require.Equal(t, run.ID.String(), run.TurnID)
	var pending struct{ Runs []analytics.CoderRun }
	f.worker("GET", "runs", nil, 200, &pending)
	require.Len(t, pending.Runs, 1)
	f.update(run, "preparing")
	f.update(run, "working")
	tool := analytics.CoderEntry{Key: "call/1", TurnID: run.TurnID, Kind: "tool", Tool: "bash", Input: json.RawMessage(`{"command":"go test ./...","workdir":"backend"}`), Status: "running"}
	f.update(run, "", tool)
	snap := f.snapshot("")
	require.Len(t, snap.Entries, 1)
	seq := snap.Entries[0].Seq
	tool.Output = "progress while running"
	update := analytics.CoderUpdate{OperationID: uuid.New(), TurnID: run.TurnID, Entries: []analytics.CoderEntry{tool}}
	f.worker("POST", "runs/"+run.ID.String()+"/updates", update, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/updates", update, 200, nil)
	delta := f.snapshot(fmt.Sprintf("?run_id=%s&after_seq=%d&cursor=%s&wait_ms=15000", run.ID, seq, snap.Cursor))
	require.Len(t, delta.Entries, 1)
	require.Equal(t, seq, delta.Entries[0].FirstSeq)
	require.Equal(t, tool.Output, delta.Entries[0].Output)
	// A restarted worker has a new transport UUID and may serialize the same
	// native arguments in a different order. Both entry and task cursors are stable.
	semantic := tool
	semantic.Input = json.RawMessage(`{ "workdir": "backend", "command": "go test ./..." }`)
	f.update(run, "", semantic)
	replay := f.snapshot(fmt.Sprintf("?run_id=%s&after_seq=%d", run.ID, delta.Entries[0].Seq))
	require.Empty(t, replay.Entries)
	require.Equal(t, delta.Cursor, replay.Cursor)
	tool.Output = strings.Repeat("1234567890", 1000)
	tool.Truncated = true
	tool.Body = strings.Repeat("diff", 3000)
	f.update(run, "", tool)
	delta = f.snapshot(fmt.Sprintf("?run_id=%s&after_seq=%d", run.ID, delta.Entries[0].Seq))
	require.Len(t, delta.Entries, 1)
	summary := delta.Entries[0]
	require.True(t, summary.DetailsDeferred)
	require.True(t, summary.Truncated)
	require.Empty(t, summary.Output)
	require.Empty(t, summary.Body)
	require.JSONEq(t, string(tool.Input), string(summary.Input))
	var detail struct{ Entry analytics.CoderEntry }
	entryPath := "/entry?run_id=" + run.ID.String() + "&key=" + url.QueryEscape(tool.Key)
	f.human("GET", entryPath, nil, 200, &detail)
	require.False(t, detail.Entry.DetailsDeferred)
	require.Equal(t, summary.Seq, detail.Entry.Seq)
	require.Equal(t, tool.Output, detail.Entry.Output)
	stale := tool
	stale.Output, stale.Body, stale.Input = "", "", nil
	f.update(run, "", stale)
	f.human("GET", entryPath, nil, 200, &detail)
	require.Equal(t, tool.Output, detail.Entry.Output)
	require.Equal(t, tool.Body, detail.Entry.Body)
	// Native output may contain text that older workers used as a mask.
	literal := tool
	literal.Input = json.RawMessage(`"[sensitive content omitted]"`)
	literal.Output = "Using change: **some-123**\nAuthorization: Bearer example-123"
	literal.Body = "literal [redacted]"
	f.update(run, "", literal)
	f.human("GET", entryPath, nil, 200, &detail)
	require.JSONEq(t, string(literal.Input), string(detail.Entry.Input))
	require.Equal(t, literal.Body, detail.Entry.Body)
	require.Equal(t, literal.Output, detail.Entry.Output)
	f.update(run, "", tool)
	detail.Entry = analytics.CoderEntry{}
	f.human("GET", entryPath, nil, 200, &detail)
	require.JSONEq(t, string(tool.Input), string(detail.Entry.Input))
	require.Equal(t, tool.Body, detail.Entry.Body)
	require.Equal(t, tool.Output, detail.Entry.Output)
	f.call("GET", "/api/coder/tasks/"+uuid.NewString()+entryPath, f.humanToken, "", nil, 404, nil)
	question := analytics.CoderEntry{Key: "q/native", Kind: "question", QuestionID: "native", TurnID: run.TurnID, Status: "pending", Questions: []analytics.CoderQuestionItem{{Question: "Which target?", Options: []analytics.Option{{Label: "backend"}}}}}
	f.update(run, "waiting", question)
	answer := analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "answer", QuestionID: "native", TurnID: run.TurnID, Answers: [][]string{{"backend"}}}
	f.human("POST", "/inputs", answer, 200, nil)
	f.human("POST", "/inputs", answer, 200, nil)
	answer.OperationID = uuid.New()
	f.human("POST", "/inputs", answer, 409, nil)
	question.Status = "answered"
	f.update(run, "working", question)
	behind := f.snapshot("")
	for _, item := range behind.Entries {
		if item.Kind == "question" {
			require.Equal(t, answer.Answers, item.Answers)
		}
	}
	pause := analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "pause", TurnID: run.TurnID}
	f.human("POST", "/inputs", pause, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), Phase: "publishing", TurnID: run.TurnID}, 409, nil)
	f.update(run, "paused")
	f.human("POST", "/inputs", analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "prompt", Body: "correct this"}, 200, nil)
	f.human("POST", "/inputs", analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "prompt", Body: "second tab raced"}, 409, nil)
	var inputs struct{ Inputs []analytics.CoderInput }
	f.worker("GET", "runs/"+run.ID.String()+"/inputs", nil, 200, &inputs)
	require.Len(t, inputs.Inputs, 3)
	require.Equal(t, "prompt", inputs.Inputs[2].Kind)
	run.TurnID = inputs.Inputs[2].ID.String()
	f.update(run, "working")
	f.human("POST", "/inputs", pause, 200, nil)
	require.Equal(t, "working", f.snapshot("").Run.Phase)
	f.update(run, "publishing")
	sha := strings.Repeat("1", 40)
	base := strings.Repeat("0", 40)
	pub := analytics.CoderPublication{ID: uuid.New(), RunID: run.ID, TaskID: run.TaskID, ChangeName: run.ChangeName, VerifiedAt: time.Now().UTC(), Repositories: []analytics.CoderRepository{{Name: "backend", Role: "code", ProjectURL: "https://gitlab.example/team/backend", Branch: run.Branch, BaseSHA: base, CommitSHA: sha}, {Name: "frontend", Role: "code", ProjectURL: "https://gitlab.example/team/frontend", Branch: run.Branch, BaseSHA: base, CommitSHA: sha}, {Name: "openspec", Role: "openspec", ProjectURL: "https://gitlab.example/team/openspec", Branch: run.Branch, BaseSHA: base, CommitSHA: sha}}}
	published := analytics.CoderUpdate{OperationID: uuid.New(), Phase: "ready_for_review", TurnID: run.TurnID, Publication: &pub}
	f.worker("POST", "runs/"+run.ID.String()+"/updates", published, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/updates", published, 200, nil)
	snap = f.snapshot("")
	require.Equal(t, "finalizing", snap.Run.Phase)
	published.OperationID = uuid.New()
	f.worker("POST", "runs/"+run.ID.String()+"/updates", published, 200, nil)
	require.Equal(t, int64(3), snap.Run.InputSeq)
	require.Len(t, snap.Publications, 1)
	require.Len(t, snap.Publications[0].Repositories, 3)
	migration, err := os.ReadFile("../../migrations/2026-11-26-coder.sql")
	require.NoError(t, err)
	_, err = f.pool.Exec(context.Background(), string(migration))
	require.NoError(t, err)
	require.Equal(t, run.ID, f.snapshot("").Run.ID)
	reset := analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "reset"}
	f.human("POST", "/inputs", reset, 200, nil)
	f.human("POST", "/start", analytics.CoderStart{OperationID: uuid.New(), ChangeName: "add-alert", Branch: run.Branch}, 409, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), Phase: "completed", TurnID: run.TurnID}, 409, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/reset-complete", struct{}{}, 200, nil)
	after := f.snapshot("")
	require.Nil(t, after.Run)
	require.Empty(t, after.Entries)
	require.Len(t, after.Publications, 1)
	newRun, _ := f.startCoder()
	require.NotEqual(t, run.ID, newRun.ID)
	f.human("POST", "/start", start, 409, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/reset-complete", struct{}{}, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/updates", published, 200, nil)
	var stored analytics.CoderPublication
	f.human("GET", "/publications/"+pub.ID.String(), nil, 200, &stored)
	require.Equal(t, pub.Repositories, stored.Repositories)
	// The worker had verified a later handoff before Reset; its first report arrives now.
	late := pub
	late.ID = uuid.New()
	late.Repositories = append([]analytics.CoderRepository(nil), pub.Repositories...)
	late.Repositories[0].CommitSHA = strings.Repeat("2", 40)
	delivery := analytics.CoderUpdate{OperationID: uuid.New(), Phase: "ready_for_review", TurnID: run.TurnID, Publication: &late}
	f.worker("POST", "runs/"+run.ID.String()+"/updates", delivery, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/updates", delivery, 200, nil)
	late.Repositories[0].CommitSHA = base
	f.worker("POST", "runs/"+run.ID.String()+"/updates", delivery, 409, nil)
	f.human("GET", entryPath, nil, 404, nil)
	latest := f.snapshot("")
	require.Len(t, latest.Publications, 2)
	require.Equal(t, newRun.ID, latest.Run.ID)
	require.Equal(t, "queued", latest.Run.Phase)
	f.epochHeader = "24"
	f.worker("GET", "runs", nil, 409, nil)
	f.cfg.OpenSpecAnalyticsEnabled = false
	f.human("GET", "", nil, 403, nil)
}

func TestCoderFinalizesAfterVerifiedPublication(t *testing.T) {
	f := newCoderFixture(t)
	const change = "TEST-trade-requisite-created-console-log"
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{change}}, 200, nil)
	require.Equal(t, []string{change}, f.snapshot("").Catalog.Changes)
	start := analytics.CoderStart{OperationID: uuid.New(), ChangeName: change, Branch: "feature/dev-1-trade-log"}
	var started struct{ Run analytics.CoderRun }
	f.human("POST", "/start", start, 200, &started)
	run := started.Run
	require.Equal(t, change, run.ChangeName)
	path := "runs/" + run.ID.String()
	f.worker("POST", path+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), Phase: "preparing", Slot: "A", TurnID: run.TurnID}, 200, nil)
	f.update(run, "working")
	f.update(run, "publishing")
	complete := analytics.CoderUpdate{OperationID: uuid.New(), Phase: "completed", TurnID: run.TurnID}
	f.worker("POST", path+"/updates", complete, 409, nil)
	f.worker("POST", path+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), Phase: "finalizing", TurnID: run.TurnID}, 400, nil)
	pub := analytics.CoderPublication{ID: run.ID, RunID: run.ID, TaskID: run.TaskID, ChangeName: run.ChangeName, VerifiedAt: time.Now().UTC(),
		Repositories: []analytics.CoderRepository{{Name: "openspec", Role: "openspec", ProjectURL: "https://gitlab.example/team/openspec", Branch: run.Branch, BaseSHA: strings.Repeat("1", 40), CommitSHA: strings.Repeat("2", 40)}}}
	entry := analytics.CoderEntry{Key: "turn/" + run.TurnID, TurnID: run.TurnID, Kind: "turn", Status: "completed", Title: "Apply " + change}
	verified := analytics.CoderUpdate{OperationID: uuid.New(), Phase: "finalizing", TurnID: run.TurnID, Publication: &pub, Entries: []analytics.CoderEntry{entry}}
	f.worker("POST", path+"/updates", verified, 200, nil)
	snapshot := f.snapshot("")
	require.Equal(t, "finalizing", snapshot.Run.Phase)
	require.Equal(t, "A", snapshot.Run.Slot)
	require.NotNil(t, snapshot.Worker)
	require.Len(t, snapshot.Publications, 1)
	require.Equal(t, change, snapshot.Publications[0].ChangeName)
	// Recreate an upgrade from a published run with an undispatched follow-up.
	applyMigration := func(name string) {
		t.Helper()
		migration, err := os.ReadFile("../../migrations/" + name)
		require.NoError(t, err)
		_, err = f.pool.Exec(t.Context(), string(migration))
		require.NoError(t, err)
	}
	applyMigration("2026-11-27-coder-recovery.sql")
	f.queryExec("UPDATE coder_run SET phase='paused' WHERE id=$1", run.ID)
	f.human("POST", "/inputs", analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "prompt", Body: "queued before upgrade"}, 200, nil)
	f.queryExec("UPDATE coder_run SET phase='ready_for_review' WHERE id=$1", run.ID)
	applyMigration("2026-11-27-coder-slot-finalization.sql")
	snapshot = f.snapshot("")
	require.Equal(t, "finalizing", snapshot.Run.Phase)
	require.Equal(t, "A", snapshot.Run.Slot)
	require.Len(t, snapshot.Entries, 2)
	require.Equal(t, "cancelled", snapshot.Entries[1].Status)
	require.Equal(t, "queued before upgrade", snapshot.Entries[1].Body)
	checkInputsClosed := func() {
		t.Helper()
		for _, kind := range []string{"prompt", "pause"} {
			req := analytics.CoderSubmit{RunID: run.ID, TurnID: run.TurnID, OperationID: uuid.New(), Kind: kind}
			if kind == "prompt" {
				req.Body = "don't reopen the published turn"
			}
			f.human("POST", "/inputs", req, 409, nil)
		}
	}
	checkInputsClosed()
	wrongTurn := complete
	wrongTurn.TurnID = uuid.NewString()
	f.worker("POST", path+"/updates", wrongTurn, 409, nil)
	// Feature disablement cannot leave an already-published slot allocated.
	f.cfg.OpenSpecAnalyticsEnabled = false
	var listed struct{ Runs []analytics.CoderRun }
	f.worker("GET", "runs", nil, 200, &listed)
	require.Len(t, listed.Runs, 1)
	require.Equal(t, "finalizing", listed.Runs[0].Phase)
	f.worker("GET", path, nil, 200, nil)
	f.worker("POST", path+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), Phase: "working", TurnID: run.TurnID}, 403, nil)
	f.update(run, "", entry) // in-flight timeline batch before release
	f.worker("POST", path+"/updates", complete, 200, nil)
	f.worker("POST", path+"/updates", complete, 200, nil)
	f.worker("GET", "runs", nil, 200, &listed)
	require.Empty(t, listed.Runs)
	f.cfg.OpenSpecAnalyticsEnabled = true
	checkInputsClosed()
	// Neither an on-wire replay nor rerunning the cutover can reopen a terminal run.
	verified.OperationID = uuid.New()
	f.worker("POST", path+"/updates", verified, 200, nil)
	for _, phase := range []string{"working", "blocked"} {
		f.worker("POST", path+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), Phase: phase, TurnID: run.TurnID}, 409, nil)
	}
	applyMigration("2026-11-27-coder-recovery.sql")
	applyMigration("2026-11-27-coder-slot-finalization.sql")
	completed := f.snapshot("")
	require.Equal(t, "completed", completed.Run.Phase)
	require.Empty(t, completed.Run.Slot)
	require.Nil(t, completed.Worker)
	require.Equal(t, snapshot.Entries, completed.Entries)
	require.Equal(t, snapshot.Publications, completed.Publications)
	// A fresh Msgnr service can render the completed card from PostgreSQL alone.
	reopened, err := analytics.NewService(f.pool, f.cfg, zap.NewNop()).CoderTask(t.Context(), f.task, f.flowEnv.human, uuid.Nil, 0)
	require.NoError(t, err)
	require.Equal(t, "completed", reopened.Run.Phase)
	require.Nil(t, reopened.Worker)
	require.Equal(t, completed.Entries, reopened.Entries)
	require.Len(t, reopened.Publications, 1)
	require.Equal(t, completed.Publications[0].ID, reopened.Publications[0].ID)
	require.Equal(t, completed.Publications[0].Repositories, reopened.Publications[0].Repositories)
	// The slot's former worker can be offline when the operator resets the card.
	f.queryExec("UPDATE analytics_pool SET received_at=clock_timestamp()-interval '1 hour' WHERE pool_id=$1", f.poolID)
	reset := analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "reset"}
	f.human("POST", "/inputs", reset, 200, nil)
	f.human("POST", "/inputs", reset, 200, nil)
	cleared := f.snapshot("")
	require.Nil(t, cleared.Run)
	require.Empty(t, cleared.Entries)
	require.Equal(t, completed.Publications, cleared.Publications)
	f.queryExec("UPDATE analytics_pool SET received_at=clock_timestamp() WHERE pool_id=$1", f.poolID)
	start.OperationID = uuid.New()
	f.human("POST", "/start", start, 200, &started)
	f.human("POST", "/inputs", reset, 200, nil)
	require.Equal(t, started.Run.ID, f.snapshot("").Run.ID)
}

func TestCoderQueueBeforePoolReplacement(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	queued, _ := f.startCoder()
	f.poolID = uuid.New()
	f.epochHeader = f.register(f.poolID.String(), "1", 200)
	var listed struct{ Runs []analytics.CoderRun }
	f.worker("GET", "runs", nil, 200, &listed)
	require.Len(t, listed.Runs, 1)
	require.Equal(t, queued.ID, listed.Runs[0].ID)
	f.human("POST", "/inputs", analytics.CoderSubmit{OperationID: uuid.New(), RunID: queued.ID, Kind: "reset"}, 200, nil)
	f.worker("POST", "runs/"+queued.ID.String()+"/reset-complete", struct{}{}, 200, nil)
	require.Nil(t, f.snapshot("").Run)

	report := map[string]any{"pool_id": f.poolID, "epoch": f.epochHeader, "sequence": "1", "snapshot": map[string]any{"capacity": 0, "available": 0, "slots": []any{}, "queue": []any{}, "resets": []any{}}}
	f.call("POST", botPool+"/exchange", f.botToken, "", report, 200, nil)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	claimed, _ := f.startCoder()
	f.update(claimed, "preparing")
	f.poolID = uuid.New()
	f.epochHeader = f.register(f.poolID.String(), "1", 200)
	f.worker("GET", "runs", nil, 200, &listed)
	require.Empty(t, listed.Runs)
	f.worker("GET", "runs/"+claimed.ID.String(), nil, 403, nil)
}

func TestCoderRetiredPoolResetRequiresOperatorCleanup(t *testing.T) {
	f := newCoderFixture(t)
	admin := f.adminToken("admin")
	catalog := analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}
	f.worker("POST", "catalog", catalog, 200, nil)
	run, start := f.startCoder()
	for _, phase := range []string{"preparing", "working", "publishing"} {
		f.update(run, phase)
	}
	pub := analytics.CoderPublication{ID: uuid.New(), RunID: run.ID, TaskID: f.task, ChangeName: run.ChangeName, VerifiedAt: time.Now().UTC(),
		Repositories: []analytics.CoderRepository{{Name: "openspec", Role: "openspec", ProjectURL: "https://gitlab.example/spec",
			Branch: run.Branch, BaseSHA: strings.Repeat("a", 40), CommitSHA: strings.Repeat("b", 40)}}}
	f.worker("POST", "runs/"+run.ID.String()+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), TurnID: run.TurnID, Publication: &pub}, 200, nil)

	req := analytics.CoderCleanupConfirmation{RunID: run.ID, PoolID: f.poolID, CleanupConfirmed: true}
	confirm := func(token string, request analytics.CoderCleanupConfirmation, status int) {
		t.Helper()
		f.call("POST", f.path+"/confirm-cleanup", token, "", request, status, nil)
	}
	f.human("POST", "/inputs", analytics.CoderSubmit{OperationID: uuid.New(), RunID: run.ID, Kind: "reset"}, 200, nil)
	// Even a long-dead heartbeat cannot establish that the previous checkout was removed.
	f.queryExec("UPDATE analytics_pool SET received_at=now()-interval '1 hour' WHERE pool_id=$1", f.poolID)
	confirm(admin, req, 409)
	dead := f.snapshot("")
	require.Equal(t, "stale", dead.Worker.State)
	require.Equal(t, "resetting", dead.Run.Phase)
	f.poolID = uuid.New()
	f.epochHeader = f.register(f.poolID.String(), "1", 200)
	replacementReport := map[string]any{"pool_id": f.poolID, "epoch": f.epochHeader, "sequence": "1", "snapshot": map[string]any{"capacity": 0, "available": 0, "slots": []any{}, "queue": []any{}, "resets": []any{}}}
	f.call("POST", botPool+"/exchange", f.botToken, "", replacementReport, 200, nil)
	f.worker("POST", "catalog", catalog, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/reset-complete", struct{}{}, 403, nil)
	f.human("POST", "/start", analytics.CoderStart{OperationID: uuid.New(), ChangeName: start.ChangeName, Branch: start.Branch}, 409, nil)
	snap := f.snapshot("")
	require.Equal(t, "retired", snap.Worker.State)
	require.Equal(t, req.PoolID, *snap.Worker.PoolID)
	require.False(t, snap.Worker.CanConfirmCleanup)
	var adminSnap analytics.CoderSnapshot
	f.call("GET", f.path, admin, "", nil, 200, &adminSnap)
	require.True(t, adminSnap.Worker.CanConfirmCleanup)
	confirm(f.humanToken, req, 403)
	wrong := req
	wrong.CleanupConfirmed = false
	confirm(admin, wrong, 400)
	wrong = req
	wrong.PoolID = f.poolID
	confirm(admin, wrong, 409)
	f.call("POST", "/api/coder/tasks/"+uuid.NewString()+"/confirm-cleanup", admin, "", req, 404, nil)

	confirm(admin, req, 200)
	clean := f.snapshot("")
	require.Nil(t, clean.Run)
	require.Nil(t, clean.Worker)
	require.Len(t, clean.Publications, 1)
	require.Equal(t, pub.ID, clean.Publications[0].ID)
	var attested bool
	err := f.pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM coder_receipt r JOIN users u ON u.id=r.cleanup_confirmed_by
		WHERE r.kind='reset' AND r.scope_id=$1 AND r.operation_id=$2 AND r.task_id=$3
		AND r.cleanup_confirmed_at IS NOT NULL AND u.email='admin@flow.invalid')`, req.PoolID, req.RunID, f.task).Scan(&attested)
	require.NoError(t, err)
	require.True(t, attested)

	next, _ := f.startCoder()
	confirm(admin, req, 200)
	f.human("POST", "/start", start, 409, nil)
	require.Equal(t, next.ID, f.snapshot("").Run.ID)
}

func TestCoderWorkerHeartbeatExpiresDuringTaskPoll(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	f.update(run, "preparing")
	f.update(run, "working")
	f.queryExec("UPDATE analytics_pool SET received_at=clock_timestamp()-interval '13 seconds' WHERE pool_id=$1", f.poolID)
	fresh := f.snapshot("")
	require.Equal(t, "fresh", fresh.Worker.State)
	require.Positive(t, fresh.Worker.FreshForMS)
	require.Equal(t, f.poolID, *fresh.Worker.PoolID)
	filter := "?run_id=" + run.ID.String() + "&wait_ms=10000&cursor="
	started := time.Now()
	stale := f.snapshot(filter + fresh.Cursor)
	require.Equal(t, "stale", stale.Worker.State)
	require.Zero(t, stale.Worker.FreshForMS)
	require.Equal(t, "working", stale.Run.Phase)
	require.NotEqual(t, fresh.Cursor, stale.Cursor)
	require.Less(t, time.Since(started), 8*time.Second)
	// A new heartbeat restores the same run and timeline without a worker update.
	f.queryExec("UPDATE analytics_pool SET received_at=clock_timestamp() WHERE pool_id=$1", f.poolID)
	fresh = f.snapshot(filter + stale.Cursor)
	require.Equal(t, "fresh", fresh.Worker.State)
	require.Equal(t, run.ID, fresh.Run.ID)
}

func TestCoderConflictBlocksConversationUntilReset(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	f.update(run, "preparing")
	f.update(run, "working")
	f.update(run, "failed") // A retained conflict reported by the previous worker.
	warning := analytics.CoderEntry{Key: "conflict", TurnID: run.TurnID, Kind: "error", Title: "Resolve the conflict in backend manually."}
	f.update(run, "blocked", warning)
	snapshot := f.snapshot("")
	require.Equal(t, "blocked", snapshot.Run.Phase)
	require.Equal(t, warning.Title, snapshot.Entries[0].Title)
	for _, req := range []analytics.CoderSubmit{
		{Kind: "prompt", Body: "try again"}, {Kind: "pause"}, {Kind: "answer", QuestionID: "previous", Answers: [][]string{{"yes"}}},
	} {
		req.OperationID, req.RunID, req.TurnID = uuid.New(), run.ID, run.TurnID
		f.human("POST", "/inputs", req, 409, nil)
	}
	f.worker("POST", "runs/"+run.ID.String()+"/updates", analytics.CoderUpdate{OperationID: uuid.New(), TurnID: run.TurnID, Phase: "publishing"}, 409, nil)
	// Applying the recovery migration to an existing database must preserve blocked runs.
	migration, err := os.ReadFile("../../migrations/2026-11-27-coder-recovery.sql")
	require.NoError(t, err)
	_, err = f.pool.Exec(t.Context(), string(migration))
	require.NoError(t, err)
	require.Equal(t, "blocked", f.snapshot("").Run.Phase)
	f.human("POST", "/inputs", analytics.CoderSubmit{RunID: run.ID, OperationID: uuid.New(), Kind: "reset"}, 200, nil)
	f.worker("POST", "runs/"+run.ID.String()+"/reset-complete", struct{}{}, 200, nil)
	require.Nil(t, f.snapshot("").Run)
}

func TestCoderConfirmedStopInterruptsOpenActivities(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	f.update(run, "preparing")
	f.update(run, "working")
	started := time.Now().UTC().Truncate(time.Millisecond)
	stopped := started.Add(3 * time.Second)
	tool := analytics.CoderEntry{Key: "shell", TurnID: run.TurnID, Kind: "tool", Tool: "bash", Status: "running",
		StartedAt: &started, Output: strings.Repeat("build output\n", 1_000)}
	child := analytics.CoderEntry{Key: "child", TurnID: run.TurnID, Kind: "tool", ParentID: tool.Key, Status: "pending"}
	model := analytics.CoderEntry{Key: "model", TurnID: run.TurnID, Kind: "model", Status: "running"}
	done := analytics.CoderEntry{Key: "read", TurnID: run.TurnID, Kind: "tool", Status: "completed", FinishedAt: &started}
	f.update(run, "", tool, child, model, done)
	warn := analytics.CoderEntry{Key: "conflict", TurnID: run.TurnID, Kind: "error", Title: "Resolve the backend conflict manually."}
	f.update(run, "blocked", warn)
	before := f.snapshot("")
	require.Len(t, before.Entries, 5)
	require.Equal(t, "running", before.Entries[0].Status)
	after := fmt.Sprintf("?run_id=%s&after_seq=%d", run.ID, before.Entries[4].Seq)
	path := "runs/" + run.ID.String() + "/updates"
	confirm := analytics.CoderUpdate{OperationID: uuid.New(), Phase: "blocked", TurnID: run.TurnID, ConflictStoppedAt: &stopped}
	wrongTurn := confirm
	wrongTurn.TurnID = uuid.NewString()
	f.worker("POST", path, wrongTurn, 409, nil)
	wrongPhase := confirm
	wrongPhase.Phase = "paused"
	f.worker("POST", path, wrongPhase, 400, nil)
	require.Empty(t, f.snapshot(after).Entries)

	f.worker("POST", path, confirm, 200, nil)
	f.worker("POST", path, confirm, 200, nil)
	delta := f.snapshot(after)
	require.Len(t, delta.Entries, 3)
	for i, item := range delta.Entries {
		require.Equal(t, before.Entries[i].Key, item.Key)
		require.Equal(t, before.Entries[i].FirstSeq, item.FirstSeq)
		require.Equal(t, before.Entries[4].Seq+int64(i+1), item.Seq)
		require.Equal(t, "interrupted", item.Status)
		require.NotNil(t, item.FinishedAt)
		require.True(t, stopped.Equal(*item.FinishedAt))
	}
	require.Equal(t, tool.Key, delta.Entries[1].ParentID)
	require.True(t, delta.Entries[0].DetailsDeferred)
	var full struct{ Entry analytics.CoderEntry }
	f.human("GET", "/entry?run_id="+run.ID.String()+"&key=shell", nil, 200, &full)
	require.Equal(t, tool.Output, full.Entry.Output)
	require.Equal(t, "interrupted", full.Entry.Status)

	confirm.OperationID = uuid.New()
	f.worker("POST", path, confirm, 200, nil)
	late := child
	late.Key = "delayed-call"
	f.update(run, "", tool, late)
	latest := f.snapshot("")
	require.Equal(t, delta.Cursor, latest.Cursor)
	require.Len(t, latest.Entries, 5)
	require.Equal(t, "completed", latest.Entries[0].Status) // the completed read kept its sequence

	full.Entry = analytics.CoderEntry{}
	f.human("GET", "/entry?run_id="+run.ID.String()+"&key=shell", nil, 200, &full)
	require.Equal(t, "interrupted", full.Entry.Status)
	require.True(t, stopped.Equal(*full.Entry.FinishedAt))
	require.Equal(t, tool.Output, full.Entry.Output)
}

func TestCoderLateGitFailureCorrectsCompletedTool(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	f.update(run, "preparing")
	f.update(run, "working")
	tool := analytics.CoderEntry{Key: "native/git", Kind: "tool", Tool: "bash", TurnID: run.TurnID, Status: "completed", Output: "fatal: not a git repository"}
	f.update(run, "", tool)
	initial := f.snapshot("")
	require.Len(t, initial.Entries, 1)
	tool.Status = "failed"
	f.update(run, "blocked", tool)
	tool.Status = "completed"
	f.update(run, "", tool)
	delta := f.snapshot(fmt.Sprintf("?run_id=%s&after_seq=%d", run.ID, initial.Entries[0].Seq))
	require.Len(t, delta.Entries, 1)
	require.Equal(t, initial.Entries[0].FirstSeq, delta.Entries[0].FirstSeq)
	require.Equal(t, "failed", delta.Entries[0].Status)
	require.Equal(t, tool.Output, delta.Entries[0].Output)
}
