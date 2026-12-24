package tasks

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"msgnr/internal/auth"
)

func TestParseTaskFilterParams_IncludeSubtasks(t *testing.T) {
	t.Run("defaults to false when absent", func(t *testing.T) {
		req := httptest.NewRequest("GET", "/api/tasks", nil)

		params, err := parseTaskFilterParams(req)
		require.NoError(t, err)
		assert.False(t, params.IncludeSubtasks)
	})

	t.Run("parses true when provided", func(t *testing.T) {
		req := httptest.NewRequest("GET", "/api/tasks?include_subtasks=true", nil)

		params, err := parseTaskFilterParams(req)
		require.NoError(t, err)
		assert.True(t, params.IncludeSubtasks)
	})
}

func TestParseTaskFilterParams_Creators(t *testing.T) {
	first, second := uuid.New(), uuid.New()
	req := httptest.NewRequest(http.MethodGet, "/api/tasks?creator_id="+first.String()+"&creator_id="+second.String(), nil)
	params, err := parseTaskFilterParams(req)
	require.NoError(t, err)
	assert.Equal(t, []uuid.UUID{first, second}, params.CreatorIDs)

	req = httptest.NewRequest(http.MethodGet, "/api/tasks?creator_id="+first.String()+"&creator_id=invalid", nil)
	_, err = parseTaskFilterParams(req)
	require.ErrorContains(t, err, "invalid creator_id")
}

func TestParseTaskFilterParams_SearchDisplay(t *testing.T) {
	parse := func(display string) (ListTasksParams, error) {
		return parseTaskFilterParams(httptest.NewRequest(http.MethodGet, "/api/tasks?search_display="+url.QueryEscape(display), nil))
	}
	params, err := parse(`{"time_zone":"Europe/Istanbul","date_formats":["DD.MM.YYYY"],"number_query":"1.5"}`)
	require.NoError(t, err)
	assert.Equal(t, "Europe/Istanbul", params.SearchDisplay.TimeZone)
	assert.Equal(t, []string{"DD.MM.YYYY"}, params.SearchDisplay.DateFormats)
	assert.Equal(t, "1.5", params.SearchDisplay.NumberQuery)
	_, err = parse(`{"time_zone":"missing/zone"}`)
	require.ErrorContains(t, err, "time zone")
	_, err = parse(`invalid`)
	require.ErrorContains(t, err, "search_display")
}

func TestParseTaskFilterParams_DictionaryEnumFilters(t *testing.T) {
	dictID := uuid.New()
	req := httptest.NewRequest(
		"GET",
		"/api/tasks?dictionary_"+dictID.String()+"_enum=high&dictionary_"+dictID.String()+"_enum=low",
		nil,
	)

	params, err := parseTaskFilterParams(req)
	require.NoError(t, err)
	require.Len(t, params.DictionaryFilters, 1)
	assert.Equal(t, dictID, params.DictionaryFilters[0].DictionaryID)
	assert.ElementsMatch(t, []string{"high", "low"}, params.DictionaryFilters[0].EnumCodes)
}

func TestParseTaskFilterParams_CreatedDateFilters(t *testing.T) {
	req := httptest.NewRequest(
		http.MethodGet,
		"/api/tasks?created_from=2026-05-01&created_to=2026-05-03",
		nil,
	)

	params, err := parseTaskFilterParams(req)
	require.NoError(t, err)
	require.NotNil(t, params.CreatedFrom)
	require.NotNil(t, params.CreatedTo)
	assert.Equal(t, time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC), *params.CreatedFrom)
	assert.Equal(t, time.Date(2026, 5, 4, 0, 0, 0, 0, time.UTC), *params.CreatedTo)
}

func TestParseTaskFilterParams_InvalidCreatedDateFilters(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/tasks?created_from=2026-13-01", nil)

	_, err := parseTaskFilterParams(req)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid created_from")
}

