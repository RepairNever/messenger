// Package features resolves the feature flags advertised by the server.
package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"msgnr/internal/config"
	"msgnr/internal/gen/analyticsqueries"
)

// Features is the flat JSON response from GET /api/features.
type Features struct {
	Analytics
	UserCalendars bool `json:"user_calendars"`
	Dayoffs       bool `json:"dayoffs"`
}

// Analytics is the subset also advertised to the OpenSpec worker.
type Analytics struct {
	OpenSpecAnalytics   bool `json:"openspec_analytics"`
	AnalyticsAPIVersion int  `json:"analytics_api_version"`
}

func Resolve(ctx context.Context, cfg *config.Config, pool *pgxpool.Pool) (Features, error) {
	analytics, err := ResolveAnalytics(ctx, cfg, analyticsqueries.New(pool))
	return Features{
		Analytics:     analytics,
		Dayoffs:       cfg.DayoffsEnabled,
		UserCalendars: cfg.UserCalendarsEnabled,
	}, err
}

func ResolveAnalytics(ctx context.Context, cfg *config.Config, queries *analyticsqueries.Queries) (Analytics, error) {
	flags := Analytics{AnalyticsAPIVersion: 1}
	if !cfg.OpenSpecAnalyticsEnabled || !cfg.BotAPIEnabled {
		return flags, nil
	}
	bot, err := uuid.Parse(cfg.OpenSpecAnalyticsBotUserID)
	if err != nil || bot == uuid.Nil {
		return flags, nil
	}
	flags.OpenSpecAnalytics, err = queries.AnalyticsActiveBot(ctx, bot)
	return flags, err
}
