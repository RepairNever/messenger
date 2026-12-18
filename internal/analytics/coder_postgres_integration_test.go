//go:build integration

package analytics_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"msgnr/internal/analytics"
)

func TestCoderPostgresReportsAndShellSelection(t *testing.T) {
	f := newCoderFixture(t)
	f.worker("POST", "catalog", analytics.CoderCatalog{Available: true, Changes: []string{"add-alert"}}, 200, nil)
	run, _ := f.startCoder()
	path := "runs/" + run.ID.String()
	send := func(u analytics.CoderUpdate, want int) {
		t.Helper()
		if u.OperationID == uuid.Nil {
			u.OperationID = uuid.New()
		}
		f.worker("POST", path+"/updates", u, want, nil)
	}
	first := time.Now().UTC()
	start := analytics.CoderPostgresStatus{Slot: "A", Generation: 3, ObservedAt: first, State: "starting"}
	send(analytics.CoderUpdate{TurnID: run.TurnID, Slot: "A", Phase: "preparing", Postgres: &start}, 200)
	ready := start
	ready.State, ready.PID, ready.Port, ready.ObservedAt = "ready", 258, 34812, first.Add(time.Second)
	ready.Projects = []analytics.CoderPostgresProject{{Repository: "trade-api", Database: "trade", Role: "trade", Workdir: "/workspace/sessions/A/trade-api", State: "ready", Schemas: []string{"trade"}}}
	update := analytics.CoderUpdate{OperationID: uuid.New(), Slot: "A", Postgres: &ready}
	send(update, 200)
	snap := f.snapshot("")
	require.Equal(t, &ready, snap.Postgres)
	require.Len(t, snap.Entries, 1)
	require.Nil(t, snap.Entries[0].Postgres, "full inventory is sent once per snapshot")
	send(update, 200)
	send(analytics.CoderUpdate{Slot: "A", Postgres: &start}, 200)
	after := f.snapshot(fmt.Sprintf("?run_id=%s&after_seq=%d", run.ID, snap.Entries[0].Seq))
	require.Equal(t, &ready, after.Postgres)
	require.Empty(t, after.Entries)
	require.Equal(t, snap.Cursor, after.Cursor)
	wrong := ready
	wrong.Generation++
	send(analytics.CoderUpdate{Postgres: &wrong}, 409)
	send(analytics.CoderUpdate{Entries: []analytics.CoderEntry{{Key: "runtime/postgres", Kind: "activity", TurnID: run.TurnID}}}, 400)
	f.update(run, "working")
	selection := &analytics.CoderShellDatabase{State: "selected", Workdir: ready.Projects[0].Workdir, Repository: "trade-api", Database: "trade"}
	tool := analytics.CoderEntry{Key: "native/bash", Kind: "tool", Tool: "bash", TurnID: run.TurnID, Status: "running", ShellDatabase: selection}
	f.update(run, "", tool)
	tool.ShellDatabase = nil
	f.update(run, "", tool)
	require.Equal(t, selection, f.snapshot("").Entries[1].ShellDatabase)
	tool.ShellDatabase = &analytics.CoderShellDatabase{State: "selected", Workdir: selection.Workdir}
	send(analytics.CoderUpdate{Entries: []analytics.CoderEntry{tool}}, 400)
	confirmed := &analytics.CoderShellDatabase{State: "selected", Workdir: "/workspace/sessions/A/user-api", Repository: "user-api", Database: "user"}
	tool.ShellDatabase, tool.Status, tool.Output = confirmed, "completed", strings.Repeat("x", 10000)
	f.update(run, "", tool)
	for _, replay := range []*analytics.CoderShellDatabase{nil, selection} {
		tool.ShellDatabase = replay
		f.update(run, "", tool)
	}
	snap = f.snapshot("")
	require.Len(t, snap.Entries, 2)
	require.True(t, snap.Entries[1].DetailsDeferred)
	require.Equal(t, confirmed, snap.Entries[1].ShellDatabase)
	f.update(run, "publishing")
	pub := analytics.CoderPublication{ID: run.ID, RunID: run.ID, TaskID: run.TaskID, VerifiedAt: first, ChangeName: run.ChangeName,
		Repositories: []analytics.CoderRepository{{Name: "openspec", Role: "openspec", Branch: run.Branch, ProjectURL: "https://gitlab.example/team/specs", BaseSHA: strings.Repeat("1", 40), CommitSHA: strings.Repeat("2", 40)}}}
	send(analytics.CoderUpdate{TurnID: run.TurnID, Phase: "finalizing", Publication: &pub}, 200)
	gone := ready
	gone.State, gone.PID, gone.ObservedAt = "released", 0, first.Add(2*time.Second)
	complete := analytics.CoderUpdate{OperationID: uuid.New(), Phase: "completed", TurnID: run.TurnID, Postgres: &gone}
	send(complete, 200)
	send(complete, 200)
	require.Equal(t, &gone, f.snapshot("").Postgres)
	send(analytics.CoderUpdate{Phase: "completed", TurnID: run.TurnID, Postgres: &ready}, 409)
	f.human("POST", "/inputs", analytics.CoderSubmit{OperationID: uuid.New(), Kind: "reset", RunID: run.ID}, 200, nil)
	f.worker("POST", path+"/reset-complete", struct{}{}, 200, nil)
	newRun, _ := f.startCoder()
	require.NotEqual(t, run.ID, newRun.ID)
	send(analytics.CoderUpdate{Slot: "A", Postgres: &ready}, 404)
	require.Nil(t, f.snapshot("").Postgres)
}
