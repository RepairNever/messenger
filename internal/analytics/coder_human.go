package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"msgnr/internal/features"
	q "msgnr/internal/gen/analyticsqueries"
)

// Subscriptions only wake a GET. All data comes from the authorized database snapshot.
// A bounded recheck also covers catalog expiry and writes from another Msgnr instance.
type coderWatches struct {
	mu    sync.Mutex
	tasks map[uuid.UUID]map[chan struct{}]bool
}

func (w *coderWatches) subscribe(id uuid.UUID) (<-chan struct{}, func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.tasks == nil {
		w.tasks = make(map[uuid.UUID]map[chan struct{}]bool)
	}
	if w.tasks[id] == nil {
		w.tasks[id] = make(map[chan struct{}]bool)
	}
	ch := make(chan struct{}, 1)
	w.tasks[id][ch] = true
	return ch, func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		delete(w.tasks[id], ch)
		if len(w.tasks[id]) == 0 {
			delete(w.tasks, id)
		}
	}
}
func (w *coderWatches) notify(id uuid.UUID) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for task, listeners := range w.tasks {
		if id != uuid.Nil && task != id {
			continue
		}
		for ch := range listeners {
			select {
			case ch <- struct{}{}:
			default:
			}
		}
	}
}

func (s *Service) coderHuman(ctx context.Context, queries *q.Queries, actor uuid.UUID) error {
	if err := requireUser(ctx, queries, actor); err != nil {
		return err
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err == nil && !flags.OpenSpecAnalytics {
		return ErrFeatureDisabled
	}
	return err
}
func (s *Service) coderCatalog(ctx context.Context, queries *q.Queries) (CoderCatalog, uuid.UUID, error) {
	bot, err := uuid.Parse(s.cfg.OpenSpecAnalyticsBotUserID)
	if err != nil {
		return CoderCatalog{}, uuid.Nil, ErrFeatureDisabled
	}
	row, err := queries.CoderCatalogForBot(ctx, bot)
	if errors.Is(err, pgx.ErrNoRows) {
		return CoderCatalog{Changes: []string{}, Error: "Waiting for a current worker catalog"}, uuid.Nil, nil
	}
	if err != nil {
		return CoderCatalog{}, uuid.Nil, err
	}
	return CoderCatalog{Available: row.Available, Changes: row.Changes, Error: row.Error}, row.PoolID, nil
}
func coderWorkerStatus(ctx context.Context, queries *q.Queries, run q.CoderRun, actor uuid.UUID) (*CoderWorkerStatus, error) {
	if run.Phase == "completed" {
		return nil, nil
	}
	status := &CoderWorkerStatus{State: "unreported", PoolID: run.PoolID}
	pool, err := queries.AnalyticsPoolHeartbeat(ctx, q.AnalyticsPoolHeartbeatParams{BotID: run.AssignedBotID, OwnerPool: run.PoolID})
	if errors.Is(err, pgx.ErrNoRows) {
		return status, nil
	}
	if err != nil {
		return nil, err
	}
	status.PoolID = &pool.PoolID
	switch {
	case !pool.Active:
		status.State = "retired"
		if run.Phase == "resetting" {
			status.CanConfirmCleanup, err = queries.AnalyticsAdminAllowed(ctx, actor)
		}
	case pool.FreshForMs > 0:
		status.State = "fresh"
		status.FreshForMS = pool.FreshForMs
	case pool.ReportSequence > 0:
		status.State = "stale"
	}
	return status, err
}
func (s *Service) CoderTask(ctx context.Context, task, actor, expectedRun uuid.UUID, after int64) (CoderSnapshot, error) {
	out := CoderSnapshot{Entries: []CoderEntry{}, Publications: []CoderPublication{}}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.coderHuman(ctx, queries, actor); err != nil {
		return out, err
	}
	if _, err = queries.AnalyticsTask(ctx, task); err != nil {
		return out, mapped(err)
	}
	out.Catalog, _, err = s.coderCatalog(ctx, queries)
	if err != nil {
		return out, err
	}
	suggested, err := queries.CoderSuggestedChange(ctx, task)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if out.Catalog.Available && slices.Contains(out.Catalog.Changes, suggested) {
		out.SuggestedChange = suggested
	}
	row, err := queries.CoderRunByTask(ctx, task)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if err == nil {
		run := coderRun(row)
		out.Run = &run
		out.Postgres, err = coderPostgresForRun(ctx, queries, row.ID)
		if err != nil {
			return out, err
		}
		out.Worker, err = coderWorkerStatus(ctx, queries, row, actor)
		if err != nil {
			return out, err
		}
		if row.ID != expectedRun {
			after = 0
		}
		entries, err := queries.CoderEntries(ctx, q.CoderEntriesParams{RunID: row.ID, AfterSeq: after})
		if err != nil {
			return out, err
		}
		if len(entries) > 200 {
			entries = entries[:200]
			out.More = true
		}
		for _, entry := range entries {
			var item CoderEntry
			if err := json.Unmarshal(entry.Content, &item); err != nil {
				return out, err
			}
			item.Seq, item.FirstSeq = entry.Seq, entry.FirstSeq
			// The report is already in the snapshot; retain the entry cursor for pagination.
			item.Postgres = nil
			out.Entries = append(out.Entries, item)
		}
	}
	pubs, err := queries.CoderPublications(ctx, task)
	if err != nil {
		return out, err
	}
	ids := make([]uuid.UUID, 0, len(pubs))
	for _, row := range pubs {
		p, err := coderPublication(row)
		if err != nil {
			return out, err
		}
		out.Publications = append(out.Publications, p)
		ids = append(ids, p.ID)
	}
	// A heartbeat's remaining duration changes between reads. Wake the reader
	// on expiry, retirement, a new owner or a change in cleanup authority.
	var worker CoderWorkerStatus
	if out.Worker != nil {
		worker = *out.Worker
		worker.FreshForMS = 0
	}
	out.Cursor, err = hashJSON([]any{row.ID, row.Revision, ids, out.Catalog, out.SuggestedChange, worker})
	if err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
func (s *Service) WaitCoderTask(ctx context.Context, task, actor, run uuid.UUID, after int64, cursor string, wait time.Duration) (CoderSnapshot, error) {
	updates, unsubscribe := s.coderWatches.subscribe(task)
	defer unsubscribe()
	deadline := time.Now().Add(wait)
	for {
		value, err := s.CoderTask(ctx, task, actor, run, after)
		remaining := time.Until(deadline)
		if err != nil || cursor == "" || value.Cursor != cursor || len(value.Entries) > 0 || remaining <= 0 {
			return value, err
		}
		recheck := min(remaining, 2*time.Second)
		if value.Worker != nil && value.Worker.FreshForMS > 0 {
			recheck = min(recheck, time.Duration(value.Worker.FreshForMS)*time.Millisecond)
		}
		timer := time.NewTimer(recheck)
		select {
		case <-ctx.Done():
			timer.Stop()
			return CoderSnapshot{}, ctx.Err()
		case <-updates:
			timer.Stop()
		case <-timer.C:
		}
	}
}

// ConfirmCoderCleanup records an administrator's attestation that the retired
// worker stopped and its local Coder state was removed. An expired heartbeat
// never establishes disposal. A retired pool ID cannot register again.
func (s *Service) ConfirmCoderCleanup(ctx context.Context, task, actor uuid.UUID, req CoderCleanupConfirmation) error {
	if req.RunID == uuid.Nil || req.PoolID == uuid.Nil || !req.CleanupConfirmed {
		return ErrBadRequest
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.requireAdmin(ctx, queries, actor); err != nil {
		return err
	}
	// Lock the named run, including across simultaneous operator confirmations.
	// A replay after its deletion only inspects the old run's receipt.
	row, err := queries.CoderRunLocked(ctx, req.RunID)
	if errors.Is(err, pgx.ErrNoRows) {
		receipt, err := queries.CoderReceipt(ctx, q.CoderReceiptParams{Kind: "reset", ScopeID: req.PoolID, OperationID: req.RunID})
		if err != nil {
			return mapped(err)
		}
		if receipt.TaskID != task || receipt.CleanupConfirmedBy == nil {
			return ErrNotFound
		}
		return nil
	}
	if err != nil {
		return err
	}
	if row.TaskID != task {
		return ErrNotFound
	}
	if row.Phase != "resetting" || row.PoolID == nil || *row.PoolID != req.PoolID {
		return ErrCoderCleanup
	}
	pool, err := queries.AnalyticsPoolHeartbeat(ctx, q.AnalyticsPoolHeartbeatParams{BotID: row.AssignedBotID, OwnerPool: row.PoolID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && pool.Active) {
		return ErrCoderCleanup
	}
	if err != nil {
		return err
	}
	if err = finishCoderReset(ctx, queries, row, req.PoolID, &actor); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	s.coderWatches.notify(task)
	return nil
}
func (s *Service) CoderTaskPublication(ctx context.Context, task, actor, id uuid.UUID) (CoderPublication, error) {
	if err := s.coderHuman(ctx, s.q, actor); err != nil {
		return CoderPublication{}, err
	}
	row, err := s.q.CoderGetPublication(ctx, q.CoderGetPublicationParams{ID: id, TaskID: task})
	if err != nil {
		return CoderPublication{}, mapped(err)
	}
	return coderPublication(row)
}

func coderReceipt(ctx context.Context, queries *q.Queries, key q.CoderReceiptParams, hash string) (q.CoderReceipt, bool, error) {
	row, err := queries.CoderReceipt(ctx, key)
	if errors.Is(err, pgx.ErrNoRows) {
		return row, false, nil
	}
	if err != nil {
		return row, false, err
	}
	if row.Fingerprint == "" && key.Kind == "human" {
		return row, true, ErrOperationRetired
	}
	if row.Fingerprint != hash {
		return row, true, ErrIdempotencyConflict
	}
	return row, true, nil
}
func saveCoderReceipt(ctx context.Context, queries *q.Queries, key q.CoderReceiptParams, task, run uuid.UUID, hash string) error {
	err := queries.CoderSaveReceipt(ctx, q.CoderSaveReceiptParams{Kind: key.Kind, ScopeID: key.ScopeID, OperationID: key.OperationID, TaskID: task, RunID: run, Fingerprint: hash})
	var pe *pgconn.PgError
	if errors.As(err, &pe) && pe.Code == "23505" {
		return ErrIdempotencyConflict
	}
	return err
}
func (s *Service) StartCoder(ctx context.Context, task, actor uuid.UUID, req CoderStart) (CoderRun, error) {
	var out CoderRun
	if req.OperationID == uuid.Nil || !coderChange(req.ChangeName) || !coderBranch(req.Branch) {
		return out, ErrBadRequest
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.coderHuman(ctx, queries, actor); err != nil {
		return out, err
	}
	header, err := queries.AnalyticsTaskForStart(ctx, task)
	if err != nil {
		return out, mapped(err)
	}
	key := q.CoderReceiptParams{Kind: "human", ScopeID: actor, OperationID: req.OperationID}
	hash, _ := hashJSON([]any{"start", task, req})
	old, replay, err := coderReceipt(ctx, queries, key, hash)
	if err != nil {
		return out, err
	}
	row, err := queries.CoderRunByTask(ctx, task)
	if replay && (errors.Is(err, pgx.ErrNoRows) || old.RunID != row.ID) {
		return out, ErrOperationRetired
	}
	if errors.Is(err, pgx.ErrNoRows) {
		catalog, _, err := s.coderCatalog(ctx, queries)
		if err != nil {
			return out, err
		}
		if !catalog.Available || !slices.Contains(catalog.Changes, req.ChangeName) {
			return out, ErrCoderCatalog
		}
		id := uuid.New()
		bot, _ := uuid.Parse(s.cfg.OpenSpecAnalyticsBotUserID)
		row, err = queries.CoderRunCreate(ctx, q.CoderRunCreateParams{ID: id, TaskID: task, TaskPublicID: header.PublicID, AssignedBotID: bot, CreatedBy: actor, ChangeName: req.ChangeName, Branch: req.Branch, TurnID: id.String()})
		if err != nil {
			return out, err
		}
	} else if err != nil {
		return out, err
	}
	if row.Phase == "resetting" {
		return out, ErrResetPending
	}
	if !replay {
		if err = saveCoderReceipt(ctx, queries, key, task, row.ID, hash); err != nil {
			return out, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return out, err
	}
	s.coderWatches.notify(task)
	return coderRun(row), nil
}

func (s *Service) SubmitCoder(ctx context.Context, task, actor uuid.UUID, req CoderSubmit) (CoderRun, error) {
	var out CoderRun
	if req.OperationID == uuid.Nil || req.RunID == uuid.Nil || !oneOf(req.Kind, "prompt", "answer", "pause", "reset") {
		return out, ErrBadRequest
	}
	if req.Answers == nil {
		req.Answers = [][]string{}
	}
	if (req.Kind == "prompt") != (strings.TrimSpace(req.Body) != "") || (req.Kind == "answer") != (len(req.Answers) > 0 && req.QuestionID != "") || (req.Kind != "answer" && (req.QuestionID != "" || len(req.Answers) != 0)) {
		return out, ErrBadRequest
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.coderHuman(ctx, queries, actor); err != nil {
		return out, err
	}
	key := q.CoderReceiptParams{Kind: "human", ScopeID: actor, OperationID: req.OperationID}
	hash, _ := hashJSON([]any{"input", task, req})
	row, err := queries.CoderRunLocked(ctx, req.RunID)
	if errors.Is(err, pgx.ErrNoRows) && req.Kind == "reset" {
		// An already-completed run can be removed in this HTTP request.
		// A lost reply must not target a replacement on the same task.
		old, replay, checkErr := coderReceipt(ctx, queries, key, hash)
		if checkErr != nil {
			return out, checkErr
		}
		if replay && old.RunID == req.RunID && old.TaskID == task {
			return CoderRun{ID: req.RunID, TaskID: task, Phase: "resetting"}, nil
		}
	}
	if err != nil {
		return out, mapped(err)
	}
	if row.TaskID != task {
		return out, ErrNotFound
	}
	_, replay, err := coderReceipt(ctx, queries, key, hash)
	if err != nil {
		return out, err
	}
	if replay {
		return coderRun(row), nil
	}
	if row.Phase == "completed" && req.Kind == "reset" {
		// The original pool already confirmed that it removed private state
		// and freed the slot. It may be offline by the time the user resets.
		if row.PoolID == nil {
			return out, ErrCoderState
		}
		row.Phase = "resetting"
		if err = finishCoderReset(ctx, queries, row, *row.PoolID, nil); err != nil {
			return out, err
		}
		if err = saveCoderReceipt(ctx, queries, key, task, row.ID, hash); err != nil {
			return out, err
		}
		if err = tx.Commit(ctx); err != nil {
			return out, err
		}
		s.coderWatches.notify(task)
		return CoderRun{ID: row.ID, TaskID: task, Phase: "resetting"}, nil
	}
	if row.Phase == "resetting" && req.Kind != "reset" {
		return out, ErrResetPending
	}
	if req.Kind != "reset" && row.PoolID != nil {
		// Pool registration never locks a Coder run. Locking this pool row
		// fences its retirement without acquiring the worker's advisory lock.
		active, err := queries.CoderInputPoolActive(ctx, q.CoderInputPoolActiveParams{BotID: row.AssignedBotID, PoolID: *row.PoolID})
		if errors.Is(err, pgx.ErrNoRows) {
			return out, ErrCoderState
		}
		if err != nil {
			return out, err
		}
		if !active {
			return out, ErrCoderPoolRetired
		}
	}
	if req.Kind != "reset" && req.TurnID != "" && req.TurnID != row.TurnID {
		return out, ErrCoderState
	}
	inputID := uuid.New()
	turn := row.TurnID
	switch req.Kind {
	case "reset":
		row.Phase = "resetting"
	case "pause":
		if req.TurnID == "" || !oneOf(row.Phase, "working", "waiting", "pausing") {
			return out, ErrCoderState
		}
		row.Phase = "pausing"
	case "prompt":
		if !oneOf(row.Phase, "paused", "failed", "waiting") {
			return out, ErrCoderState
		}
		if row.Phase == "waiting" {
			pending, err := queries.CoderPendingQuestion(ctx, q.CoderPendingQuestionParams{RunID: row.ID, TurnID: row.TurnID})
			if err != nil {
				return out, err
			}
			if pending {
				return out, ErrQuestionConflict
			}
		}

		pending, err := queries.CoderPendingPrompt(ctx, q.CoderPendingPromptParams{RunID: row.ID, LastTurnSeq: row.LastTurnSeq})
		if err != nil {
			return out, err
		}
		if pending {
			return out, ErrCoderState
		}
		turn = inputID.String()
	case "answer":
		if row.Phase != "waiting" || req.TurnID == "" {
			return out, ErrQuestionConflict
		}
		saved, err := queries.CoderFindQuestion(ctx, q.CoderFindQuestionParams{RunID: row.ID, QuestionID: req.QuestionID})
		if err != nil {
			return out, mapped(err)
		}
		var item CoderEntry
		if err = json.Unmarshal(saved.Content, &item); err != nil {
			return out, err
		}
		if item.Status != "pending" || item.TurnID != turn {
			return out, ErrQuestionConflict
		}
		if !matchesQuestion(item.Questions, req.Answers) {
			return out, ErrBadRequest
		}
		item.Status = "submitted"
		item.Answers = req.Answers
		if err = writeCoderEntry(ctx, queries, &row, item); err != nil {
			return out, err
		}
	}
	row.InputSeq++
	answers, _ := json.Marshal(req.Answers)
	err = queries.CoderInputCreate(ctx, q.CoderInputCreateParams{RunID: row.ID, Seq: row.InputSeq, ID: inputID, Kind: req.Kind, Body: req.Body, TurnID: turn, QuestionID: req.QuestionID, Answers: answers, CreatedBy: actor})
	if err != nil {
		return out, err
	}
	if req.Kind == "prompt" || req.Kind == "answer" {
		now := time.Now().UTC()
		entry := CoderEntry{Key: "input/" + inputID.String(), Kind: "input", TurnID: turn, Body: req.Body, Status: "submitted", QuestionID: req.QuestionID, Answers: req.Answers, StartedAt: &now}
		if err = writeCoderEntry(ctx, queries, &row, entry); err != nil {
			return out, err
		}
	}
	row, err = saveCoderRun(ctx, queries, row)
	if err != nil {
		return out, err
	}
	if err = saveCoderReceipt(ctx, queries, key, task, row.ID, hash); err != nil {
		return out, err
	}
	if err = tx.Commit(ctx); err != nil {
		return out, err
	}
	s.coderWatches.notify(task)
	return coderRun(row), nil
}
func saveCoderRun(ctx context.Context, queries *q.Queries, r q.CoderRun) (q.CoderRun, error) {
	return queries.CoderRunUpdate(ctx, q.CoderRunUpdateParams{ID: r.ID, Phase: r.Phase, TurnID: r.TurnID, Slot: r.Slot, InputSeq: r.InputSeq, EntrySeq: r.EntrySeq, LastTurnSeq: r.LastTurnSeq, PoolID: r.PoolID})
}
func writeCoderEntry(ctx context.Context, queries *q.Queries, r *q.CoderRun, item CoderEntry) error {
	item.Seq, item.FirstSeq, item.DetailsDeferred = 0, 0, false
	raw, err := json.Marshal(item)
	if err != nil {
		return err
	}

	var preview []byte
	if item.Kind == "tool" && len(item.Input)+len(item.Output)+len(item.Error)+len(item.Body) > 8<<10 {
		item.Input = coderPreviewInput(item.Input)
		item.Output, item.Error, item.Body, item.DetailsDeferred = "", "", "", true
		preview, err = json.Marshal(item)
		if err != nil {
			return err
		}
	}
	next := r.EntrySeq + 1
	changed, err := queries.CoderEntryUpsert(ctx, q.CoderEntryUpsertParams{RunID: r.ID, Key: item.Key, FirstSeq: next, Content: raw, Preview: preview})
	if err == nil && changed > 0 {
		r.EntrySeq = next
	}
	return err
}

func coderPreviewInput(raw json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil
	}
	preview := make(map[string]string)
	for _, key := range []string{"command", "cmd", "workdir", "cwd", "working_directory", "filePath", "path", "file_path", "pattern", "repository"} {
		v, ok := fields[key]
		if !ok {
			continue
		}
		var text string
		if err := json.Unmarshal(v, &text); err != nil {
			var args []string
			if err = json.Unmarshal(v, &args); err != nil {
				continue
			}
			text = strings.Join(args, " ")
		}
		if len(text) > 256 {
			end := 256
			for !utf8.RuneStart(text[end]) {
				end--
			}
			text = text[:end] + "…"
		}
		if text != "" {
			preview[key] = text
		}
	}
	if len(preview) == 0 {
		return nil
	}
	data, _ := json.Marshal(preview)
	return data
}

func (s *Service) CoderTaskEntry(ctx context.Context, task, actor, run uuid.UUID, key string) (CoderEntry, error) {
	if err := s.coderHuman(ctx, s.q, actor); err != nil {
		return CoderEntry{}, err
	}
	row, err := s.q.CoderEntryForTask(ctx, q.CoderEntryForTaskParams{TaskID: task, RunID: run, Key: key})
	if err != nil {
		return CoderEntry{}, mapped(err)
	}
	var item CoderEntry
	if err = json.Unmarshal(row.Content, &item); err != nil {
		return item, err
	}
	item.FirstSeq, item.Seq = row.FirstSeq, row.Seq
	return item, nil
}
