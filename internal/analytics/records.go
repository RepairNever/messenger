package analytics

import (
	"encoding/json"
	"github.com/google/uuid"
	q "msgnr/internal/gen/analyticsqueries"
)

func idPointer(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}
func sessionRecord(r q.AnalyticsSession) (Session, error) {
	out := Session{ResetRequestedAt: r.ResetRequestedAt, ID: r.ID.String(), TaskID: r.TaskID.String(), TaskPublicID: r.TaskPublicID, AssignedBotID: r.AssignedBotID.String(), CreatedBy: r.CreatedBy.String(), Phase: r.Phase, ResumePhase: r.ResumePhase, Busy: r.Busy, Readiness: r.Readiness, Revision: Sequence(r.Revision), LastInputSeq: Sequence(r.LastInputSeq), LastEntrySeq: Sequence(r.LastEntrySeq), CreatedAt: r.CreatedAt.UTC(), UpdatedAt: r.UpdatedAt.UTC()}
	err := json.Unmarshal(r.Source, &out.Source)
	return out, err
}
func inputRecord(r q.AnalyticsInput) (Input, error) {
	out := Input{ID: r.ID.String(), SessionID: r.SessionID.String(), InputSeq: Sequence(r.InputSeq), ClientOperationID: r.ClientOperationID.String(), Kind: r.Kind, Body: r.Body, QuestionID: idPointer(r.QuestionID), Answers: [][]string{}, DeliveryOutcome: r.DeliveryOutcome, ExecutionOutcome: r.ExecutionOutcome, CreatedBy: r.CreatedBy.String(), CreatedAt: r.CreatedAt.UTC()}
	if r.QuestionRevision != nil {
		v := Sequence(*r.QuestionRevision)
		out.QuestionRevision = &v
	}
	err := json.Unmarshal(r.Answers, &out.Answers)
	return out, err
}
func entryRecord(r q.AnalyticsEntry) Entry {
	return Entry{ID: r.ID.String(), SessionID: r.SessionID.String(), EntrySeq: Sequence(r.EntrySeq), Kind: r.Kind, InputID: idPointer(r.InputID), Body: r.Body, Data: r.Data, CreatedAt: r.CreatedAt.UTC()}
}
func questionRecord(r q.AnalyticsQuestion) (Question, error) {
	out := Question{ID: r.ID.String(), InputID: r.InputID.String(), RuntimeQuestionID: r.RuntimeQuestionID, RuntimeSessionID: r.RuntimeSessionID, Phase: r.Phase, Items: []QuestionItem{}, Status: r.Status, Revision: Sequence(r.Revision), AnswerInputID: idPointer(r.AnswerInputID)}
	err := json.Unmarshal(r.Items, &out.Items)
	return out, err
}
