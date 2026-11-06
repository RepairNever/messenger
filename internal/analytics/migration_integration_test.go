//go:build integration

package analytics

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestIntegration_AnalyticsStorageCutover(t *testing.T) {
	e := setupAnalytics(t)
	ctx := context.Background()
	description := "Keep the original task"
	taskID := e.task(t, &description)
	wantTables := []string{
		"analytics_admin_action", "analytics_dm_outbox", "analytics_entry", "analytics_input",
		"analytics_pool", "analytics_question", "analytics_receipt", "analytics_session",
	}
	checkTables := func() {
		t.Helper()
		var tables []string
		err := e.pool.QueryRow(ctx, `SELECT array_agg(tablename::text ORDER BY tablename)
			FROM pg_tables WHERE schemaname=current_schema() AND starts_with(tablename, 'analytics_')`).Scan(&tables)
		require.NoError(t, err)
		require.Equal(t, wantTables, tables)
	}
	checkTables()

	// Recreate the legacy receipt table and keep a populated analysis on its task.
	// The cutover must discard that analysis and preserve its enclosing task.
	oldSession, err := e.svc.Start(ctx, taskID, e.actor, uuid.NewString())
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, `DROP TABLE analytics_receipt;
		CREATE TABLE analytics_request_receipt (
			actor_id uuid NOT NULL REFERENCES users(id), operation_id uuid NOT NULL,
			target text NOT NULL, payload_hash text NOT NULL, receipt jsonb NOT NULL,
			created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (actor_id,operation_id)
		)`)
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, `INSERT INTO analytics_request_receipt
		(actor_id,operation_id,target,payload_hash,receipt) VALUES ($1,$2,$3,'legacy','{}')`,
		e.actor, uuid.New(), "start/"+taskID.String())
	require.NoError(t, err)
	_, file, _, _ := runtime.Caller(0)
	sql, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "migrations", "2026-11-24-analytics.sql"))
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, string(sql))
	require.NoError(t, err)
	checkTables()

	key := uuid.NewString()
	first, err := e.svc.Start(ctx, taskID, e.actor, key)
	require.NoError(t, err)
	require.NotEqual(t, oldSession.ID, first.ID)
	require.Equal(t, &description, first.Source.Description)
	_, err = e.pool.Exec(ctx, string(sql))
	require.NoError(t, err)
	checkTables()
	replayed, err := e.svc.Start(ctx, taskID, e.actor, key)
	require.NoError(t, err)
	require.Equal(t, first, replayed)
}
