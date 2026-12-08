//go:build integration

package calendar

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"msgnr/internal/analytics"
	"msgnr/internal/auth"
	"msgnr/internal/config"
	"msgnr/internal/gen/queries"
	"msgnr/internal/testdb"
)

func TestCalendarRollout(t *testing.T) {
	pool, _ := testdb.New(t)
	ctx := context.Background()
	t.Run("upgrade existing users with the dated migration", func(t *testing.T) {
		conn, err := pool.Acquire(ctx)
		require.NoError(t, err)
		defer conn.Release()
		_, err = conn.Exec(ctx, "CREATE SCHEMA calendar_upgrade; SET search_path = calendar_upgrade; CREATE TABLE users (id uuid PRIMARY KEY)")
		require.NoError(t, err)
		defer conn.Exec(ctx, "RESET search_path")
		var existing uuid.UUID
		require.NoError(t, conn.QueryRow(ctx, "INSERT INTO users VALUES (gen_random_uuid()) RETURNING id").Scan(&existing))
		migration, err := os.ReadFile("../../migrations/2026-11-29-calendars.sql")
		require.NoError(t, err)
		_, err = conn.Exec(ctx, string(migration))
		require.NoError(t, err)
		var personal uuid.UUID
		require.NoError(t, conn.QueryRow(ctx, "INSERT INTO calendars(author_id,kind,name,color) VALUES ($1,'personal','Personal','iris') RETURNING id", existing).Scan(&personal))
		_, err = conn.Exec(ctx, string(migration))
		require.NoError(t, err)
		_, err = conn.Exec(ctx, "INSERT INTO calendar_events(calendar_id,title,color,start_date,end_date) VALUES ($1,'Legacy','iris','2026-11-29','2026-11-29')", personal)
		require.NoError(t, err)
		revisions, err := os.ReadFile("../../migrations/2026-11-30-calendar-event-revisions.sql")
		require.NoError(t, err)
		_, err = conn.Exec(ctx, string(revisions))
		require.NoError(t, err)
		var revision int
		require.NoError(t, conn.QueryRow(ctx, "SELECT revision FROM calendar_events WHERE calendar_id=$1", personal).Scan(&revision))
		require.Equal(t, 1, revision)
		var visible uuid.UUID
		require.NoError(t, conn.QueryRow(ctx, "SELECT calendar_id FROM calendar_access WHERE viewer_id=$1", existing).Scan(&visible))
		require.Equal(t, personal, visible)
	})

	svc := auth.NewService(auth.NewTokenManager("calendar-integration-secret", time.Hour), auth.NewRefreshSessionRepo(pool), auth.NewUserRepo(pool), pool, time.Hour, zap.NewNop())
	account := func(role string) (uuid.UUID, string) {
		email := uuid.NewString() + "@example.test"
		hash, err := auth.HashPassword("calendar-test-password")
		require.NoError(t, err)
		var id uuid.UUID
		err = pool.QueryRow(ctx, "INSERT INTO users(email,password_hash,role) VALUES ($1,$2,$3) RETURNING id", email, hash, role).Scan(&id)
		require.NoError(t, err)
		pair, _, err := svc.Login(ctx, email, "calendar-test-password", "calendar-test", "127.0.0.1")
		require.NoError(t, err)
		return id, pair.AccessToken
	}
	_, alice := account("member")
	bobID, bob := account("admin")
	_, outside := account("owner")
	var mux *http.ServeMux
	deploy := func(shared bool) {
		mux = http.NewServeMux()
		h := NewHandler(pool, svc, shared, zap.NewNop())
		t.Cleanup(func() { h.db.Close() })
		h.RegisterRoutes(mux)
		analytics.NewHandler(analytics.NewService(pool, &config.Config{UserCalendarsEnabled: shared}, zap.NewNop()), svc).RegisterRoutes(mux)
		req := httptest.NewRequest(http.MethodGet, "/api/features", nil)
		req.Header.Set("Authorization", "Bearer "+alice)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		require.Equal(t, 200, w.Code)
		var flags map[string]any
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &flags))
		require.Equal(t, shared, flags["user_calendars"])
	}
	call := func(method, path, token string, body any, code int) []byte {
		t.Helper()
		data, err := json.Marshal(body)
		require.NoError(t, err)
		req := httptest.NewRequest(method, path, bytes.NewReader(data))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		require.Equal(t, code, w.Code, "%s %s: %s", method, path, w.Body.String())
		return w.Body.Bytes()
	}
	list := func(token string) []queries.CalendarListRow {
		t.Helper()
		var rows []queries.CalendarListRow
		require.NoError(t, json.Unmarshal(call("GET", "/api/calendars", token, nil, 200), &rows))
		return rows
	}
	const base = "/api/calendar/events"
	const week = base + "?from=2026-11-23&until=2026-11-30&timezone=Europe%2FIstanbul"
	dated := func(cal uuid.UUID, title string) map[string]any {
		return map[string]any{"calendar_id": cal, "title": title, "color": "fern", "start_date": "2026-11-22", "end_date": "2026-11-24"}
	}
	create := func(cal uuid.UUID, title string) event {
		t.Helper()
		var e event
		require.NoError(t, json.Unmarshal(call("POST", base, alice, dated(cal, title), 201), &e))
		return e
	}
	deploy(false)
	call("GET", "/api/calendars", "", nil, 401)
	personal := list(alice)
	require.Len(t, personal, 1)
	require.Equal(t, "personal", personal[0].Kind)
	require.Equal(t, personal[0].ID, list(alice)[0].ID)
	private := create(personal[0].ID, "Private appointment")
	privateURL := base + "/" + private.ID.String()
	require.Contains(t, string(call("GET", week, alice, nil, 200)), "Private appointment")
	require.JSONEq(t, "[]", string(call("GET", week, bob, nil, 200)))
	var personalCount int
	require.NoError(t, pool.QueryRow(ctx, "SELECT count(*) FROM calendars WHERE author_id=$1 AND kind='personal'", bobID).Scan(&personalCount))
	require.Equal(t, 1, personalCount)
	call("GET", privateURL, bob, nil, 404)
	t.Run("a skipped midnight keeps late appointments on the preceding day", func(t *testing.T) {
		const zone = "&timezone=America%2FSantiago"
		insert := func(title, start, end string) {
			call("POST", base, alice, map[string]any{
				"calendar_id": personal[0].ID, "title": title, "color": "iris",
				"starts_at": start, "ends_at": end,
			}, 201)
		}
		insert("Late appointment", "2026-09-05T23:30:00-04:00", "2026-09-06T01:00:00-03:00")
		insert("After midnight jump", "2026-09-06T01:00:00-03:00", "2026-09-06T01:30:00-03:00")
		var previous, next []event
		require.NoError(t, json.Unmarshal(call("GET", base+"?from=2026-09-05&until=2026-09-06"+zone, alice, nil, 200), &previous))
		require.NoError(t, json.Unmarshal(call("GET", base+"?from=2026-09-06&until=2026-09-07"+zone, alice, nil, 200), &next))
		require.Len(t, previous, 1)
		require.Equal(t, "Late appointment", previous[0].Title)
		require.Len(t, next, 1)
		require.Equal(t, "After midnight jump", next[0].Title)
	})
	t.Run("a skipped local date returns only civil-date events", func(t *testing.T) {
		call("POST", base, alice, map[string]any{
			"calendar_id": personal[0].ID, "title": "Dateline crossing", "color": "iris",
			"starts_at": "2011-12-30T09:00:00Z", "ends_at": "2011-12-30T11:00:00Z",
		}, 201)
		call("POST", base, alice, map[string]any{
			"calendar_id": personal[0].ID, "title": "All day", "color": "iris",
			"start_date": "2011-12-30", "end_date": "2011-12-30",
		}, 201)
		var rows []event
		require.NoError(t, json.Unmarshal(call("GET", base+"?from=2011-12-30&until=2011-12-31&timezone=Pacific%2FApia", alice, nil, 200), &rows))
		require.Len(t, rows, 1)
		require.Equal(t, "All day", rows[0].Title)
	})
	t.Run("two editors cannot overwrite a newer revision", func(t *testing.T) {
		var first, second, updated event
		require.NoError(t, json.Unmarshal(call("GET", privateURL, alice, nil, 200), &first))
		require.NoError(t, json.Unmarshal(call("GET", privateURL, alice, nil, 200), &second))
		require.Equal(t, 1, first.Revision)
		change := dated(personal[0].ID, first.Title)
		call("PUT", privateURL, alice, change, 400)
		change["revision"] = first.Revision
		change["end_date"] = "2026-11-26"
		require.NoError(t, json.Unmarshal(call("PUT", privateURL, alice, change, 200), &updated))
		require.Equal(t, 2, updated.Revision)
		call("DELETE", privateURL, alice, nil, 400)
		var deletedConflict struct{ Current event }
		require.NoError(t, json.Unmarshal(call("DELETE", privateURL+"?revision=1", alice, nil, 409), &deletedConflict))
		require.Equal(t, updated, deletedConflict.Current)
		stale := dated(personal[0].ID, "Private revised")
		stale["revision"] = second.Revision
		var conflict struct{ Current event }
		require.NoError(t, json.Unmarshal(call("PUT", privateURL, alice, stale, 409), &conflict))
		require.Equal(t, updated, conflict.Current)
		require.NoError(t, json.Unmarshal(call("GET", privateURL, alice, nil, 200), &second))
		require.Equal(t, updated, second)
		stale["end_date"] = second.EndDate
		stale["revision"] = second.Revision
		require.NoError(t, json.Unmarshal(call("PUT", privateURL, alice, stale, 200), &updated))
		require.Equal(t, "2026-11-26", updated.EndDate)
		require.Equal(t, "Private revised", updated.Title)
		require.Equal(t, 3, updated.Revision)
	})
	call("POST", "/api/calendars", alice, map[string]any{"name": "Disabled"}, 404)
	deploy(true)
	var c queries.CalendarListRow
	require.NoError(t, json.Unmarshal(call("POST", "/api/calendars", alice, map[string]any{"name": "Studio", "participants": []uuid.UUID{bobID}}, 201), &c))
	shared := create(c.ID, "Studio review")
	url := base + "/" + shared.ID.String()
	cal := "/api/calendars/" + c.ID.String()
	timed := map[string]any{"calendar_id": c.ID, "title": "Overnight", "notes": "UTC boundary", "color": "rose", "starts_at": "2026-11-22T20:30:00Z", "ends_at": "2026-11-22T21:30:00Z"}
	call("POST", base, alice, timed, 201)
	for _, token := range []string{alice, bob} {
		call("GET", url, token, nil, 200)
		require.Contains(t, string(call("GET", week, token, nil, 200)), "Overnight")
	}
	require.NotContains(t, string(call("GET", week, bob, nil, 200)), "Private")
	call("POST", base, bob, dated(c.ID, "No"), 403)
	call("PUT", url, bob, dated(c.ID, "No"), 403)
	call("DELETE", url, bob, nil, 403)
	call("GET", url, outside, nil, 404)
	call("GET", cal+"/participants", outside, nil, 404)
	members := func(ids ...uuid.UUID) any { return map[string]any{"participants": append([]uuid.UUID{}, ids...)} }
	call("PUT", cal+"/participants", bob, members(), 403)
	call("PUT", cal+"/participants", alice, members(uuid.New()), 400)
	call("GET", url, bob, nil, 200)
	call("PUT", cal+"/participants", alice, members(), 204)
	call("GET", url, bob, nil, 404)
	call("PUT", cal+"/participants", alice, map[string]any{"participants": []uuid.UUID{bobID}, "previous_participants": []uuid.UUID{bobID}}, 409)
	call("GET", url, bob, nil, 404)
	deploy(false)
	require.Len(t, list(alice), 1)
	call("GET", cal, alice, nil, 404)
	deploy(true)
	call("PUT", cal+"/participants", alice, members(bobID), 204)
	deploy(false)
	for _, token := range []string{alice, bob} {
		require.Len(t, list(token), 1)
		require.NotContains(t, string(call("GET", week, token, nil, 200)), "Studio")
		call("GET", week+"&calendar_id="+c.ID.String(), token, nil, 404)
		call("GET", cal+"/participants", token, nil, 404)
		call("PUT", cal+"/participants", token, members(), 404)
		call("GET", url, token, nil, 404)
		call("POST", base, token, dated(c.ID, "Stale create"), 404)
		call("PUT", url, token, dated(c.ID, "Stale edit"), 404)
		call("DELETE", url, token, nil, 404)
	}
	call("GET", privateURL, alice, nil, 200)
	deploy(true)
	require.Equal(t, c.ID, list(bob)[1].ID)
	call("GET", url, bob, nil, 200)
	require.Contains(t, string(call("GET", url, alice, nil, 200)), "Studio review")
	_, err := pool.Exec(ctx, "UPDATE users SET status='blocked' WHERE id=$1", bobID)
	require.NoError(t, err)
	call("PUT", cal+"/participants", alice, members(bobID), 204)
	call("PUT", cal+"/participants", alice, members(), 204)
	call("PUT", cal+"/participants", alice, members(bobID), 400)
	_, err = pool.Exec(ctx, "UPDATE users SET status='active' WHERE id=$1", bobID)
	require.NoError(t, err)
	call("DELETE", url+"?revision=1", alice, nil, 204)
	call("GET", url, bob, nil, 404)
	call("DELETE", privateURL+"?revision=3", alice, nil, 204)
}
