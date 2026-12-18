package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	q "msgnr/internal/gen/analyticsqueries"
)

// Lock against pool replacement in the same transaction as each worker effect.
func (s *Service) coderWorker(ctx context.Context, bot uuid.UUID, target PoolTarget) (pgx.Tx, *q.Queries, error) {
	tx, queries, err := s.poolTx(ctx, bot)
	if err != nil {
		return nil, nil, err
	}
	if _, err = registeredPool(ctx, queries, bot, target); err != nil {
		tx.Rollback(context.WithoutCancel(ctx))
		return nil, nil, err
	}
	return tx, queries, nil
}
func (s *Service) CoderListRuns(ctx context.Context, bot uuid.UUID, target PoolTarget) ([]CoderRun, error) {
	tx, queries, err := s.coderWorker(ctx, bot, target)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	rows, err := queries.CoderRuns(ctx, q.CoderRunsParams{AssignedBotID: bot, PoolID: target.PoolID, Enabled: s.cfg.OpenSpecAnalyticsEnabled})
	if err != nil {
		return nil, err
	}
	out := make([]CoderRun, 0, len(rows))
	for _, r := range rows {
		out = append(out, coderRun(r))
	}
	return out, nil
}
func coderAssigned(ctx context.Context, queries *q.Queries, bot, pool, id uuid.UUID) (q.CoderRun, error) {
	row, err := queries.CoderRunLocked(ctx, id)
	if err != nil {
		return row, mapped(err)
	}
	if row.AssignedBotID != bot || (row.PoolID != nil && *row.PoolID != pool) {
		return row, ErrForbidden
	}
	return row, nil
}
func (s *Service) CoderWorkerRun(ctx context.Context, bot, id uuid.UUID, target PoolTarget) (CoderRun, error) {
	tx, queries, err := s.coderWorker(ctx, bot, target)
	if err != nil {
		return CoderRun{}, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	row, err := coderAssigned(ctx, queries, bot, target.PoolID, id)
	if err != nil {
		return CoderRun{}, err
	}
	if !s.cfg.OpenSpecAnalyticsEnabled && !oneOf(row.Phase, "finalizing", "completed", "blocked", "resetting") {
		return CoderRun{}, ErrFeatureDisabled
	}
	return coderRun(row), nil
}
func (s *Service) CoderInputs(ctx context.Context, bot, id uuid.UUID, target PoolTarget, after int64) ([]CoderInput, error) {
	tx, queries, err := s.coderWorker(ctx, bot, target)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	row, err := coderAssigned(ctx, queries, bot, target.PoolID, id)
	if err != nil {
		return nil, err
	}
	if !s.cfg.OpenSpecAnalyticsEnabled && row.Phase != "resetting" {
		return nil, ErrFeatureDisabled
	}
	rows, err := queries.CoderInputs(ctx, q.CoderInputsParams{RunID: id, AfterSeq: after})
	if err != nil {
		return nil, err
	}
	out := make([]CoderInput, 0, len(rows))
	for _, r := range rows {
		v := CoderInput{ID: r.ID, Seq: r.Seq, Kind: r.Kind, Body: r.Body, TurnID: r.TurnID, QuestionID: r.QuestionID}
		if err = json.Unmarshal(r.Answers, &v.Answers); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}
func (s *Service) ReportCoderCatalog(ctx context.Context, bot uuid.UUID, target PoolTarget, c CoderCatalog) error {
	if c.Available && c.Error != "" || !c.Available && len(c.Changes) != 0 {
		return ErrBadRequest
	}
	if c.Changes == nil {
		c.Changes = []string{}
	}
	for _, name := range c.Changes {
		if !coderChange(name) {
			return ErrBadRequest
		}
	}
	slices.Sort(c.Changes)
	c.Changes = slices.Compact(c.Changes)
	tx, queries, err := s.coderWorker(ctx, bot, target)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if !s.cfg.OpenSpecAnalyticsEnabled {
		return ErrFeatureDisabled
	}
	old, _, err := s.coderCatalog(ctx, queries)
	if err != nil {
		return err
	}
	err = queries.CoderCatalogUpsert(ctx, q.CoderCatalogUpsertParams{PoolID: target.PoolID, Epoch: int64(target.Epoch), Available: c.Available, Changes: c.Changes, Error: c.Error})
	if err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if !reflect.DeepEqual(old, c) {
		s.coderWatches.notify(uuid.Nil)
	}
	return nil
}

func (s *Service) ApplyCoderUpdate(ctx context.Context, bot, id uuid.UUID, target PoolTarget, u CoderUpdate) error {
	if u.OperationID == uuid.Nil || (u.Phase != "" && !coderPhase(u.Phase)) || (u.Slot != "" && !poolSlotID.MatchString(u.Slot)) || len(u.Entries) > 2048 {
		return ErrBadRequest
	}
	if u.ConflictStoppedAt != nil && (u.ConflictStoppedAt.IsZero() || u.Phase != "blocked" || u.TurnID == "" || u.Publication != nil) {
		return ErrBadRequest
	}
	tx, queries, err := s.coderWorker(ctx, bot, target)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	row, err := coderAssigned(ctx, queries, bot, target.PoolID, id)
	if errors.Is(err, ErrNotFound) && u.Publication != nil {
		// A fully verified publication can outlive a reset, even before its first acknowledgement.
		tomb, err := queries.CoderReceipt(ctx, q.CoderReceiptParams{Kind: "reset", ScopeID: target.PoolID, OperationID: id})
		if err != nil {
			return mapped(err)
		}
		p := u.Publication
		if !validCoderPublication(p, id, tomb.TaskID) {
			return ErrBadRequest
		}
		signature, _ := hashJSON([]string{p.ChangeName, p.Repositories[0].Branch})
		if signature != tomb.Fingerprint {
			return ErrStaleTarget
		}
		if _, err = saveCoderPublication(ctx, queries, p); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		s.coderWatches.notify(tomb.TaskID)
		return nil
	}
	if err != nil {
		return err
	}
	key := q.CoderReceiptParams{Kind: "worker", ScopeID: id, OperationID: u.OperationID}
	hash, err := hashJSON(u)
	if err != nil {
		return err
	}
	_, replay, err := coderReceipt(ctx, queries, key, hash)
	if err != nil || replay {
		return err
	}
	if row.Phase == "resetting" && u.Publication == nil {
		return ErrResetPending
	}
	if !s.cfg.OpenSpecAnalyticsEnabled && u.Publication == nil {
		// Finish cleanup or a recorded stop, including its pending timeline,
		// even if the feature flag was switched off during publication.
		if u.TurnID != row.TurnID || !oneOf(row.Phase, "finalizing", "completed", "blocked") || !oneOf(u.Phase, "", "completed", "blocked") {
			return ErrFeatureDisabled
		}
	}
	if p := u.Publication; p != nil {
		if !validCoderPublication(p, id, row.TaskID) || p.ChangeName != row.ChangeName || p.Repositories[0].Branch != row.Branch {
			return ErrBadRequest
		}
		inserted, err := saveCoderPublication(ctx, queries, p)
		if err != nil {
			return err
		}
		if !inserted {
			// An acknowledgement for the same handoff may arrive during a newer turn.
			if err = saveCoderReceipt(ctx, queries, key, row.TaskID, id, hash); err != nil {
				return err
			}
			return tx.Commit(ctx)
		}
		// An earlier worker can have a ready_for_review publication in its outbox.
		if row.Phase != "resetting" && (row.Phase != "publishing" || u.TurnID != row.TurnID || !oneOf(u.Phase, "", "ready_for_review", "finalizing")) {
			return ErrCoderState
		}
		if row.Phase != "resetting" {
			u.Phase = "finalizing"
		}
	} else if oneOf(u.Phase, "ready_for_review", "finalizing") {
		return ErrBadRequest
	}
	if u.Phase == "completed" && (u.TurnID != row.TurnID || !oneOf(row.Phase, "finalizing", "completed")) {
		return ErrCoderState
	}
	if row.Phase == "completed" && (u.Phase != "completed" || len(u.Entries) != 0) {
		return ErrCoderState
	}
	if row.Phase != "resetting" {
		before := row
		if err = advanceCoderTurn(ctx, queries, &row, u); err != nil {
			return err
		}
		if row.PoolID == nil && row.Phase != "queued" {
			// The worker claims after acquiring its local slot and before touching any checkout.
			row.PoolID = &target.PoolID
		}
		if row.Phase == "completed" {
			// Keep the pool identity to fence retries and Reset of this run.
			row.Slot = ""
		} else if u.Slot != "" {
			if row.Slot != "" && row.Slot != u.Slot {
				return ErrStaleTarget
			}
			row.Slot = u.Slot
		}
		if u.Postgres != nil {
			if err = saveCoderPostgres(ctx, queries, &row, before.Slot, u); err != nil {
				return err
			}
		}
		for _, entry := range u.Entries {
			if err = mergeCoderEntry(ctx, queries, &row, entry, before.Phase == "blocked"); err != nil {
				return err
			}
		}
		if u.ConflictStoppedAt != nil {
			count, err := queries.CoderInterruptActivities(ctx, q.CoderInterruptActivitiesParams{
				RunID: row.ID, AfterSeq: row.EntrySeq, StoppedAt: u.ConflictStoppedAt.UTC(),
			})
			if err != nil {
				return err
			}
			row.EntrySeq += count
		}
		if row.Phase != before.Phase {
			if body := coderPhaseDM(row.Phase, u.Entries); body != "" {
				if err := queries.CoderEnqueueDM(ctx, q.CoderEnqueueDMParams{RunID: row.ID, Body: body}); err != nil {
					return err
				}
			}
		}
		if row != before {
			if _, err = saveCoderRun(ctx, queries, row); err != nil {
				return err
			}
		}
	}
	if err = saveCoderReceipt(ctx, queries, key, row.TaskID, id, hash); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	s.coderWatches.notify(row.TaskID)
	return nil
}
func advanceCoderTurn(ctx context.Context, queries *q.Queries, row *q.CoderRun, u CoderUpdate) error {
	next := u.Phase
	if u.TurnID != "" && u.TurnID != row.TurnID {
		if !oneOf(row.Phase, "paused", "waiting", "failed") || !oneOf(next, "working", "preparing") {
			return ErrCoderState
		}
		inputID, err := operationID(u.TurnID)
		if err != nil {
			return err
		}
		input, err := queries.CoderFindInput(ctx, q.CoderFindInputParams{RunID: row.ID, ID: inputID})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrCoderState
		}
		if err != nil {
			return err
		}
		if input.Kind != "prompt" || input.Seq <= row.LastTurnSeq {
			return ErrCoderState
		}
		row.TurnID, row.LastTurnSeq, row.Phase = u.TurnID, input.Seq, next
		return nil
	}
	if next == "" || next == row.Phase {
		return nil
	}
	if next == "blocked" && u.TurnID == row.TurnID && row.Phase != "resetting" {
		row.Phase = next
		return nil
	}
	valid := false
	switch row.Phase {
	case "queued":
		valid = oneOf(next, "preparing", "failed")
	case "preparing":
		valid = oneOf(next, "working", "paused", "failed")
	case "working":
		valid = oneOf(next, "waiting", "publishing", "paused", "failed")
	case "waiting":
		valid = oneOf(next, "working", "paused", "failed")
	case "pausing":
		valid = next == "paused"
	case "publishing":
		valid = oneOf(next, "finalizing", "failed", "paused")
	case "finalizing":
		valid = next == "completed"
	}
	if !valid {
		return ErrCoderState
	}
	row.Phase = next
	return nil
}
func mergeCoderEntry(ctx context.Context, queries *q.Queries, row *q.CoderRun, e CoderEntry, wasBlocked bool) error {
	if e.Key == coderPostgresKey || e.Kind == "postgres" || e.Postgres != nil || (e.ShellDatabase != nil && (e.Kind != "tool" || !e.ShellDatabase.valid())) {
		return ErrBadRequest
	}
	if e.Key == "" || len(e.Key) > 1024 || strings.HasPrefix(e.Key, "input/") || e.Kind == "" || len(e.Kind) > 64 || e.TurnID != row.TurnID {
		return ErrBadRequest
	}
	if e.Kind == "question" && (e.QuestionID == "" || len(e.Questions) == 0) {
		return ErrBadRequest
	}
	prior, err := queries.CoderGetEntry(ctx, q.CoderGetEntryParams{RunID: row.ID, Key: e.Key})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	newQuestion := errors.Is(err, pgx.ErrNoRows) && e.Kind == "question" && e.Status == "pending" && oneOf(row.Phase, "working", "waiting")
	lateLive := wasBlocked && oneOf(e.Kind, "tool", "model", "assistant") && oneOf(e.Status, "running", "pending")
	if lateLive && errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err == nil {
		var old CoderEntry
		if err = json.Unmarshal(prior.Content, &old); err != nil {
			return err
		}
		if old.TurnID != e.TurnID || old.Kind != e.Kind || old.QuestionID != e.QuestionID {
			return ErrIdempotencyConflict
		}
		if old.Kind == "question" && len(old.Answers) > 0 {
			e.Answers = old.Answers
			if e.Status == "pending" {
				e.Status = old.Status
			}
		}
		// Kilo can finish the tool before the worker has its Git exit status.
		// Let the worker correct that row while keeping the failure terminal.
		correctedTool := e.Kind == "tool" && old.Status == "completed" && e.Status == "failed"
		if lateLive || (!correctedTool && oneOf(old.Status, "completed", "error", "failed", "cancelled", "interrupted", "answered", "superseded") && e.Status != old.Status) {
			return nil
		}
		if e.Kind == "tool" {
			// The first terminal result can confirm a different selection from an
			// in-flight observation. Reconnects can omit or replay that evidence.
			oldFinal := oneOf(old.Status, "completed", "failed", "error", "interrupted", "cancelled")
			newFinal := oneOf(e.Status, "completed", "failed", "error", "interrupted", "cancelled")
			if old.ShellDatabase != nil && (e.ShellDatabase == nil || oldFinal || !newFinal) {
				e.ShellDatabase = old.ShellDatabase
			}
			// Reconnect snapshots can omit details or arrive with an earlier output prefix.
			if len(e.Input) == 0 || string(e.Input) == "null" {
				e.Input = old.Input
			}
			if strings.HasPrefix(old.Output, e.Output) {
				e.Output = old.Output
			}
			if strings.HasPrefix(old.Body, e.Body) {
				e.Body = old.Body
			}
			if strings.HasPrefix(old.Error, e.Error) {
				e.Error = old.Error
			}
			e.Truncated = e.Truncated || old.Truncated
		}
		if wasBlocked && old.Status == "interrupted" && old.FinishedAt != nil {
			e.FinishedAt = old.FinishedAt
			e.StartedAt = old.StartedAt
		}
	}
	if err := writeCoderEntry(ctx, queries, row, e); err != nil {
		return err
	}
	if newQuestion {
		return queries.CoderEnqueueDM(ctx, q.CoderEnqueueDMParams{RunID: row.ID, Body: coderQuestionDM(e)})
	}
	return nil
}
func saveCoderPublication(ctx context.Context, queries *q.Queries, p *CoderPublication) (bool, error) {
	repos, err := json.Marshal(p.Repositories)
	if err != nil {
		return false, err
	}
	when := p.VerifiedAt.UTC().Truncate(time.Microsecond)
	inserted, err := queries.CoderPublicationCreate(ctx, q.CoderPublicationCreateParams{ID: p.ID, TaskID: p.TaskID, RunID: p.RunID, ChangeName: p.ChangeName, VerifiedAt: when, Repositories: repos})
	if err != nil || inserted != 0 {
		return inserted != 0, err
	}
	old, err := queries.CoderGetPublication(ctx, q.CoderGetPublicationParams{ID: p.ID, TaskID: p.TaskID})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, ErrIdempotencyConflict
	}
	if err != nil {
		return false, err
	}
	same, err := coderPublication(old)
	if err != nil {
		return false, err
	}
	if same.RunID != p.RunID || same.ChangeName != p.ChangeName || !same.VerifiedAt.Equal(when) || !slices.Equal(same.Repositories, p.Repositories) {
		return false, ErrIdempotencyConflict
	}
	return false, nil
}
func (s *Service) CompleteCoderReset(ctx context.Context, bot, id uuid.UUID, target PoolTarget) error {
	tx, queries, err := s.coderWorker(ctx, bot, target)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	key := q.CoderReceiptParams{Kind: "reset", ScopeID: target.PoolID, OperationID: id}
	if _, err := queries.CoderReceipt(ctx, key); err == nil {
		return nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	row, err := coderAssigned(ctx, queries, bot, target.PoolID, id)
	if err != nil {
		return err
	}
	if err = finishCoderReset(ctx, queries, row, target.PoolID, nil); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	s.coderWatches.notify(row.TaskID)
	return nil
}

func finishCoderReset(ctx context.Context, queries *q.Queries, row q.CoderRun, pool uuid.UUID, administrator *uuid.UUID) error {
	if row.Phase != "resetting" {
		return ErrResetNotRequested
	}
	signature, _ := hashJSON([]string{row.ChangeName, row.Branch})
	if err := queries.CoderSaveResetReceipt(ctx, q.CoderSaveResetReceiptParams{
		PoolID: pool, RunID: row.ID, TaskID: row.TaskID, Fingerprint: signature, ConfirmedBy: administrator,
	}); err != nil {
		return err
	}
	if err := queries.CoderReleaseReceipts(ctx, row.ID); err != nil {
		return err
	}
	if err := queries.CoderRetireInputs(ctx, row.ID); err != nil {
		return err
	}
	return queries.CoderRunDelete(ctx, row.ID)
}
