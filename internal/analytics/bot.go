package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"msgnr/internal/events"
	"msgnr/internal/features"
	q "msgnr/internal/gen/analyticsqueries"
)

var ErrLeaseConflict = errors.New("analytics lease is expired or owned by another worker")
var ErrSequenceConflict = errors.New("analytics service sequence is not next")
var ErrOutcomeConflict = errors.New("analytics execution outcome conflicts with recorded history")

func (s *Service) IsConfiguredBot(bot uuid.UUID) bool {
	configured, err := uuid.Parse(s.cfg.OpenSpecAnalyticsBotUserID)
	return s.cfg.BotAPIEnabled && err == nil && configured != uuid.Nil && configured == bot
}

func (s *Service) requireBot(ctx context.Context, queries *q.Queries, bot uuid.UUID) error {
	if !s.IsConfiguredBot(bot) {
		return ErrForbidden
	}
	active, err := queries.AnalyticsActiveBot(ctx, bot)
	if err != nil {
		return err
	}
	if !active {
		return ErrForbidden
	}
	return nil
}
func (s *Service) AuthorizeBot(ctx context.Context, id, bot uuid.UUID) error {
	_, err := s.assignedSession(ctx, id, bot)
	return err
}

func (s *Service) assignedSession(ctx context.Context, id, bot uuid.UUID) (q.AnalyticsSession, error) {
	if err := s.requireBot(ctx, s.q, bot); err != nil {
		return q.AnalyticsSession{}, err
	}
	row, err := s.q.AnalyticsSession(ctx, id)
	if err != nil {
		return row, mapped(err)
	}
	if row.AssignedBotID != bot {
		return q.AnalyticsSession{}, ErrForbidden
	}
	return row, nil
}
func (s *Service) botTransaction(ctx context.Context, id, bot uuid.UUID) (pgx.Tx, *q.Queries, q.AnalyticsSession, error) {
	tx, err := events.BeginTx(ctx, s.pool)
	if err != nil {
		return nil, nil, q.AnalyticsSession{}, err
	}
	queries := s.q.WithTx(tx)
	if err = s.requireBot(ctx, queries, bot); err != nil {
		tx.Rollback(context.WithoutCancel(ctx))
		return nil, nil, q.AnalyticsSession{}, err
	}
	row, err := queries.AnalyticsSessionForUpdate(ctx, id)
	if err == nil && row.AssignedBotID != bot {
		err = ErrForbidden
	}
	if err != nil {
		tx.Rollback(context.WithoutCancel(ctx))
		return nil, nil, row, mapped(err)
	}
	return tx, queries, row, nil
}
func leaseActive(ctx context.Context, queries *q.Queries, row q.AnalyticsSession, token string) (bool, error) {
	if row.LeaseToken == nil || *row.LeaseToken != token {
		return false, nil
	}
	return queries.AnalyticsLeaseActive(ctx, q.AnalyticsLeaseActiveParams{ID: row.ID, LeaseToken: &token})
}
func requireLease(ctx context.Context, queries *q.Queries, row q.AnalyticsSession, token string) error {
	active, err := leaseActive(ctx, queries, row, token)
	if err != nil {
		return err
	}
	if !active {
		return ErrLeaseConflict
	}
	return nil
}
func (s *Service) Claim(ctx context.Context, id, bot uuid.UUID, request ClaimRequest) (LeaseResponse, error) {
	var out LeaseResponse
	key, err := operationID(request.ClaimID)
	if err != nil || strings.TrimSpace(request.WorkerID) == "" || len(request.WorkerID) > 256 {
		return out, ErrBadRequest
	}
	hash, err := hashJSON(request)
	if err != nil {
		return out, err
	}
	tx, queries, row, err := s.botTransaction(ctx, id, bot)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err != nil {
		return out, err
	}
	op := receiptOperation{"claim", id, key, hash}
	previous, err := op.find(ctx, queries)
	if err != nil {
		return out, err
	}
	if previous != nil {
		if err = json.Unmarshal(previous.Snapshot, &out); err != nil {
			return out, err
		}
		active, err := leaseActive(ctx, queries, row, out.LeaseToken)
		out.CanExecute = active && flags.OpenSpecAnalytics && row.ResetRequestedAt == nil
		out.ResetRequestedAt = row.ResetRequestedAt
		out.Session.ResetRequestedAt = row.ResetRequestedAt
		return out, err
	}
	if row.LeaseToken != nil {
		active, err := leaseActive(ctx, queries, row, *row.LeaseToken)
		if err != nil {
			return out, err
		}
		if active {
			return out, ErrLeaseConflict
		}
	}
	if !flags.OpenSpecAnalytics {
		allowed, err := queries.AnalyticsRecoveryAllowed(ctx, id)
		if err != nil {
			return out, err
		}
		if !allowed {
			return out, ErrFeatureDisabled
		}
	}
	token := uuid.NewString()
	row, err = queries.AnalyticsSetLease(ctx, q.AnalyticsSetLeaseParams{ID: id, LeaseToken: &token, LeaseWorkerID: &request.WorkerID})
	if err != nil {
		return out, err
	}
	session, err := sessionRecord(row)
	if err != nil {
		return out, err
	}
	out = LeaseResponse{Session: session, LeaseToken: token, LeaseEpoch: Sequence(row.LeaseEpoch), LeaseExpiresAt: row.LeaseExpiresAt.UTC(), CanExecute: flags.OpenSpecAnalytics && row.ResetRequestedAt == nil, ResetRequestedAt: row.ResetRequestedAt}
	if err = op.saveSnapshot(ctx, queries, id, out); err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
func (s *Service) Renew(ctx context.Context, id, bot uuid.UUID, token, worker string) (Lease, error) {
	var out Lease
	tx, queries, row, err := s.botTransaction(ctx, id, bot)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if err = requireLease(ctx, queries, row, token); err != nil {
		return out, err
	}
	if row.LeaseWorkerID == nil || *row.LeaseWorkerID != worker {
		return out, ErrLeaseConflict
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err != nil {
		return out, err
	}
	row, err = queries.AnalyticsRenewLease(ctx, id)
	if err != nil {
		return out, err
	}
	out = Lease{LeaseExpiresAt: row.LeaseExpiresAt.UTC(), CanExecute: flags.OpenSpecAnalytics && row.ResetRequestedAt == nil, ResetRequestedAt: row.ResetRequestedAt}
	return out, tx.Commit(ctx)
}
func (s *Service) Release(ctx context.Context, id, bot uuid.UUID, token string) error {
	tx, queries, row, err := s.botTransaction(ctx, id, bot)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if row.ResetRequestedAt != nil {
		return ErrResetPending
	}
	key, err := uuid.Parse(token)
	if err != nil {
		return ErrLeaseConflict
	}
	hash, _ := hashJSON(token)
	op := receiptOperation{"release", id, key, hash}
	if previous, err := op.find(ctx, queries); previous != nil || err != nil {
		return err
	}
	if err = requireLease(ctx, queries, row, token); err != nil {
		return err
	}
	pending, err := queries.AnalyticsHasUnresolved(ctx, id)
	if err != nil {
		return err
	}
	if row.Busy || pending {
		return ErrLeaseConflict
	}
	if err = queries.AnalyticsAdminStopReleased(ctx, &id); err != nil {
		return err
	}
	if err = queries.AnalyticsClearLease(ctx, id); err != nil {
		return err
	}
	if err = op.save(ctx, queries, id, nil, nil); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
func (s *Service) Pending(ctx context.Context, bot uuid.UUID, cursor string, limit int) (SessionPage, error) {
	out := SessionPage{Sessions: []Session{}}
	if err := s.requireBot(ctx, s.q, bot); err != nil {
		return out, err
	}
	if limit < 1 || limit > 200 {
		return out, ErrBadRequest
	}
	after := uuid.Nil
	if cursor != "" {
		var err error
		after, err = operationID(cursor)
		if err != nil {
			return out, err
		}
	}
	rows, err := s.q.AnalyticsPending(ctx, q.AnalyticsPendingParams{AssignedBotID: bot, ID: after, Limit: int32(limit + 1)})
	if err != nil {
		return out, err
	}
	if len(rows) > limit {
		rows = rows[:limit]
		next := rows[len(rows)-1].ID.String()
		out.NextCursor = &next
	}
	for _, row := range rows {
		session, err := sessionRecord(row)
		if err != nil {
			return out, err
		}
		out.Sessions = append(out.Sessions, session)
	}
	return out, nil
}
func (s *Service) Inputs(ctx context.Context, id, bot uuid.UUID, after int64, limit int) (InputPage, error) {
	out := InputPage{Inputs: []Input{}, NextSeq: Sequence(after)}
	if err := s.AuthorizeBot(ctx, id, bot); err != nil {
		return out, err
	}
	if after < 0 || limit < 1 || limit > 200 {
		return out, ErrBadRequest
	}
	rows, err := s.q.AnalyticsInputs(ctx, q.AnalyticsInputsParams{SessionID: id, InputSeq: after, Limit: int32(limit + 1)})
	if err != nil {
		return out, err
	}
	out.HasMore = len(rows) > limit
	if out.HasMore {
		rows = rows[:limit]
	}
	for _, row := range rows {
		input, err := inputRecord(row)
		if err != nil {
			return out, err
		}
		out.Inputs = append(out.Inputs, input)
		out.NextSeq = input.InputSeq
	}
	return out, nil
}
func (s *Service) Ack(ctx context.Context, id, bot uuid.UUID, token string, request AckRequest) error {
	key, err := operationID(request.AckID)
	if err != nil {
		return err
	}
	inputID, err := operationID(request.InputID)
	if err != nil {
		return err
	}
	if request.Outcome != "accepted" && request.Outcome != "rejected" && request.Outcome != "superseded" {
		return ErrBadRequest
	}
	hash, err := hashJSON(request)
	if err != nil {
		return err
	}
	tx, queries, row, err := s.botTransaction(ctx, id, bot)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if row.ResetRequestedAt != nil {
		return ErrResetPending
	}
	op := receiptOperation{"ack", id, key, hash}
	if previous, err := op.find(ctx, queries); previous != nil || err != nil {
		return err
	}
	if err = requireLease(ctx, queries, row, token); err != nil {
		return err
	}
	input, err := queries.AnalyticsInput(ctx, q.AnalyticsInputParams{SessionID: id, ID: inputID})
	if err != nil {
		return mapped(err)
	}
	if input.DeliveryOutcome != nil && *input.DeliveryOutcome != request.Outcome {
		return ErrOutcomeConflict
	}
	if err = queries.AnalyticsAdminStopAck(ctx, q.AnalyticsAdminStopAckParams{AnalysisID: &id, InputID: &inputID}); err != nil {
		return err
	}
	if input.DeliveryOutcome == nil {
		if err = queries.AnalyticsSetDelivery(ctx, q.AnalyticsSetDeliveryParams{SessionID: id, ID: inputID, DeliveryOutcome: &request.Outcome}); err != nil {
			return err
		}
		raw, _ := json.Marshal(Outcome{Outcome: request.Outcome})
		if _, err = s.appendEntry(ctx, tx, queries, id, &inputID, "input_delivery", "", raw); err != nil {
			return err
		}
	}
	if err = op.save(ctx, queries, id, nil, nil); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
func (s *Service) appendEntry(ctx context.Context, tx pgx.Tx, queries *q.Queries, id uuid.UUID, inputID *uuid.UUID, kind, body string, data []byte) (Entry, error) {
	updated, err := queries.AnalyticsNextEntry(ctx, id)
	if err != nil {
		return Entry{}, err
	}
	entry, err := queries.AnalyticsEntryInsert(ctx, q.AnalyticsEntryInsertParams{ID: uuid.New(), SessionID: id, EntrySeq: updated.LastEntrySeq, Kind: kind, InputID: inputID, Body: body, Data: data})
	if err != nil {
		return Entry{}, err
	}
	if err = s.invalidate(ctx, tx, updated, false); err != nil {
		return Entry{}, err
	}
	return entryRecord(entry), nil
}

func (s *Service) BotFeatures(ctx context.Context, bot uuid.UUID) (features.Analytics, error) {
	if err := s.requireBot(ctx, s.q, bot); err != nil {
		return features.Analytics{}, err
	}
	return features.ResolveAnalytics(ctx, s.cfg, s.q)
}
