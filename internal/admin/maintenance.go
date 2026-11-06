package admin

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"go.uber.org/zap"

	"msgnr/internal/httputil"
	"msgnr/internal/push"
)

type cleanupCounts struct {
	WorkspaceEvents   int64 `json:"workspace_events"`
	BootstrapSessions int64 `json:"bootstrap_sessions"`
	PushSubscriptions int64 `json:"push_subscriptions"`
}

func (h *Handler) cleanup(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		w.Header().Set("Allow", "GET, POST")
		httputil.MethodNotAllowed(w)
		return
	}
	retention, err := h.cfg.WorkspaceEventRetention()
	if err != nil {
		h.internalError(w, "read cleanup policy", err)
		return
	}
	if r.Method == http.MethodGet {
		httputil.WriteJSON(w, http.StatusOK, map[string]any{
			"workspace_event_retention_hours":   h.cfg.SyncRetentionWindow,
			"bootstrap_session_ttl":             h.cfg.BootstrapSessionTTL.String(),
			"push_subscription_inactivity_days": int(push.SubscriptionRetention / (24 * time.Hour)),
		})
		return
	}
	counts, err := h.svc.clearExpiredData(r.Context(), retention)
	if err != nil {
		h.internalError(w, "clean up expired data", err)
		return
	}
	h.log.Info("Admin cleared expired data", zap.Stringer("actor", principalFromCtx(r).UserID),
		zap.Int64("workspace_events", counts.WorkspaceEvents),
		zap.Int64("bootstrap_sessions", counts.BootstrapSessions),
		zap.Int64("push_subscriptions", counts.PushSubscriptions))
	httputil.WriteJSON(w, http.StatusOK, counts)
}

func (s *Service) clearExpiredData(ctx context.Context, retention time.Duration) (cleanupCounts, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return cleanupCounts{}, err
	}
	defer tx.Rollback()
	q := s.q.WithTx(tx)
	now := time.Now().UTC()

	var counts cleanupCounts
	counts.WorkspaceEvents, err = q.PruneWorkspaceEventsBefore(ctx, now.Add(-retention))
	if err != nil {
		return cleanupCounts{}, fmt.Errorf("prune workspace events: %w", err)
	}
	counts.BootstrapSessions, err = q.DeleteExpiredBootstrapSessions(ctx)
	if err != nil {
		return cleanupCounts{}, fmt.Errorf("delete expired bootstrap sessions: %w", err)
	}
	counts.PushSubscriptions, err = q.DeleteStalePushSubscriptions(ctx, now.Add(-push.SubscriptionRetention))
	if err != nil {
		return cleanupCounts{}, fmt.Errorf("delete stale push subscriptions: %w", err)
	}
	if err = tx.Commit(); err != nil {
		return cleanupCounts{}, err
	}
	return counts, nil
}
