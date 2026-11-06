//go:build integration

package admin_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"

	"msgnr/internal/admin"
	"msgnr/internal/auth"
	"msgnr/internal/config"
	"msgnr/internal/events"
	packetspb "msgnr/internal/gen/proto"
	syncsvc "msgnr/internal/sync"
	"msgnr/internal/testdb"
)

func TestIntegration_MaintenanceCleanup(t *testing.T) {
	ctx := context.Background()
	pool, _ := testdb.New(t)
	cfg := &config.Config{SyncRetentionWindow: 3, BootstrapSessionTTL: 9 * time.Minute, MaxSyncBatch: 10, SyncEventLimit: 50}
	logger := zap.NewNop()
	tokens := auth.NewTokenManager("test-maintenance", time.Hour)
	sessions := auth.NewRefreshSessionRepo(pool)
	authSvc := auth.NewService(tokens, sessions, auth.NewUserRepo(pool), pool, time.Hour, logger)
	mux := http.NewServeMux()
	admin.NewHandler(admin.NewService(pool), authSvc, nil, logger, cfg).RegisterRoutes(mux)

	issueToken := func(role string) (uuid.UUID, string) {
		t.Helper()
		user := seedAdminUser(t, ctx, pool, role)
		session, err := sessions.Create(ctx, auth.CreateSessionParams{UserID: user, TokenHash: uuid.NewString(), ExpiresAt: time.Now().Add(time.Hour)})
		require.NoError(t, err)
		token, err := tokens.IssueAccessToken(user.String(), role, session.ID.String(), false)
		require.NoError(t, err)
		return user, token
	}
	adminID, adminToken := issueToken("admin")
	_, ownerToken := issueToken("owner")
	_, memberToken := issueToken("member")
	_, botToken := issueToken("bot")
	call := func(method, token string, wantStatus int) string {
		t.Helper()
		req := httptest.NewRequest(method, "/api/admin/maintenance/cleanup", nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		require.Equal(t, wantStatus, w.Code, "%s %s", method, w.Body.String())
		return w.Body.String()
	}
	exec := func(q string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, q, args...)
		require.NoError(t, err)
	}
	addEvent := func(when time.Time) int64 {
		t.Helper()
		var seq int64
		err := pool.QueryRow(ctx, `INSERT INTO workspace_events (event_type, payload, occurred_at)
			VALUES ('user_identity_updated', '{}', $1) RETURNING event_seq`, when).Scan(&seq)
		require.NoError(t, err)
		return seq
	}

	now := time.Now()
	firstExpired := addEvent(now.Add(-6 * time.Hour))
	addEvent(now.Add(-4 * time.Hour))
	lastLive := addEvent(now.Add(-2 * time.Hour))
	exec(`INSERT INTO user_sync_cursors (user_id, persisted_event_seq) VALUES ($1, $2)`, adminID, firstExpired)
	exec(`WITH channel AS (
			INSERT INTO channels (kind, visibility, name, created_by) VALUES ('channel', 'public', 'maintenance', $1) RETURNING id
		), sessions AS (
			INSERT INTO bootstrap_sessions (user_id, client_instance_id, snapshot_seq, created_at, expires_at)
			VALUES ($1, 'expired', $2, now() - INTERVAL '1 hour', now() - INTERVAL '1 second'),
			       ($1, 'live', $2, now() - INTERVAL '1 hour', now() + INTERVAL '1 hour')
			RETURNING id
		)
		INSERT INTO bootstrap_session_items (session_id, page_index, conversation_id, ordinal)
		SELECT sessions.id, 0, channel.id, 0 FROM sessions CROSS JOIN channel`, adminID, lastLive)
	exec(`INSERT INTO push_subscriptions (user_id, endpoint, key_p256dh, key_auth, created_at, last_used)
		VALUES ($1, 'https://example.test/stale', 'key', 'auth', now() - INTERVAL '60 days', now() - INTERVAL '31 days'),
		       ($1, 'https://example.test/active', 'key', 'auth', now() - INTERVAL '60 days', now() - INTERVAL '29 days')`, adminID)

	assertRows := func(wantEvents, wantSessions, wantItems, wantSubscriptions int) {
		t.Helper()
		var eventRows, sessionRows, itemRows, subscriptionRows int
		err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM workspace_events),
			(SELECT count(*) FROM bootstrap_sessions), (SELECT count(*) FROM bootstrap_session_items),
			(SELECT count(*) FROM push_subscriptions)`).Scan(&eventRows, &sessionRows, &itemRows, &subscriptionRows)
		require.NoError(t, err)
		require.Equal(t, []int{wantEvents, wantSessions, wantItems, wantSubscriptions},
			[]int{eventRows, sessionRows, itemRows, subscriptionRows}, "events, sessions, items, subscriptions")
	}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		call(method, "", http.StatusUnauthorized)
		call(method, botToken, http.StatusUnauthorized)
		call(method, memberToken, http.StatusForbidden)
	}
	for _, token := range []string{adminToken, ownerToken} {
		body := call(http.MethodGet, token, http.StatusOK)
		require.JSONEq(t, `{"workspace_event_retention_hours":3,"bootstrap_session_ttl":"9m0s","push_subscription_inactivity_days":30}`, body)
	}
	assertRows(3, 2, 2, 2)

	// Fail the last deletion and verify that earlier deletions, including cascades, roll back.
	exec(`CREATE TABLE test_push_reference (subscription_id UUID REFERENCES push_subscriptions(id))`)
	exec(`INSERT INTO test_push_reference SELECT id FROM push_subscriptions WHERE endpoint = 'https://example.test/stale'`)
	call(http.MethodPost, adminToken, http.StatusInternalServerError)
	assertRows(3, 2, 2, 2)
	exec(`DROP TABLE test_push_reference`)

	body := call(http.MethodPost, adminToken, http.StatusOK)
	require.JSONEq(t, `{"workspace_events":2,"bootstrap_sessions":1,"push_subscriptions":1}`, body)
	body = call(http.MethodPost, ownerToken, http.StatusOK)
	require.JSONEq(t, `{"workspace_events":0,"bootstrap_sessions":0,"push_subscriptions":0}`, body)
	assertRows(1, 1, 1, 1)
	var liveSeq int64
	var client, endpoint string
	err := pool.QueryRow(ctx, `SELECT (SELECT event_seq FROM workspace_events),
		(SELECT client_instance_id FROM bootstrap_sessions s JOIN bootstrap_session_items i ON s.id = i.session_id),
		(SELECT endpoint FROM push_subscriptions)`).Scan(&liveSeq, &client, &endpoint)
	require.NoError(t, err)
	require.Equal(t, lastLive, liveSeq)
	require.Equal(t, "live", client)
	require.Equal(t, "https://example.test/active", endpoint)

	syncer := syncsvc.NewService(pool, cfg, events.NewStore(pool), nil)
	cursor, err := syncer.GetPersistedCursor(ctx, adminID)
	require.NoError(t, err)
	require.Equal(t, firstExpired, cursor)
	res, err := syncer.SyncSince(ctx, auth.Principal{UserID: adminID}, &packetspb.SyncSinceRequest{AfterSeq: cursor})
	require.NoError(t, err)
	require.True(t, res.GetNeedFullBootstrap())
	require.Equal(t, packetspb.SyncBootstrapReason_SYNC_BOOTSTRAP_REASON_GAP_OUT_OF_RETENTION, res.GetNeedFullBootstrapReason())
	require.Greater(t, addEvent(now), lastLive)
}
