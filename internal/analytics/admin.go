package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"msgnr/internal/events"
	"msgnr/internal/features"
	q "msgnr/internal/gen/analyticsqueries"
)

type WorkerStatus struct {
	FreshForMS int64      `json:"fresh_for_ms"`
	State      string     `json:"state"`
	PoolID     *uuid.UUID `json:"pool_id,omitempty"`
	ReceivedAt *time.Time `json:"received_at"`
}
type AdminSnapshot struct {
	Worker   WorkerStatus                  `json:"worker"`
	Pool     *PoolSnapshot                 `json:"pool"`
	Analyses []q.AnalyticsAdminAnalysesRow `json:"analyses"`
	Activity []AdminAction                 `json:"activity"`
}
type AdminRequest struct {
	Kind            string     `json:"kind"`
	OperationID     uuid.UUID  `json:"operation_id"`
	TaskID          *uuid.UUID `json:"task_id,omitempty"`
	AnalysisID      *uuid.UUID `json:"analysis_id,omitempty"`
	PoolID          *uuid.UUID `json:"pool_id,omitempty"`
	Slot            string     `json:"slot,omitempty"`
	Generation      *Sequence  `json:"generation,omitempty"`
	ControlRevision *Sequence  `json:"control_revision,omitempty"`
}

func (r AdminRequest) valid() bool {
	if r.OperationID == uuid.Nil {
		return false
	}
	switch r.Kind {
	case "stop", "reset":
		return r.TaskID != nil && *r.TaskID != uuid.Nil && r.AnalysisID != nil && *r.AnalysisID != uuid.Nil && r.PoolID == nil && r.Slot == "" && r.Generation == nil && r.ControlRevision == nil
	case "drain", "enable":
		return r.TaskID == nil && r.AnalysisID == nil && r.PoolID != nil && *r.PoolID != uuid.Nil && poolSlotID.MatchString(r.Slot) && r.Generation != nil && r.ControlRevision != nil
	}
	return false
}

type AdminAction struct {
	AdminRequest
	RequestedBy    uuid.UUID  `json:"requested_by"`
	RequesterName  string     `json:"requester_name"`
	TaskKey        string     `json:"task_key,omitempty"`
	Caption        string     `json:"caption,omitempty"`
	RequestedAt    time.Time  `json:"requested_at"`
	AcknowledgedAt *time.Time `json:"acknowledged_at"`
	CompletedAt    *time.Time `json:"completed_at"`
	Status         string     `json:"status"`
	Outcome        *string    `json:"outcome,omitempty"`
}

