package analytics

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"msgnr/internal/auth"
	"msgnr/internal/config"
)

func TestDayoffsFeatureWithoutAnalytics(t *testing.T) {
	cfg := &config.Config{}
	h := NewHandler(NewService(nil, cfg, nil), nil)
	h.verify = func(context.Context, string) (auth.Principal, error) {
		return auth.Principal{Role: "member"}, nil
	}
	for _, enabled := range []bool{false, true} {
		cfg.DayoffsEnabled = enabled
		request := httptest.NewRequest(http.MethodGet, "/api/features", nil)
		request.Header.Set("Authorization", "Bearer user-token")
		response := httptest.NewRecorder()
		h.ServeHTTP(response, request)
		require.Equal(t, http.StatusOK, response.Code)
		var flags map[string]any
		require.NoError(t, json.Unmarshal(response.Body.Bytes(), &flags))
		require.Equal(t, enabled, flags["dayoffs"])
		require.Equal(t, false, flags["openspec_analytics"])
	}
}

func TestHumanRoutesRequireInteractiveAuthentication(t *testing.T) {
	h := NewHandler(nil, nil)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	for _, path := range []string{"/api/features", "/api/analytics/sessions/00000000-0000-0000-0000-000000000001", "/api/analytics/sessions/00000000-0000-0000-0000-000000000001/inputs"} {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		require.Equal(t, 401, response.Code)
	}
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/tasks/00000000-0000-0000-0000-000000000001/analytics", strings.NewReader(`{}`)))
	require.Equal(t, 401, response.Code)
}
func TestSequenceAndEmptyArraysOnWire(t *testing.T) {
	raw, err := json.Marshal(EntryPage{Entries: []Entry{}, NextSeq: 9007199254740993})
	require.NoError(t, err)
	require.JSONEq(t, `{"entries":[],"next_seq":"9007199254740993","has_more":false}`, string(raw))
	var seq Sequence
	require.Error(t, json.Unmarshal([]byte(`9007199254740993`), &seq))
}
