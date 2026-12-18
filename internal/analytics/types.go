package analytics

import (
	"encoding/json"
	"fmt"
	"strconv"
	"time"
)

// Sequence is a decimal string on the wire, avoiding JavaScript precision loss.
type Sequence int64

func (s Sequence) MarshalJSON() ([]byte, error) {
	if s < 0 {
		return nil, fmt.Errorf("negative sequence")
	}
	return json.Marshal(strconv.FormatInt(int64(s), 10))
}
func (s *Sequence) UnmarshalJSON(b []byte) error {
	var v string
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 {
		return fmt.Errorf("invalid sequence")
	}
	*s = Sequence(n)
	return nil
}

type TaskImage struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Source struct {
	Images            []TaskImage `json:"images,omitempty"`
	Title             string      `json:"title"`
	Description       *string     `json:"description"`
	DescriptionSHA256 *string     `json:"description_sha256"`
	CapturedAt        time.Time   `json:"captured_at"`
	TaskUpdatedAt     time.Time   `json:"task_updated_at"`
}
type Session struct {
	ResetRequestedAt *time.Time `json:"reset_requested_at,omitempty"`
	ID               string     `json:"id"`
	TaskID           string     `json:"task_id"`
	TaskPublicID     string     `json:"task_public_id"`
	AssignedBotID    string     `json:"assigned_bot_id"`
	CreatedBy        string     `json:"created_by"`
	Source           Source     `json:"source"`
	Phase            string     `json:"phase"`
	ResumePhase      *string    `json:"resume_phase"`
	Busy             bool       `json:"busy"`
	Readiness        *bool      `json:"readiness"`
	Revision         Sequence   `json:"revision"`
	LastInputSeq     Sequence   `json:"last_input_seq"`
	LastEntrySeq     Sequence   `json:"last_entry_seq"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedAt        time.Time  `json:"updated_at"`
}
type Input struct {
	ID                string     `json:"id"`
	SessionID         string     `json:"session_id"`
	InputSeq          Sequence   `json:"input_seq"`
	ClientOperationID string     `json:"client_operation_id"`
	Kind              string     `json:"kind"`
	Body              string     `json:"body"`
	QuestionID        *string    `json:"question_id"`
	QuestionRevision  *Sequence  `json:"question_revision"`
	Answers           [][]string `json:"answers"`
	DeliveryOutcome   *string    `json:"delivery_outcome"`
	ExecutionOutcome  *string    `json:"execution_outcome"`
	CreatedBy         string     `json:"created_by"`
	CreatedAt         time.Time  `json:"created_at"`
}
type Entry struct {
	ID        string          `json:"id"`
	SessionID string          `json:"session_id"`
	EntrySeq  Sequence        `json:"entry_seq"`
	Kind      string          `json:"kind"`
	InputID   *string         `json:"input_id"`
	Body      string          `json:"body"`
	Data      json.RawMessage `json:"data"`
	CreatedAt time.Time       `json:"created_at"`
}
type Option struct {
	Label       string `json:"label"`
	Description string `json:"description"`
}
type QuestionItem struct {
	Question    string   `json:"question"`
	Header      string   `json:"header"`
	Options     []Option `json:"options"`
	Multiple    bool     `json:"multiple"`
	AllowCustom bool     `json:"allow_custom"`
}
type Question struct {
	ID                string         `json:"id"`
	InputID           string         `json:"input_id"`
	RuntimeQuestionID string         `json:"runtime_question_id"`
	RuntimeSessionID  string         `json:"runtime_session_id"`
	Phase             string         `json:"phase"`
	Items             []QuestionItem `json:"items"`
	Status            string         `json:"status"`
	Revision          Sequence       `json:"revision"`
	AnswerInputID     *string        `json:"answer_input_id"`
}
type Result struct {
	InputID       string    `json:"input_id"`
	ChangeName    string    `json:"change_name"`
	ArtifactPaths []string  `json:"artifact_paths"`
	CommitSHA     string    `json:"commit_sha"`
	CommitURL     string    `json:"commit_url"`
	RemoteBranch  string    `json:"remote_branch"`
	PublishedAt   time.Time `json:"published_at"`
}
type Snapshot struct {
	WorkspaceResetRequired bool       `json:"workspace_reset_required,omitempty"`
	Session                Session    `json:"session"`
	PendingQuestions       []Question `json:"pending_questions"`
	Result                 *Result    `json:"result"`
	LastServiceSeq         Sequence   `json:"last_service_seq"`
}
type SessionPage struct {
	Sessions   []Session `json:"sessions"`
	NextCursor *string   `json:"next_cursor"`
}
type InputPage struct {
	Inputs  []Input  `json:"inputs"`
	NextSeq Sequence `json:"next_seq"`
	HasMore bool     `json:"has_more"`
}
type EntryPage struct {
	Entries []Entry  `json:"entries"`
	NextSeq Sequence `json:"next_seq"`
	HasMore bool     `json:"has_more"`
}
type Claim struct {
	ResetRequestedAt *time.Time `json:"reset_requested_at,omitempty"`
	Session          Session    `json:"session"`
	LeaseToken       string     `json:"lease_token"`
	LeaseEpoch       Sequence   `json:"lease_epoch"`
	LeaseExpiresAt   time.Time  `json:"lease_expires_at"`
	CanExecute       bool       `json:"can_execute"`
}
type Lease struct {
	ResetRequestedAt *time.Time `json:"reset_requested_at,omitempty"`
	LeaseExpiresAt   time.Time  `json:"lease_expires_at"`
	CanExecute       bool       `json:"can_execute"`
}
type Update struct {
	ID         string          `json:"update_id"`
	ServiceSeq Sequence        `json:"service_seq"`
	InputID    *string         `json:"input_id,omitempty"`
	Kind       string          `json:"kind"`
	Body       string          `json:"body"`
	Data       json.RawMessage `json:"data"`
}
type Outcome struct {
	Outcome string `json:"outcome"`
}
type QuestionUpdate struct {
	ID                string         `json:"id"`
	RuntimeQuestionID string         `json:"runtime_question_id"`
	RuntimeSessionID  string         `json:"runtime_session_id"`
	Phase             string         `json:"phase"`
	Items             []QuestionItem `json:"items"`
	ExpectedRevision  *Sequence      `json:"expected_revision"`
}
type QuestionResolved struct {
	QuestionID       string   `json:"question_id"`
	ExpectedRevision Sequence `json:"expected_revision"`
	Status           string   `json:"status"`
	AnswerInputID    *string  `json:"answer_input_id"`
}
type Phase struct {
	Phase       string  `json:"phase"`
	Busy        bool    `json:"busy"`
	ResumePhase *string `json:"resume_phase"`
}
type Diagnostic struct {
	Preview string `json:"preview"`
	SHA256  string `json:"sha256,omitempty"`
	Size    int64  `json:"size,omitempty"`
}
type Error struct {
	Diagnostic  *Diagnostic `json:"diagnostic,omitempty"`
	Code        string      `json:"code"`
	Retryable   bool        `json:"retryable"`
	ResumePhase *string     `json:"resume_phase"`
}
type Decision struct {
	Text           string   `json:"text"`
	SourceEntryIDs []string `json:"source_entry_ids"`
}
type Summary struct {
	Summary       string     `json:"summary"`
	Decisions     []Decision `json:"decisions"`
	OpenQuestions []string   `json:"open_questions"`
	Readiness     *bool      `json:"readiness"`
}

// InputRequest represents exact human intent; only Start can create start inputs.
type InputRequest struct {
	ClientOperationID string     `json:"client_operation_id"`
	Kind              string     `json:"kind"`
	Body              string     `json:"body"`
	QuestionID        *string    `json:"question_id,omitempty"`
	QuestionRevision  *Sequence  `json:"question_revision,omitempty"`
	Answers           [][]string `json:"answers,omitempty"`
}
type InputReceipt struct {
	Input Input `json:"input"`
	Entry Entry `json:"entry"`
}
type SessionSnapshot struct {
	Snapshot
	WorkerLeaseRemainingMS int64 `json:"worker_lease_remaining_ms"`
}

type ClaimRequest struct {
	WorkerID string `json:"worker_id"`
	ClaimID  string `json:"claim_id"`
}
type AckRequest struct {
	AckID   string `json:"ack_id"`
	InputID string `json:"input_id"`
	Outcome string `json:"outcome"`
}
type LeaseResponse = Claim
type UpdateRequest = Update