func TestParseTaskFilterParams_InvertedCreatedDateFilters(t *testing.T) {
	req := httptest.NewRequest(
		http.MethodGet,
		"/api/tasks?created_from=2026-05-10&created_to=2026-05-01",
		nil,
	)

	_, err := parseTaskFilterParams(req)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "created_from must be before or equal to created_to")
}

func TestParseTaskFilterParams_TrimsFieldEnumFilters(t *testing.T) {
	fieldID := uuid.New()
	req := httptest.NewRequest(
		"GET",
		"/api/tasks?field_"+fieldID.String()+"_enum=%20high%20&field_"+fieldID.String()+"_enum=",
		nil,
	)

	params, err := parseTaskFilterParams(req)
	require.NoError(t, err)
	require.Len(t, params.FieldFilters, 1)
	assert.Equal(t, fieldID, params.FieldFilters[0].FieldDefinitionID)
	assert.Equal(t, []string{"high"}, params.FieldFilters[0].EnumCodes)
}

func TestParseListTasksParams_SortOrderValidation(t *testing.T) {
	t.Run("defaults to descending", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/tasks", nil)

		params, err := parseListTasksParams(req)
		require.NoError(t, err)
		assert.True(t, params.SortDesc)
	})

	t.Run("parses ascending", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/tasks?sort_order=asc", nil)

		params, err := parseListTasksParams(req)
		require.NoError(t, err)
		assert.False(t, params.SortDesc)
	})

	t.Run("rejects invalid values", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/tasks?sort_order=newest", nil)

		_, err := parseListTasksParams(req)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid sort_order")
	})
}

func TestArchiveFileName(t *testing.T) {
	used := make(map[string]int)
	for _, tc := range []struct{ raw, want string }{
		{"../dir\\file\r\n.txt", ".._dir_file.txt"},
		{"..", "file"},
		{"file", "file (2)"},
		{".env", ".env"},
		{".env", ".env (2)"},
		{"report.pdf", "report.pdf"},
		{"report (2).pdf", "report (2).pdf"},
		{"REPORT.pdf", "REPORT (3).pdf"},
		{"report.pdf", "report (4).pdf"},
	} {
		assert.Equal(t, tc.want, archiveFileName(tc.raw, used))
	}
}

func TestTaskCommentsRouter_InvalidUpdateCommentID(t *testing.T) {
	h := &Handler{}
	req := httptest.NewRequest(http.MethodPut, "/api/tasks/task/comments/not-a-uuid", strings.NewReader(`{"body":"x"}`))
	rec := httptest.NewRecorder()

	h.taskCommentsRouter(rec, req, auth.Principal{UserID: uuid.New()}, uuid.New(), "/not-a-uuid")

	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Contains(t, rec.Body.String(), "invalid comment id")
}

func TestTaskCommentUpdate_InvalidRequestBody(t *testing.T) {
	h := &Handler{}
	req := httptest.NewRequest(http.MethodPut, "/api/tasks/task/comments/"+uuid.NewString(), strings.NewReader(`{`))
	rec := httptest.NewRecorder()

	h.taskCommentUpdate(rec, req, auth.Principal{UserID: uuid.New()}, uuid.New(), uuid.New())

	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Contains(t, rec.Body.String(), "invalid request body")
}

func TestTasksItemDelegatesAnalyticRoute(t *testing.T) {
	h := &Handler{}
	called := false
	h.SetAnalyticsHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		assert.Equal(t, "/api/tasks/11111111-1111-1111-1111-111111111111/analytics", r.URL.Path)
		w.WriteHeader(204)
	}))
	response := httptest.NewRecorder()
	h.tasksItem(response, httptest.NewRequest(http.MethodGet, "/api/tasks/11111111-1111-1111-1111-111111111111/analytics", nil), auth.Principal{})
	assert.True(t, called)
	assert.Equal(t, 204, response.Code)
}
