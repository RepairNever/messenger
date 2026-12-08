package analytics

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"reflect"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	q "msgnr/internal/gen/analyticsqueries"
)

func strictData(raw []byte, out any) error {
	if len(bytes.TrimSpace(raw)) == 0 || bytes.TrimSpace(raw)[0] != '{' {
		return ErrBadRequest
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil {
		return ErrBadRequest
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return ErrBadRequest
	}
	return nil
}
func knownPhase(phase string) bool {
	switch phase {
	case "queued", "preparing", "exploring", "awaiting_input", "proposing", "validating", "publishing", "completed", "cancelled", "failed":
		return true
	}
	return false
}
func validPhase(v Phase) bool {
	if !knownPhase(v.Phase) {
		return false
	}
	if v.Phase == "awaiting_input" {
		return v.ResumePhase != nil && (*v.ResumePhase == "exploring" || *v.ResumePhase == "proposing")
	}
	return v.ResumePhase == nil && (!(v.Phase == "completed" || v.Phase == "cancelled") || !v.Busy)
}
func validItems(items []QuestionItem) bool {
	if len(items) == 0 {
		return false
	}
	for i, item := range items {
		if strings.TrimSpace(item.Question) == "" {
			return false
		}
		if items[i].Options == nil {
			items[i].Options = []Option{}
		}
		seen := map[string]bool{}
		for _, option := range item.Options {
			if strings.TrimSpace(option.Label) == "" || seen[option.Label] {
				return false
			}
			seen[option.Label] = true
		}
	}
	return true
}
func validOutcome(value string) bool {
	return value == "completed" || value == "rejected" || value == "superseded" || value == "cancelled"
}
func (s *Service) AppendUpdate(ctx context.Context, id, bot uuid.UUID, token string, request UpdateRequest) (Entry, error) {
	var out Entry
	key, err := operationID(request.ID)
	if err != nil || request.ServiceSeq < 1 {
		return out, ErrBadRequest
	}
	hash, err := hashJSON(request)
	if err != nil {
		return out, ErrBadRequest
	}
	tx, queries, row, err := s.botTransaction(ctx, id, bot)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if row.ResetRequestedAt != nil {
		return out, ErrResetPending
	}
	op := receiptOperation{"update", id, key, hash}
	previous, err := op.find(ctx, queries)
	if err != nil {
		return out, err
	}
	if previous != nil {
		return receiptEntry(ctx, queries, previous)
	}
	if err = requireLease(ctx, queries, row, token); err != nil {
		return out, err
	}
	if int64(request.ServiceSeq) != row.LastServiceSeq+1 {
		return out, ErrSequenceConflict
	}
	var inputID *uuid.UUID
	var input q.AnalyticsInput
	if request.InputID != nil {
		value, err := operationID(*request.InputID)
		if err != nil {
			return out, err
		}
		inputID = &value
		input, err = queries.AnalyticsInput(ctx, q.AnalyticsInputParams{SessionID: id, ID: value})
		if err != nil {
			return out, mapped(err)
		}
	}
	if (request.Kind == "question" || request.Kind == "result" || request.Kind == "input_resolved") && inputID == nil {
		return out, ErrBadRequest
	}
	projection, existing, err := s.projectUpdate(ctx, queries, row, input, request)
	if err != nil {
		return out, err
	}
	if existing != nil {
		out = *existing
	} else {
		data, err := json.Marshal(projection)
		if err != nil {
			return out, err
		}
		out, err = s.appendEntry(ctx, tx, queries, id, inputID, request.Kind, request.Body, data)
		if err != nil {
			return out, err
		}
		if kind := directMessageKind(projection, input.Kind, row); kind != "" && s.cfg.OpenSpecAnalyticsEnabled {
			if err := queries.AnalyticsEnqueueDM(ctx, q.AnalyticsEnqueueDMParams{SessionID: id, EntryID: uuid.MustParse(out.ID), Kind: kind, InputID: inputID, PromptCompleted: request.Kind == "input_resolved"}); err != nil {
				return out, err
			}
		}
	}
	if err = queries.AnalyticsSetServiceSequence(ctx, q.AnalyticsSetServiceSequenceParams{ID: id, LastServiceSeq: int64(request.ServiceSeq)}); err != nil {
		return out, err
	}
	if err = op.saveEntry(ctx, queries, id, out); err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
func (s *Service) projectUpdate(ctx context.Context, queries *q.Queries, session q.AnalyticsSession, input q.AnalyticsInput, request UpdateRequest) (any, *Entry, error) {
	id := session.ID
	var value any
	switch request.Kind {
	case "assistant", "progress":
		var v struct{}
		if err := strictData(request.Data, &v); err != nil {
			return nil, nil, err
		}
		value = v
	case "phase":
		var v Phase
		if err := strictData(request.Data, &v); err != nil || !validPhase(v) {
			return nil, nil, ErrBadRequest
		}
		if v.Phase == "cancelled" && input.Kind == "cancel" {
			if input.ExecutionOutcome == nil || *input.ExecutionOutcome != "completed" {
				return nil, nil, ErrOutcomeConflict
			}
			if err := queries.AnalyticsAdminStopConfirmed(ctx, q.AnalyticsAdminStopConfirmedParams{AnalysisID: &id, InputID: &input.ID}); err != nil {
				return nil, nil, err
			}
		}
		if err := queries.AnalyticsSetPhase(ctx, q.AnalyticsSetPhaseParams{ID: id, Phase: v.Phase, Busy: v.Busy, ResumePhase: v.ResumePhase}); err != nil {
			return nil, nil, err
		}
		value = v
	case "summary":
		var v Summary
		if err := strictData(request.Data, &v); err != nil {
			return nil, nil, err
		}
		if v.Decisions == nil {
			v.Decisions = []Decision{}
		}
		if v.OpenQuestions == nil {
			v.OpenQuestions = []string{}
		}
		for i := range v.Decisions {
			if v.Decisions[i].SourceEntryIDs == nil {
				v.Decisions[i].SourceEntryIDs = []string{}
			}
			for _, ref := range v.Decisions[i].SourceEntryIDs {
				entryID, err := operationID(ref)
				if err != nil {
					return nil, nil, err
				}
				if _, err = queries.AnalyticsEntry(ctx, q.AnalyticsEntryParams{SessionID: id, ID: entryID}); err != nil {
					return nil, nil, mapped(err)
				}
			}
		}
		if err := queries.AnalyticsSetReadiness(ctx, q.AnalyticsSetReadinessParams{ID: id, Readiness: v.Readiness}); err != nil {
			return nil, nil, err
		}
		value = v
	case "error":
		var v Error
		if err := strictData(request.Data, &v); err != nil || strings.TrimSpace(v.Code) == "" || !validDiagnostic(v.Diagnostic) {
			return nil, nil, ErrBadRequest
		}
		if v.ResumePhase != nil && (!knownPhase(*v.ResumePhase) || *v.ResumePhase == "completed" || *v.ResumePhase == "cancelled" || *v.ResumePhase == "failed") {
			return nil, nil, ErrBadRequest
		}
		if v.Code == WorkspaceResetRequiredCode {
			if v.Retryable || v.ResumePhase != nil {
				return nil, nil, ErrBadRequest
			}
			entry, err := workspaceResetEntry(ctx, queries, id)
			if err != nil || entry != nil {
				return nil, entry, err
			}
		}
		value = v
	case "input_resolved":
		var v Outcome
		if err := strictData(request.Data, &v); err != nil || !validOutcome(v.Outcome) {
			return nil, nil, ErrBadRequest
		}
		if input.ExecutionOutcome != nil {
			if *input.ExecutionOutcome != v.Outcome {
				return nil, nil, ErrOutcomeConflict
			}
			entry, err := queries.AnalyticsControlEntry(ctx, q.AnalyticsControlEntryParams{SessionID: id, InputID: &input.ID, Kind: "input_resolved"})
			if err != nil {
				return nil, nil, err
			}
			out := entryRecord(entry)
			return nil, &out, nil
		}
		if err := queries.AnalyticsSetExecution(ctx, q.AnalyticsSetExecutionParams{SessionID: id, ID: input.ID, ExecutionOutcome: &v.Outcome}); err != nil {
			return nil, nil, err
		}
		value = v
	case "question":
		var v QuestionUpdate
		if err := strictData(request.Data, &v); err != nil {
			return nil, nil, err
		}
		questionID, err := operationID(v.ID)
		if err != nil || v.RuntimeQuestionID == "" || v.RuntimeSessionID == "" || (v.Phase != "exploring" && v.Phase != "proposing") || !validItems(v.Items) {
			return nil, nil, ErrBadRequest
		}
		question, err := queries.AnalyticsQuestion(ctx, q.AnalyticsQuestionParams{SessionID: id, ID: questionID})
		if errors.Is(err, pgx.ErrNoRows) {
			if v.ExpectedRevision != nil {
				return nil, nil, ErrQuestionConflict
			}
			items, _ := json.Marshal(v.Items)
			question, err = queries.AnalyticsQuestionInsert(ctx, q.AnalyticsQuestionInsertParams{ID: questionID, SessionID: id, InputID: input.ID, RuntimeQuestionID: v.RuntimeQuestionID, RuntimeSessionID: v.RuntimeSessionID, Phase: v.Phase, Items: items})
			var conflict *pgconn.PgError
			if errors.As(err, &conflict) && conflict.Code == "23505" {
				return nil, nil, ErrQuestionConflict
			}
		} else if err == nil {
			current, decodeErr := questionRecord(question)
			if decodeErr != nil {
				return nil, nil, decodeErr
			}
			if v.ExpectedRevision == nil || int64(*v.ExpectedRevision) != question.Revision || question.InputID != input.ID || question.Phase != v.Phase || (question.Status != "pending" && question.Status != "submitted") || !reflect.DeepEqual(current.Items, v.Items) {
				return nil, nil, questionConflict(question)
			}
			question, err = queries.AnalyticsQuestionRebind(ctx, q.AnalyticsQuestionRebindParams{SessionID: id, ID: questionID, RuntimeQuestionID: v.RuntimeQuestionID, RuntimeSessionID: v.RuntimeSessionID})
		}
		if err != nil {
			return nil, nil, err
		}
		value, err = questionRecord(question)
		if err != nil {
			return nil, nil, err
		}
	case "question_resolved":
		var v QuestionResolved
		if err := strictData(request.Data, &v); err != nil {
			return nil, nil, err
		}
		questionID, err := operationID(v.QuestionID)
		if err != nil || v.ExpectedRevision < 1 || (v.Status != "answered" && v.Status != "superseded" && v.Status != "cancelled") {
			return nil, nil, ErrBadRequest
		}
		question, err := queries.AnalyticsQuestion(ctx, q.AnalyticsQuestionParams{SessionID: id, ID: questionID})
		if err != nil {
			return nil, nil, mapped(err)
		}
		if int64(v.ExpectedRevision) != question.Revision || (question.Status != "pending" && question.Status != "submitted") {
			return nil, nil, questionConflict(question)
		}
		var answerID *uuid.UUID
		if v.AnswerInputID != nil {
			answer, err := operationID(*v.AnswerInputID)
			if err != nil {
				return nil, nil, err
			}
			answerID = &answer
			if question.AnswerInputID == nil || *question.AnswerInputID != answer {
				return nil, nil, questionConflict(question)
			}
			input, err := queries.AnalyticsInput(ctx, q.AnalyticsInputParams{SessionID: id, ID: answer})
			if err != nil {
				return nil, nil, mapped(err)
			}
			if input.Kind != "answer" || input.QuestionID == nil || *input.QuestionID != questionID {
				return nil, nil, ErrQuestionConflict
			}
		}
		if v.Status == "answered" && (answerID == nil || question.Status != "submitted") {
			return nil, nil, questionConflict(question)
		}
		question, err = queries.AnalyticsQuestionResolve(ctx, q.AnalyticsQuestionResolveParams{SessionID: id, ID: questionID, Status: v.Status, AnswerInputID: answerID})
		if err != nil {
			return nil, nil, err
		}
		value, err = questionRecord(question)
		if err != nil {
			return nil, nil, err
		}
	case "result":
		var v Result
		if err := strictData(request.Data, &v); err != nil {
			return nil, nil, err
		}
		link, err := url.Parse(v.CommitURL)
		if err != nil || link.Host == "" || (link.Scheme != "http" && link.Scheme != "https") || link.User != nil || v.InputID != input.ID.String() || v.ChangeName == "" || len(v.ArtifactPaths) == 0 || v.CommitSHA == "" || v.RemoteBranch == "" || v.PublishedAt.IsZero() {
			return nil, nil, ErrBadRequest
		}
		for _, path := range v.ArtifactPaths {
			if strings.TrimSpace(path) == "" {
				return nil, nil, ErrBadRequest
			}
		}
		v.PublishedAt = v.PublishedAt.UTC()
		raw, _ := json.Marshal(v)
		prior, err := queries.AnalyticsControlEntry(ctx, q.AnalyticsControlEntryParams{SessionID: id, InputID: &input.ID, Kind: "result"})
		if err == nil {
			var old Result
			if err = json.Unmarshal(prior.Data, &old); err != nil {
				return nil, nil, err
			}
			if !reflect.DeepEqual(old, v) {
				return nil, nil, ErrOutcomeConflict
			}
			entry := entryRecord(prior)
			return nil, &entry, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, err
		}
		if err = queries.AnalyticsSetResult(ctx, q.AnalyticsSetResultParams{ID: id, Result: raw}); err != nil {
			return nil, nil, err
		}
		value = v
	default:
		return nil, nil, ErrBadRequest
	}
	return value, nil, nil
}
