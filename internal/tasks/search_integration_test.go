//go:build integration

package tasks_test

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"msgnr/internal/tasks"
	"msgnr/internal/testdb"
)

func TestIntegration_TaskSearchDisplayedFields(t *testing.T) {
	// Exercise the shared search query on the older database used by existing installations.
	pool, _ := testdb.NewWithImage(t, "postgres:14-alpine")
	ctx := context.Background()
	svc := tasks.NewService(pool, nil)
	actor := seedUserProfile(t, ctx, pool, "creator@example.com", "Harriet Jones", "")
	secondReviewer := seedUserProfile(t, ctx, pool, "second@example.org", "Martina Garcia", "")
	reviewer := seedUserProfile(t, ctx, pool, "reviewer@example.org", "", "")
	template := seedTemplate(t, ctx, svc, "FIND", actor)
	status := seedStatus(t, ctx, svc, actor)
	dict := seedDict(t, ctx, svc)
	version, err := svc.CreateDictionaryVersion(ctx, dict.ID, []tasks.DictionaryItemInput{
		{ValueCode: "p1", ValueName: "Former priority", IsActive: true},
		{ValueCode: "p2", ValueName: "Needs review", IsActive: true},
		{ValueCode: "legacy", ValueName: "Retiring label", IsActive: true},
	}, actor)
	require.NoError(t, err)
	v := int32(version.Version)
	field := func(code, kind string) uuid.UUID {
		p := tasks.CreateFieldParams{TemplateID: template.ID, Name: code, Code: code, Type: kind, SortOrder: 1}
		if kind == "enum" || kind == "multi_enum" {
			p.EnumDictionaryID = &dict.ID
		}
		f, err := svc.CreateField(ctx, p)
		require.NoError(t, err)
		return f.ID
	}
	retired := field("retired", "text")
	instant := time.Date(2026, 7, 1, 22, 15, 42, 0, time.UTC)
	reviewers := field("reviewers", "users")
	people, err := json.Marshal([]uuid.UUID{secondReviewer, reviewer})
	require.NoError(t, err)
	target, err := svc.CreateTask(ctx, tasks.CreateTaskParams{
		TemplateID: template.ID, StatusID: status.ID, ActorID: actor, Title: "Primary task",
		FieldValues: []tasks.FieldValueInput{
			{FieldDefinitionID: field("note", "text"), ValueText: strPtr("Turbine maintenance")},
			{FieldDefinitionID: field("cost", "number"), ValueNumber: strPtr("471.58")},
			{FieldDefinitionID: field("due", "date"), ValueDate: strPtr("2030-01-09")},
			{FieldDefinitionID: field("scheduled", "datetime"), ValueDatetime: &instant},
			{FieldDefinitionID: field("owner", "user"), ValueUserID: &actor},
			{FieldDefinitionID: reviewers, ValueJSON: people},
			{FieldDefinitionID: field("priority", "enum"), ValueText: strPtr("p1"), EnumDictionaryID: &dict.ID, EnumVersion: &v},
			{FieldDefinitionID: field("tags", "multi_enum"), ValueJSON: json.RawMessage(`["p2","legacy"]`), EnumDictionaryID: &dict.ID, EnumVersion: &v},
			{FieldDefinitionID: retired, ValueText: strPtr("hidden note")},
		},
	})
	require.NoError(t, err)
	// Seed mixed historical data, then exercise the real upgrade twice.
	legacyID := "{" + strings.ToUpper(strings.ReplaceAll(secondReviewer.String(), "-", "")) + "}"
	legacy, err := json.Marshal([]any{legacyID, "unresolved-reviewer", reviewer.URN(), nil, 17, legacyID})
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE task_field_value SET value_json = $3 WHERE task_id = $1 AND field_definition_id = $2`,
		target.ID, reviewers, legacy)
	require.NoError(t, err)
	migration, err := os.ReadFile("../../migrations/2026-11-26-canonical-task-user-ids.sql")
	require.NoError(t, err)
	want, err := json.Marshal([]any{secondReviewer, "unresolved-reviewer", reviewer, nil, 17, secondReviewer})
	require.NoError(t, err)
	var migratedAt time.Time
	for i := 0; i < 2; i++ {
		_, err = pool.Exec(ctx, string(migration))
		require.NoError(t, err)
		var stored []byte
		var updatedAt time.Time
		err = pool.QueryRow(ctx, `SELECT value_json, updated_at FROM task_field_value WHERE task_id = $1 AND field_definition_id = $2`,
			target.ID, reviewers).Scan(&stored, &updatedAt)
		require.NoError(t, err)
		require.JSONEq(t, string(want), string(stored))
		if i == 0 {
			migratedAt = updatedAt
		} else {
			require.Equal(t, migratedAt, updatedAt)
		}
	}
	_, err = svc.SoftDeleteField(ctx, template.ID, retired)
	require.NoError(t, err)
	_, err = svc.CreateDictionaryVersion(ctx, dict.ID, []tasks.DictionaryItemInput{
		{ValueCode: "p1", ValueName: "Immediate action", IsActive: true},
		{ValueCode: "p2", ValueName: "Needs review", IsActive: true},
		{ValueCode: "unused", ValueName: "Unselected label", IsActive: true},
	}, actor)
	require.NoError(t, err)
	seedTask(t, ctx, svc, template.ID, status.ID, actor, "Empty task")

	display := tasks.TaskSearchDisplay{
		TimeZone: "Europe/Istanbul", DateFormats: []string{"DD.MM.YYYY"}, DateTimeFormats: []string{"DD.MM.YYYY HH24:MI:SS"},
	}
	for _, query := range []string{"BiNe", "471.58", "09.01.2030", "2030-01-09", "02.07.2026 01:15",
		"Jones", "garcia", "reviewer@example.org", "unresolved-reviewer", "immediate", "needs review", "legacy"} {
		t.Run(query, func(t *testing.T) {
			rows, err := svc.ListTasks(ctx, tasks.ListTasksParams{Search: query, SearchDisplay: display})
			require.NoError(t, err)
			assert.Equal(t, []uuid.UUID{target.ID}, taskIDs(rows.Tasks))
		})
	}
	display.NumberQuery = "471.58"
	localNumber, err := svc.ListTasks(ctx, tasks.ListTasksParams{Search: "471,58", SearchDisplay: display})
	require.NoError(t, err)
	assert.Equal(t, []uuid.UUID{target.ID}, taskIDs(localNumber.Tasks))

	localTime, err := svc.ListTasks(ctx, tasks.ListTasksParams{
		Search: "07/01/2026, 06:15 PM",
		SearchDisplay: tasks.TaskSearchDisplay{
			TimeZone: "America/New_York", DateTimeFormats: []string{`MM"/"DD"/"YYYY", "HH12":"MI" "AM`},
		},
	})
	require.NoError(t, err)
	assert.Equal(t, []uuid.UUID{target.ID}, taskIDs(localTime.Tasks))

	for _, query := range []string{"former priority", "retiring label", "unselected label", "hidden note", "creator@example.com"} {
		rows, err := svc.ListTasks(ctx, tasks.ListTasksParams{Search: query})
		require.NoError(t, err)
		assert.Zero(t, rows.GrandTotal, query)
	}
}

func TestIntegration_TaskSearchDirectCommentsAndPaging(t *testing.T) {
	pool, _ := testdb.New(t)
	ctx := context.Background()
	svc := tasks.NewService(pool, nil)
	actor := seedUser(t, ctx, pool)
	other := seedUser(t, ctx, pool)
	template := seedTemplate(t, ctx, svc, "NOTE", actor)
	status := seedStatus(t, ctx, svc, actor)
	first := seedTask(t, ctx, svc, template.ID, status.ID, actor, "Contains NEEDLE")
	second := seedTask(t, ctx, svc, template.ID, status.ID, actor, "From comments")
	third := seedTask(t, ctx, svc, template.ID, status.ID, other, "Other creator")
	for _, id := range []uuid.UUID{first.ID, second.ID, third.ID} {
		_, err := svc.CreateComment(ctx, id, other, "needle")
		require.NoError(t, err)
	}
	comment, err := svc.CreateComment(ctx, second.ID, actor, "outdated comment")
	require.NoError(t, err)
	thread, err := svc.EnsureCommentThread(ctx, second.ID, comment.ID, actor)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO messages (channel_id, channel_seq, sender_id, client_msg_id, body, thread_root_id, thread_seq)
		VALUES ($1, 2, $2, 'reply', 'thread-only term', $3, 1)`, thread.ConversationID, actor, thread.ThreadRootMessageID)
	require.NoError(t, err)
	_, err = svc.UpdateComment(ctx, second.ID, comment.ID, actor, "edited needle")
	require.NoError(t, err)
	edited, err := svc.ListTasks(ctx, tasks.ListTasksParams{Search: "edited needle"})
	require.NoError(t, err)
	assert.Equal(t, []uuid.UUID{second.ID}, taskIDs(edited.Tasks))
	for _, query := range []string{"outdated comment", "thread-only term"} {
		rows, err := svc.ListTasks(ctx, tasks.ListTasksParams{Search: query})
		require.NoError(t, err)
		assert.Zero(t, rows.GrandTotal, query)
	}
	filter := tasks.ListTasksParams{Search: "needle", CreatorIDs: []uuid.UUID{actor}, PageSize: 1}
	flat, err := svc.ListTasks(ctx, filter)
	require.NoError(t, err)
	assert.Equal(t, 2, flat.GrandTotal)
	require.Len(t, flat.Tasks, 1)
	filter.Page = 2
	next, err := svc.ListTasks(ctx, filter)
	require.NoError(t, err)
	require.Len(t, next.Tasks, 1)
	want := []uuid.UUID{first.ID, second.ID}
	assert.ElementsMatch(t, want, []uuid.UUID{flat.Tasks[0].ID, next.Tasks[0].ID})
	grouped, err := svc.ListTasksGrouped(ctx, filter, 1)
	require.NoError(t, err)
	group := grouped.GroupsByStatus[status.ID.String()]
	assert.Equal(t, 2, group.Total)
	require.Len(t, group.Items, 1)
	portion, err := svc.ListTasksStatusPortion(ctx, filter, status.ID, 1, 1)
	require.NoError(t, err)
	require.Len(t, portion.Items, 1)
	assert.ElementsMatch(t, want, []uuid.UUID{group.Items[0].ID, portion.Items[0].ID})
}
