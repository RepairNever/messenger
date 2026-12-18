package analytics

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.uber.org/zap"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"msgnr/internal/config"
	"msgnr/internal/events"
	"msgnr/internal/features"
	q "msgnr/internal/gen/analyticsqueries"
	packetspb "msgnr/internal/gen/proto"
	"msgnr/internal/storage"
)

const WorkspaceResetRequiredCode = "workspace_reset_required"

var (
	ErrWorkspaceResetRequired = errors.New("workspace projects changed or a checkout is missing. Use Reset analytics to start again")
	ErrResetPending           = errors.New("analytics reset is pending")
	ErrResetNotRequested      = errors.New("analytics reset has not been requested")
	ErrOperationRetired       = errors.New("operation belongs to a deleted analysis")
	ErrNotFound               = errors.New("analytics record not found")
	ErrForbidden              = errors.New("analytics access denied")
	ErrBadRequest             = errors.New("malformed analytics request")
	ErrFeatureDisabled        = errors.New("OpenSpec analytics is disabled")
	ErrIdempotencyConflict    = errors.New("operation ID already binds a different request")
	ErrQuestionConflict       = errors.New("question was changed or already answered")
)

// QuestionConflict includes the authoritative state needed to refresh a stale form.
type QuestionConflict struct{ Question Question }

func (e *QuestionConflict) Error() string { return ErrQuestionConflict.Error() }
func (e *QuestionConflict) Unwrap() error { return ErrQuestionConflict }
func questionConflict(row q.AnalyticsQuestion) error {
	question, err := questionRecord(row)
	if err != nil {
		return err
	}
	return &QuestionConflict{Question: question}
}

type Service struct {
	reportStore  storage.Storage
	coderWatches coderWatches
	pool         *pgxpool.Pool
	q            *q.Queries
	cfg          *config.Config
	log          *zap.Logger
	events       *events.Store
}

func NewService(pool *pgxpool.Pool, cfg *config.Config, log *zap.Logger) *Service {
	return &Service{pool: pool, q: q.New(pool), cfg: cfg, log: log, events: events.NewStore(pool)}
}

func (s *Service) Features(ctx context.Context) (features.Features, error) {
	return features.Resolve(ctx, s.cfg, s.pool)
}

