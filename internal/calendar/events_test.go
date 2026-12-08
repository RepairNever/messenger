package calendar

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestLocalDayStart(t *testing.T) {
	for _, tc := range []struct{ zone, day, wantUTC string }{
		{"America/Santiago", "2026-09-06", "2026-09-06T04:00:00Z"}, // skipped midnight
		{"America/Havana", "2020-11-01", "2020-11-01T04:00:00Z"},   // first of two midnights
		{"America/Havana", "2020-11-02", "2020-11-02T05:00:00Z"},   // day after rollback
		{"Asia/Kathmandu", "2026-11-01", "2026-10-31T18:15:00Z"},
	} {
		t.Run(tc.zone+"/"+tc.day, func(t *testing.T) {
			zone, err := time.LoadLocation(tc.zone)
			require.NoError(t, err)
			day, err := time.Parse(time.DateOnly, tc.day)
			require.NoError(t, err)
			require.Equal(t, tc.wantUTC, localDayStart(day, zone).UTC().Format(time.RFC3339))
		})
	}
}
