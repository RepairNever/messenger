package analytics

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"msgnr/internal/events"
	"msgnr/internal/features"
	q "msgnr/internal/gen/analyticsqueries"
)

type ResetReceipt struct {
	Status    string `json:"status"`
	SessionID string `json:"session_id"`
}

// RequestReset serializes with Start on the task. The expected UUID is the
// idempotency key: a late or duplicate click cannot delete a replacement.
func (s *Service) RequestReset(ctx context.Context, taskID, expected, actor uuid.UUID) (ResetReceipt, error) {
	tx, err := events.BeginTx(ctx, s.pool)
	if err != nil {
		return ResetReceipt{}, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err := requireUser(ctx, queries, actor); err != nil {
		return ResetReceipt{}, err
	}
	if _, err := queries.AnalyticsTaskForStart(ctx, taskID); err != nil {
		return ResetReceipt{}, mapped(err)
	}
	done, err := queries.AnalyticsCompletedReset(ctx, expected)
	if err == nil {
		if done.TaskID != taskID {
			return ResetReceipt{}, ErrNotFound
		}
		return ResetReceipt{Status: "completed", SessionID: expected.String()}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return ResetReceipt{}, err
	}
	row, err := queries.AnalyticsSessionForUpdate(ctx, expected)
	if err != nil {
		return ResetReceipt{}, mapped(err)
	}
	if row.TaskID != taskID {
		return ResetReceipt{}, ErrNotFound
	}
	pending := ResetReceipt{Status: "pending", SessionID: expected.String()}
	if row.ResetRequestedAt != nil {
		return pending, nil
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err != nil {
		return ResetReceipt{}, err
	}
	if !flags.OpenSpecAnalytics {
		return ResetReceipt{}, ErrFeatureDisabled
	}
	if err = s.markReset(ctx, tx, queries, row); err != nil {
		return ResetReceipt{}, err
	}
	return pending, tx.Commit(ctx)
}

// markReset shares the exact session fence and invalidation between both human routes.
func (s *Service) markReset(ctx context.Context, tx pgx.Tx, queries *q.Queries, row q.AnalyticsSession) error {
	if row.ResetRequestedAt != nil {
		return nil
	}
	row, err := queries.AnalyticsMarkReset(ctx, row.ID)
	if err != nil {
		return err
	}
	return s.invalidate(ctx, tx, row, false)
}

// CompleteReset is the worker's acknowledgement that it has purged its state.
// Keep the task lock through receipt scrubbing and deletion so a racing Start
// cannot save a receipt with the retiring session's task snapshot.
func (s *Service) CompleteReset(ctx context.Context, sessionID, bot uuid.UUID, lease string) (ResetReceipt, error) {
	if err := s.deleteReports(ctx, sessionID, bot, lease); err != nil {
		return ResetReceipt{}, err
	}
	tx, err := events.BeginTx(ctx, s.pool)
	if err != nil {
		return ResetReceipt{}, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err := s.requireBot(ctx, queries, bot); err != nil {
		return ResetReceipt{}, err
	}
	taskID, err := queries.AnalyticsLockResetTask(ctx, sessionID)
	if err != nil {
		return ResetReceipt{}, mapped(err)
	}
	receipt := ResetReceipt{Status: "completed", SessionID: sessionID.String()}
	done, err := queries.AnalyticsCompletedReset(ctx, sessionID)
	if err == nil {
		if done.AssignedBotID != bot {
			return ResetReceipt{}, ErrForbidden
		}
		return receipt, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return ResetReceipt{}, err
	}
	row, err := queries.AnalyticsSessionForUpdate(ctx, sessionID)
	if err != nil {
		return ResetReceipt{}, mapped(err)
	}
	if row.AssignedBotID != bot {
		return ResetReceipt{}, ErrForbidden
	}
	if row.ResetRequestedAt == nil {
		return ResetReceipt{}, ErrResetNotRequested
	}
	if err := requireLease(ctx, queries, row, lease); err != nil {
		return ResetReceipt{}, err
	}
	if err := queries.AnalyticsRetireRequests(ctx, sessionID); err != nil {
		return ResetReceipt{}, err
	}
	if err := queries.AnalyticsCompleteReset(ctx, q.AnalyticsCompleteResetParams{SessionID: sessionID, TaskID: taskID, AssignedBotID: bot}); err != nil {
		return ResetReceipt{}, err
	}
	if err := queries.AnalyticsAdminResetCompleted(ctx, &sessionID); err != nil {
		return ResetReceipt{}, err
	}
	if err := queries.AnalyticsDeleteSession(ctx, sessionID); err != nil {
		return ResetReceipt{}, err
	}
	row.Revision++
	if err := s.invalidate(ctx, tx, row, true); err != nil {
		return ResetReceipt{}, err
	}
	return receipt, tx.Commit(ctx)
}