func requireUser(ctx context.Context, queries *q.Queries, id uuid.UUID) error {
	active, err := queries.AnalyticsActiveUser(ctx, id)
	if err != nil {
		return err
	}
	if !active {
		return ErrForbidden
	}
	return nil
}
func mapped(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}
func operationID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil || id == uuid.Nil {
		return uuid.Nil, ErrBadRequest
	}
	return id, nil
}
func hashJSON(value any) (string, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:]), nil
}
func (s *Service) Start(ctx context.Context, taskID, actorID uuid.UUID, operation string) (Session, error) {
	var out Session
	key, err := operationID(operation)
	if err != nil {
		return out, err
	}
	tx, err := events.BeginTx(ctx, s.pool)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = requireUser(ctx, queries, actorID); err != nil {
		return out, err
	}
	task, err := queries.AnalyticsTaskForStart(ctx, taskID)
	if err != nil {
		return out, mapped(err)
	}
	row, lookupErr := queries.AnalyticsSessionByTask(ctx, taskID)
	if lookupErr != nil && !errors.Is(lookupErr, pgx.ErrNoRows) {
		return out, lookupErr
	}
	if row.ResetRequestedAt != nil {
		return out, ErrResetPending
	}
	hash, _ := hashJSON("start/" + taskID.String())
	op := receiptOperation{"user", actorID, key, hash}
	previous, err := op.find(ctx, queries)
	if err != nil {
		return out, err
	}
	if previous != nil {
		err = json.Unmarshal(previous.Snapshot, &out)
		return out, err
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err != nil {
		return out, err
	}
	if !flags.OpenSpecAnalytics {
		return out, ErrFeatureDisabled
	}
	if errors.Is(lookupErr, pgx.ErrNoRows) {
		source := Source{Title: task.Title, Description: task.Description, CapturedAt: time.Now().UTC(), TaskUpdatedAt: task.UpdatedAt.UTC()}
		body := ""
		if task.Description != nil {
			body = *task.Description
			source.Images = taskImages(taskID, body)
			sum := sha256.Sum256([]byte(body))
			hash := hex.EncodeToString(sum[:])
			source.DescriptionSHA256 = &hash
		}
		raw, err := json.Marshal(source)
		if err != nil {
			return out, err
		}
		bot, _ := uuid.Parse(s.cfg.OpenSpecAnalyticsBotUserID)
		row, err = queries.AnalyticsSessionCreate(ctx, q.AnalyticsSessionCreateParams{ID: uuid.New(), TaskID: taskID, TaskPublicID: task.PublicID, AssignedBotID: bot, CreatedBy: actorID, Source: raw})
		if err != nil {
			return out, err
		}
		_, err = s.insertInput(ctx, tx, queries, row, actorID, key, InputRequest{Kind: "start", Body: body, Answers: [][]string{}})
		if err != nil {
			return out, err
		}
		row, err = queries.AnalyticsSession(ctx, row.ID)
		if err != nil {
			return out, err
		}
	}
	out, err = sessionRecord(row)
	if err != nil {
		return out, err
	}
	if err = op.saveSnapshot(ctx, queries, row.ID, out); err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
func validateInput(req *InputRequest) error {
	if req.Answers == nil {
		req.Answers = [][]string{}
	}
	switch req.Kind {
	case "message":
		if strings.TrimSpace(req.Body) == "" || req.QuestionID != nil || req.QuestionRevision != nil || len(req.Answers) != 0 {
			return ErrBadRequest
		}
	case "cancel":
		if req.Body != "" || req.QuestionID != nil || req.QuestionRevision != nil || len(req.Answers) != 0 {
			return ErrBadRequest
		}
	case "answer":
		if req.Body != "" || req.QuestionID == nil || req.QuestionRevision == nil || *req.QuestionRevision < 1 || len(req.Answers) == 0 {
			return ErrBadRequest
		}
		if _, err := operationID(*req.QuestionID); err != nil {
			return err
		}
	default:
		return ErrBadRequest
	}
	return nil
}
func validateAnswers(items []QuestionItem, answers [][]string) error {
	if len(items) != len(answers) {
		return ErrBadRequest
	}
	for i, item := range items {
		if len(answers[i]) == 0 || (!item.Multiple && len(answers[i]) != 1) {
			return ErrBadRequest
		}
		seen := map[string]bool{}
		for _, answer := range answers[i] {
			if strings.TrimSpace(answer) == "" || seen[answer] {
				return ErrBadRequest
			}
			seen[answer] = true
			if !item.AllowCustom {
				found := false
				for _, option := range item.Options {
					if option.Label == answer {
						found = true
						break
					}
				}
				if !found {
					return ErrBadRequest
				}
			}
		}
	}
	return nil
}
func (s *Service) SubmitInput(ctx context.Context, sessionID, actorID uuid.UUID, req InputRequest) (InputReceipt, error) {
	var out InputReceipt
	key, err := operationID(req.ClientOperationID)
	if err != nil {
		return out, err
	}
	if err = validateInput(&req); err != nil {
		return out, err
	}
	tx, err := events.BeginTx(ctx, s.pool)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = requireUser(ctx, queries, actorID); err != nil {
		return out, err
	}
	session, err := queries.AnalyticsSessionForUpdate(ctx, sessionID)
	if errors.Is(err, pgx.ErrNoRows) {
		if _, spentErr := lookupReceipt(ctx, queries, "user", actorID, key); spentErr != nil {
			return out, spentErr
		}
	}
	if err != nil {
		return out, mapped(err)
	}
	// Existing task routes permit all active workspace users. Keep that policy.
	if _, err = queries.AnalyticsTask(ctx, session.TaskID); err != nil {
		return out, mapped(err)
	}
	if session.ResetRequestedAt != nil {
		return out, ErrResetPending
	}
	canonical := req
	canonical.ClientOperationID = ""
	hash, err := hashJSON(struct {
		SessionID uuid.UUID
		Input     InputRequest
	}{sessionID, canonical})
	if err != nil {
		return out, err
	}
	op := receiptOperation{"user", actorID, key, hash}
	previous, err := op.find(ctx, queries)
	if err != nil {
		return out, err
	}
	if previous != nil {
		entry, err := receiptEntry(ctx, queries, previous)
		if err != nil {
			return out, err
		}
		return originalInputReceipt(entry)
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, queries)
	if err != nil {
		return out, err
	}
	if !flags.OpenSpecAnalytics && req.Kind != "cancel" {
		return out, ErrFeatureDisabled
	}
	blocker, err := workspaceResetEntry(ctx, queries, sessionID)
	if err != nil {
		return out, err
	}
	var question *q.AnalyticsQuestion
	if req.Kind == "answer" {
		qid, _ := uuid.Parse(*req.QuestionID)
		row, err := queries.AnalyticsQuestion(ctx, q.AnalyticsQuestionParams{SessionID: sessionID, ID: qid})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				if blocker != nil {
					return out, ErrWorkspaceResetRequired
				}
				return out, ErrQuestionConflict
			}
			return out, err
		}
		question = &row
		if row.AnswerInputID != nil {
			entry, err := queries.AnalyticsInputEntry(ctx, q.AnalyticsInputEntryParams{SessionID: sessionID, InputID: row.AnswerInputID})
			if err != nil {
				return out, err
			}
			out, err = originalInputReceipt(entryRecord(entry))
			if err != nil {
				return out, err
			}
			saved := out.Input
			if saved.CreatedBy != actorID.String() || saved.QuestionRevision == nil || *saved.QuestionRevision != *req.QuestionRevision || !reflect.DeepEqual(saved.Answers, req.Answers) {
				if blocker != nil {
					return out, ErrWorkspaceResetRequired
				}
				return InputReceipt{}, questionConflict(row)
			}
			if err = op.saveEntry(ctx, queries, sessionID, out.Entry); err != nil {
				return out, err
			}
			return out, tx.Commit(ctx)
		}
	}
	if blocker != nil {
		return out, ErrWorkspaceResetRequired
	}
	if question != nil {
		if question.Status != "pending" || question.Revision != int64(*req.QuestionRevision) {
			return out, questionConflict(*question)
		}
		var items []QuestionItem
		if err = json.Unmarshal(question.Items, &items); err != nil {
			return out, err
		}
		if err = validateAnswers(items, req.Answers); err != nil {
			return out, err
		}
	}
	out, err = s.insertInput(ctx, tx, queries, session, actorID, key, req)
	if err != nil {
		return out, err
	}
	if question != nil {
		id, _ := uuid.Parse(out.Input.ID)
		if err = queries.AnalyticsSubmitQuestion(ctx, q.AnalyticsSubmitQuestionParams{SessionID: sessionID, ID: question.ID, AnswerInputID: &id}); err != nil {
			return out, err
		}
	}
	if err = op.saveEntry(ctx, queries, sessionID, out.Entry); err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
func (s *Service) insertInput(ctx context.Context, tx pgx.Tx, queries *q.Queries, session q.AnalyticsSession, actor, key uuid.UUID, req InputRequest) (InputReceipt, error) {
	var out InputReceipt
	seq, err := queries.AnalyticsNextInput(ctx, session.ID)
	if err != nil {
		return out, err
	}
	var qid *uuid.UUID
	var revision *int64
	if req.QuestionID != nil {
		v, _ := uuid.Parse(*req.QuestionID)
		qid = &v
	}
	if req.QuestionRevision != nil {
		v := int64(*req.QuestionRevision)
		revision = &v
	}
	raw, err := json.Marshal(req.Answers)
	if err != nil {
		return out, err
	}
	input, err := queries.AnalyticsInputInsert(ctx, q.AnalyticsInputInsertParams{ID: uuid.New(), SessionID: session.ID, InputSeq: seq, ClientOperationID: key, Kind: req.Kind, Body: req.Body, QuestionID: qid, QuestionRevision: revision, Answers: raw, CreatedBy: actor})
	if err != nil {
		return out, err
	}
	out.Input, err = inputRecord(input)
	if err != nil {
		return out, err
	}
	data, err := json.Marshal(out.Input)
	if err != nil {
		return out, err
	}
	updated, err := queries.AnalyticsNextEntry(ctx, session.ID)
	if err != nil {
		return out, err
	}
	entry, err := queries.AnalyticsEntryInsert(ctx, q.AnalyticsEntryInsertParams{ID: uuid.New(), SessionID: session.ID, EntrySeq: updated.LastEntrySeq, Kind: "input", InputID: &input.ID, Body: req.Body, Data: data})
	if err != nil {
		return out, err
	}
	out.Entry = entryRecord(entry)
	payload := &packetspb.AnalyticsInputCreatedEvent{SessionId: session.ID.String(), TaskId: session.TaskID.String(), AssignedBotId: session.AssignedBotID.String(), InputSeq: seq}
	if err = s.appendEvent(ctx, tx, "analytics_input_created", payload, &packetspb.ServerEvent{EventType: packetspb.EventType_EVENT_TYPE_ANALYTICS_INPUT_CREATED, Payload: &packetspb.ServerEvent_AnalyticsInputCreated{AnalyticsInputCreated: payload}}); err != nil {
		return out, err
	}
	return out, s.invalidate(ctx, tx, updated, false)
}
func (s *Service) appendEvent(ctx context.Context, tx pgx.Tx, kind string, payload proto.Message, event *packetspb.ServerEvent) error {
	raw, err := protojson.Marshal(payload)
	if err != nil {
		return err
	}
	stored, err := s.events.AppendEventTx(ctx, tx, events.AppendParams{EventID: uuid.NewString(), EventType: kind, PayloadJSON: raw, ProtoPayload: event})
	if err != nil {
		return err
	}
	return s.events.NotifyEventTx(ctx, tx, stored.Seq)
}
func (s *Service) invalidate(ctx context.Context, tx pgx.Tx, session q.AnalyticsSession, removed bool) error {
	payload := &packetspb.AnalyticsSessionUpdatedEvent{Removed: removed, SessionId: session.ID.String(), TaskId: session.TaskID.String(), Revision: session.Revision, LastEntrySeq: session.LastEntrySeq}
	return s.appendEvent(ctx, tx, "analytics_session_updated", payload, &packetspb.ServerEvent{EventType: packetspb.EventType_EVENT_TYPE_ANALYTICS_SESSION_UPDATED, Payload: &packetspb.ServerEvent_AnalyticsSessionUpdated{AnalyticsSessionUpdated: payload}})
}
func (s *Service) GetTaskSession(ctx context.Context, taskID, actorID uuid.UUID) (*Session, error) {
	if err := requireUser(ctx, s.q, actorID); err != nil {
		return nil, err
	}
	if _, err := s.q.AnalyticsTask(ctx, taskID); err != nil {
		return nil, mapped(err)
	}
	row, err := s.q.AnalyticsSessionByTask(ctx, taskID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out, err := sessionRecord(row)
	return &out, err
}
func (s *Service) AuthorizeHuman(ctx context.Context, sessionID, actorID uuid.UUID) error {
	if err := requireUser(ctx, s.q, actorID); err != nil {
		return err
	}
	row, err := s.q.AnalyticsSession(ctx, sessionID)
	if err != nil {
		return mapped(err)
	}
	_, err = s.q.AnalyticsTask(ctx, row.TaskID)
	return mapped(err)
}

// The first blocker is permanent for this session. Emergency reset deletes the entry with the session.
func workspaceResetEntry(ctx context.Context, queries *q.Queries, id uuid.UUID) (*Entry, error) {
	row, err := queries.AnalyticsWorkspaceResetEntry(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	entry := entryRecord(row)
	return &entry, nil
}

func (s *Service) GetSession(ctx context.Context, id uuid.UUID) (SessionSnapshot, error) {
	out := SessionSnapshot{Snapshot: Snapshot{PendingQuestions: []Question{}}}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	record, err := queries.AnalyticsSessionSnapshot(ctx, id)
	if err != nil {
		return out, mapped(err)
	}
	row := record.AnalyticsSession
	out.WorkerLeaseRemainingMS = record.WorkerLeaseRemainingMs
	out.Session, err = sessionRecord(row)
	if err != nil {
		return out, err
	}
	blocker, err := workspaceResetEntry(ctx, queries, id)
	if err != nil {
		return out, err
	}
	out.WorkspaceResetRequired = blocker != nil
	out.LastServiceSeq = Sequence(row.LastServiceSeq)
	if len(row.Result) != 0 {
		if err = json.Unmarshal(row.Result, &out.Result); err != nil {
			return out, err
		}
	}
	questions, err := queries.AnalyticsPendingQuestions(ctx, id)
	if err != nil {
		return out, err
	}
	for _, row := range questions {
		v, err := questionRecord(row)
		if err != nil {
			return out, err
		}
		out.PendingQuestions = append(out.PendingQuestions, v)
	}
	return out, tx.Commit(ctx)
}
func (s *Service) ListEntries(ctx context.Context, id uuid.UUID, after int64, limit int) (EntryPage, error) {
	out := EntryPage{Entries: []Entry{}, NextSeq: Sequence(after)}
	if after < 0 || limit < 1 || limit > 200 {
		return out, ErrBadRequest
	}
	if _, err := s.q.AnalyticsSession(ctx, id); err != nil {
		return out, mapped(err)
	}
	rows, err := s.q.AnalyticsEntries(ctx, q.AnalyticsEntriesParams{SessionID: id, EntrySeq: after, Limit: int32(limit + 1)})
	if err != nil {
		return out, err
	}
	out.HasMore = len(rows) > limit
	if out.HasMore {
		rows = rows[:limit]
	}
	for _, row := range rows {
		out.Entries = append(out.Entries, entryRecord(row))
		out.NextSeq = Sequence(row.EntrySeq)
	}
	return out, nil
}
