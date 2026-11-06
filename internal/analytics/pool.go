package analytics

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	q "msgnr/internal/gen/analyticsqueries"
)

// Every pool mutation takes the same bot-scoped lock, including first registration,
// when there is no active row to lock. Heartbeats do not hold the event writer lock.
func (s *Service) poolTx(ctx context.Context, bot uuid.UUID) (pgx.Tx, *q.Queries, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	queries := s.q.WithTx(tx)
	if err = s.requireBot(ctx, queries, bot); err == nil {
		err = queries.AnalyticsPoolLock(ctx, bot)
	}
	if err != nil {
		tx.Rollback(context.WithoutCancel(ctx))
		return nil, nil, err
	}
	return tx, queries, nil
}
func (s *Service) RegisterPool(ctx context.Context, bot uuid.UUID, r PoolRegistration) (PoolEpoch, error) {
	var out PoolEpoch
	tx, queries, err := s.poolTx(ctx, bot)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if r.PoolID == uuid.Nil || r.Incarnation < 1 {
		return out, ErrBadRequest
	}
	old, err := queries.AnalyticsActivePool(ctx, bot)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	out.Epoch = Sequence(old.Epoch + 1)
	if old.PoolID == r.PoolID {
		if int64(r.Incarnation) < old.Incarnation {
			return out, ErrStaleTarget
		}
		if int64(r.Incarnation) == old.Incarnation {
			return PoolEpoch{Sequence(old.Epoch)}, nil
		}
		if err = queries.AnalyticsPoolRestart(ctx, q.AnalyticsPoolRestartParams{BotID: bot, PoolID: r.PoolID, Incarnation: int64(r.Incarnation), Epoch: int64(out.Epoch)}); err != nil {
			return out, err
		}
	} else {
		seen, err := queries.AnalyticsPoolSeen(ctx, r.PoolID)
		if err != nil {
			return out, err
		}
		if seen {
			return out, ErrStaleTarget
		}
		if old.Active {
			if err = queries.AnalyticsPoolRetire(ctx, q.AnalyticsPoolRetireParams{BotID: bot, PoolID: old.PoolID}); err != nil {
				return out, err
			}
			if err = queries.AnalyticsPoolCancelCommands(ctx, &old.PoolID); err != nil {
				return out, err
			}
		}
		if err = queries.AnalyticsPoolCreate(ctx, q.AnalyticsPoolCreateParams{BotID: bot, PoolID: r.PoolID, Incarnation: int64(r.Incarnation), Epoch: int64(out.Epoch)}); err != nil {
			return out, err
		}
	}
	return out, tx.Commit(ctx)
}
func registeredPool(ctx context.Context, queries *q.Queries, bot uuid.UUID, target PoolTarget) (q.AnalyticsPool, error) {
	if target.PoolID == uuid.Nil || target.Epoch < 1 {
		return q.AnalyticsPool{}, ErrBadRequest
	}
	p, err := queries.AnalyticsActivePool(ctx, bot)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (p.PoolID != target.PoolID || p.Epoch != int64(target.Epoch))) {
		return p, ErrStaleTarget
	}
	return p, err
}
func commandFromRow(a q.AnalyticsAdminAction) SlotCommand {
	return SlotCommand{OperationID: a.OperationID, Kind: a.Kind, Slot: *a.Slot, Generation: (*Sequence)(a.Generation), ControlRevision: (*Sequence)(a.ControlRevision)}
}
func (s *Service) ExchangePool(ctx context.Context, bot uuid.UUID, r PoolReport) (PoolExchange, error) {
	out := PoolExchange{Commands: []SlotCommand{}}
	tx, queries, err := s.poolTx(ctx, bot)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	old, err := registeredPool(ctx, queries, bot, r.PoolTarget)
	if err != nil {
		return out, err
	}
	if r.Sequence < 1 || !r.Snapshot.valid() {
		return out, ErrBadRequest
	}
	if int64(r.Sequence) < old.ReportSequence {
		return out, ErrStaleTarget
	}
	raw, err := json.Marshal(r.Snapshot)
	if err != nil {
		return out, err
	}
	digest := sha256.Sum256(raw)
	hash := hex.EncodeToString(digest[:])
	if int64(r.Sequence) == old.ReportSequence {
		if old.ReportHash == nil || *old.ReportHash != hash {
			return out, ErrIdempotencyConflict
		}
	} else {
		if err = queries.AnalyticsPoolStoreReport(ctx, q.AnalyticsPoolStoreReportParams{BotID: bot, PoolID: r.PoolID, ReportSequence: int64(r.Sequence), Snapshot: raw, ReportHash: &hash}); err != nil {
			return out, err
		}
		if len(r.Snapshot.Resets) > 0 {
			ids := make([]uuid.UUID, 0, len(r.Snapshot.Resets))
			for _, reset := range r.Snapshot.Resets {
				ids = append(ids, uuid.MustParse(reset.AnalysisID))
			}
			if err = queries.AnalyticsAdminResetAck(ctx, ids); err != nil {
				return out, err
			}
		}
	}
	rows, err := queries.AnalyticsPoolCommands(ctx, &r.PoolID)
	if err != nil {
		return out, err
	}
	for _, a := range rows {
		out.Commands = append(out.Commands, commandFromRow(a))
	}
	return out, tx.Commit(ctx)
}
func (s *Service) AckPool(ctx context.Context, bot uuid.UUID, r PoolAck) error {
	tx, queries, err := s.poolTx(ctx, bot)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if _, err = registeredPool(ctx, queries, bot, r.PoolTarget); err != nil {
		return err
	}
	receipt := r.Receipt
	if !receipt.valid() {
		return ErrBadRequest
	}
	rows, err := queries.AnalyticsAdminActions(ctx, &receipt.OperationID)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return ErrNotFound
	}
	a := rows[0].AnalyticsAdminAction
	if a.PoolID == nil || *a.PoolID != r.PoolID || a.Kind != receipt.Kind || *a.Slot != receipt.Slot || *a.Generation != int64(*receipt.Generation) || *a.ControlRevision != int64(*receipt.ControlRevision) {
		return ErrIdempotencyConflict
	}
	revision := int64(*receipt.AppliedRevision)
	if a.Outcome != nil {
		if *a.Outcome != receipt.Outcome || a.AppliedRevision == nil || *a.AppliedRevision != revision {
			return ErrIdempotencyConflict
		}
		return nil
	}
	if err = queries.AnalyticsPoolReceipt(ctx, q.AnalyticsPoolReceiptParams{OperationID: a.OperationID, Outcome: &receipt.Outcome, AppliedRevision: &revision}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