func adminAction(row q.AnalyticsAdminActionsRow) AdminAction {
	a := row.AnalyticsAdminAction
	r := AdminRequest{Kind: a.Kind, OperationID: a.OperationID, TaskID: a.TaskID, AnalysisID: a.AnalysisID, PoolID: a.PoolID, Generation: (*Sequence)(a.Generation), ControlRevision: (*Sequence)(a.ControlRevision)}
	if a.Slot != nil {
		r.Slot = *a.Slot
	}
	status := "pending"
	if a.AcknowledgedAt != nil {
		status = "acknowledged"
	}
	if a.Outcome != nil {
		status = "failed"
		if oneOf(*a.Outcome, "applied", "released", "reset_completed") {
			status = "completed"
		}
	}
	return AdminAction{AdminRequest: r, RequestedBy: a.RequestedBy, RequesterName: row.RequesterName, TaskKey: row.TaskKey, Caption: row.Caption, RequestedAt: a.RequestedAt, AcknowledgedAt: a.AcknowledgedAt, CompletedAt: a.CompletedAt, Status: status, Outcome: a.Outcome}
}
func (s *Service) requireAdmin(ctx context.Context, queries *q.Queries, actor uuid.UUID) error {
	allowed, err := queries.AnalyticsAdminAllowed(ctx, actor)
	if err != nil {
		return err
	}
	if !allowed {
		return ErrForbidden
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err != nil {
		return err
	}
	if !flags.OpenSpecAnalytics {
		return ErrFeatureDisabled
	}
	return nil
}
func (s *Service) AdminStatus(ctx context.Context, actor uuid.UUID) (AdminSnapshot, error) {
	out := AdminSnapshot{Worker: WorkerStatus{State: "unreported"}, Activity: []AdminAction{}}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.requireAdmin(ctx, queries, actor); err != nil {
		return out, err
	}
	bot := uuid.MustParse(s.cfg.OpenSpecAnalyticsBotUserID)
	p, err := queries.AnalyticsActivePool(ctx, bot)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if p.Active {
		out.Worker.PoolID = &p.PoolID
		if p.ReceivedAt != nil {
			out.Worker.ReceivedAt = p.ReceivedAt
			out.Worker.State = "stale"
			heartbeat, err := queries.AnalyticsPoolHeartbeat(ctx, q.AnalyticsPoolHeartbeatParams{BotID: bot, OwnerPool: &p.PoolID})
			if err != nil {
				return out, err
			}
			out.Worker.FreshForMS = heartbeat.FreshForMs
			if heartbeat.FreshForMs > 0 {
				out.Worker.State = "fresh"
			}
			if err = json.Unmarshal(p.Snapshot, &out.Pool); err != nil {
				return out, err
			}
		}
	}
	out.Analyses, err = queries.AnalyticsAdminAnalyses(ctx)
	if err != nil {
		return out, err
	}
	if out.Analyses == nil {
		out.Analyses = []q.AnalyticsAdminAnalysesRow{}
	}
	rows, err := queries.AnalyticsAdminActions(ctx, nil)
	if err != nil {
		return out, err
	}
	for _, r := range rows {
		out.Activity = append(out.Activity, adminAction(r))
	}
	return out, tx.Commit(ctx)
}
func (s *Service) confirmSlot(ctx context.Context, queries *q.Queries, r AdminRequest) error {
	bot := uuid.MustParse(s.cfg.OpenSpecAnalyticsBotUserID)
	if err := queries.AnalyticsPoolLock(ctx, bot); err != nil {
		return err
	}
	pool, err := queries.AnalyticsActivePool(ctx, bot)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrStaleTarget
	}
	if err != nil {
		return err
	}
	if pool.PoolID != *r.PoolID || pool.ReceivedAt == nil {
		return ErrStaleTarget
	}
	heartbeat, err := queries.AnalyticsPoolHeartbeat(ctx, q.AnalyticsPoolHeartbeatParams{BotID: bot, OwnerPool: r.PoolID})
	if err != nil {
		return err
	}
	if heartbeat.FreshForMs == 0 {
		return ErrStaleTarget
	}
	var status PoolSnapshot
	if err = json.Unmarshal(pool.Snapshot, &status); err != nil {
		return err
	}
	for _, slot := range status.Slots {
		if slot.Slot != r.Slot {
			continue
		}
		if *slot.Generation != *r.Generation || *slot.ControlRevision != *r.ControlRevision {
			return ErrStaleTarget
		}
		changed, err := queries.AnalyticsPoolSlotChanged(ctx, q.AnalyticsPoolSlotChangedParams{PoolID: r.PoolID, Slot: &r.Slot, Generation: (*int64)(r.Generation), ControlRevision: (*int64)(r.ControlRevision)})
		if err != nil {
			return err
		}
		if changed {
			return ErrStaleTarget
		}
		return nil
	}
	return ErrStaleTarget
}
func (s *Service) AdminOperate(ctx context.Context, actor uuid.UUID, r AdminRequest) (AdminAction, error) {
	var out AdminAction
	tx, err := events.BeginTx(ctx, s.pool)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.requireAdmin(ctx, queries, actor); err != nil {
		return out, err
	}
	if !r.valid() {
		return out, ErrBadRequest
	}
	existing, err := queries.AnalyticsAdminActions(ctx, &r.OperationID)
	if err != nil {
		return out, err
	}
	if len(existing) > 0 {
		out = adminAction(existing[0])
		if out.RequestedBy != actor || !reflect.DeepEqual(out.AdminRequest, r) {
			return AdminAction{}, ErrIdempotencyConflict
		}
		return out, nil
	}
	insert := q.AnalyticsAdminActionAddParams{OperationID: r.OperationID, RequestedBy: actor, Kind: r.Kind, TaskID: r.TaskID, AnalysisID: r.AnalysisID, PoolID: r.PoolID, Generation: (*int64)(r.Generation), ControlRevision: (*int64)(r.ControlRevision)}
	if r.PoolID != nil {
		if err = s.confirmSlot(ctx, queries, r); err != nil {
			return out, err
		}
		insert.Slot = &r.Slot
	} else {
		if _, err = queries.AnalyticsTaskForStart(ctx, *r.TaskID); err != nil {
			return out, mapped(err)
		}
		row, err := queries.AnalyticsSessionForUpdate(ctx, *r.AnalysisID)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && row.TaskID != *r.TaskID) {
			return out, ErrStaleTarget
		}
		if err != nil {
			return out, err
		}
		if r.Kind == "reset" {
			if err = s.markReset(ctx, tx, queries, row); err != nil {
				return out, err
			}
		} else {
			if row.ResetRequestedAt != nil {
				return out, ErrResetPending
			}
			blocker, err := workspaceResetEntry(ctx, queries, row.ID)
			if err != nil {
				return out, err
			}
			if blocker != nil {
				return out, ErrWorkspaceResetRequired
			}
			receipt, err := s.insertInput(ctx, tx, queries, row, actor, r.OperationID, InputRequest{Kind: "cancel", Answers: [][]string{}})
			if err != nil {
				return out, err
			}
			input := uuid.MustParse(receipt.Input.ID)
			insert.InputID = &input
		}
	}
	if err = queries.AnalyticsAdminActionAdd(ctx, insert); err != nil {
		return out, err
	}
	rows, err := queries.AnalyticsAdminActions(ctx, &r.OperationID)
	if err != nil {
		return out, err
	}
	return adminAction(rows[0]), tx.Commit(ctx)
}
