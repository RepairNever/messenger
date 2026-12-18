package analytics

import (
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	q "msgnr/internal/gen/analyticsqueries"
)

var (
	ErrCoderState       = errors.New("Coder has moved on; refresh the task")
	ErrCoderPoolRetired = errors.New("The worker pool for this Coder run has retired. Reset Coder to start again.")
	ErrCoderCatalog     = errors.New("OpenSpec change catalog is unavailable or the change is no longer active")
	ErrCoderCleanup     = errors.New("Cleanup can be confirmed only for a resetting run on its retired worker pool")
	coderObjectID       = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)
)

// The run carries task identity, never the task's caption or description.
type CoderRun struct {
	ID           uuid.UUID `json:"id"`
	TaskID       uuid.UUID `json:"task_id"`
	TaskPublicID string    `json:"task_public_id"`
	CreatedBy    uuid.UUID `json:"created_by"`
	InputSeq     int64     `json:"input_seq"`
	ChangeName   string    `json:"change_name"`
	Branch       string    `json:"branch"`
	Phase        string    `json:"phase"`
	TurnID       string    `json:"turn_id"`
	Slot         string    `json:"slot"`
}

func coderRun(r q.CoderRun) CoderRun {
	return CoderRun{ID: r.ID, TaskID: r.TaskID, TaskPublicID: r.TaskPublicID, CreatedBy: r.CreatedBy, InputSeq: r.InputSeq, ChangeName: r.ChangeName, Branch: r.Branch, Phase: r.Phase, TurnID: r.TurnID, Slot: r.Slot}
}

type CoderCatalog struct {
	Available bool     `json:"available"`
	Changes   []string `json:"changes"`
	Error     string   `json:"error,omitempty"`
}
type CoderQuestionItem struct {
	Header      string   `json:"header"`
	Question    string   `json:"question"`
	Options     []Option `json:"options"`
	Multiple    bool     `json:"multiple"`
	Custom      *bool    `json:"custom,omitempty"`
	AllowCustom *bool    `json:"allow_custom,omitempty"`
}

func (q CoderQuestionItem) allowsCustom() bool {
	if q.Custom != nil {
		return *q.Custom
	}
	return q.AllowCustom == nil || *q.AllowCustom
}

type CoderEntry struct {
	Postgres        *CoderPostgresStatus `json:"postgres,omitempty"`
	ShellDatabase   *CoderShellDatabase  `json:"shell_database,omitempty"`
	Key             string               `json:"key"`
	Seq             int64                `json:"seq,omitempty"`
	FirstSeq        int64                `json:"first_seq,omitempty"`
	TurnID          string               `json:"turn_id"`
	Kind            string               `json:"kind"`
	Status          string               `json:"status,omitempty"`
	Title           string               `json:"title,omitempty"`
	Body            string               `json:"body,omitempty"`
	Tool            string               `json:"tool,omitempty"`
	Input           json.RawMessage      `json:"input,omitempty"`
	Output          string               `json:"output,omitempty"`
	Error           string               `json:"error,omitempty"`
	Truncated       bool                 `json:"truncated,omitempty"`
	DetailsDeferred bool                 `json:"details_deferred,omitempty"`
	QuestionID      string               `json:"question_id,omitempty"`
	Questions       []CoderQuestionItem  `json:"questions,omitempty"`
	Answers         [][]string           `json:"answers,omitempty"`
	ParentID        string               `json:"parent_id,omitempty"`
	StartedAt       *time.Time           `json:"started_at,omitempty"`
	FinishedAt      *time.Time           `json:"finished_at,omitempty"`
}
type CoderRepository struct {
	Name       string `json:"name"`
	Role       string `json:"role"`
	ProjectURL string `json:"project_url"`
	Branch     string `json:"branch"`
	BaseSHA    string `json:"base_sha"`
	CommitSHA  string `json:"commit_sha"`
}
type CoderPublication struct {
	ID           uuid.UUID         `json:"id"`
	TaskID       uuid.UUID         `json:"task_id"`
	RunID        uuid.UUID         `json:"run_id"`
	ChangeName   string            `json:"change_name"`
	VerifiedAt   time.Time         `json:"verified_at"`
	Repositories []CoderRepository `json:"repositories"`
}
type CoderInput struct {
	ID         uuid.UUID  `json:"id"`
	Seq        int64      `json:"seq"`
	Kind       string     `json:"kind"`
	Body       string     `json:"body,omitempty"`
	TurnID     string     `json:"turn_id,omitempty"`
	QuestionID string     `json:"question_id,omitempty"`
	Answers    [][]string `json:"answers,omitempty"`
}
type CoderSnapshot struct {
	Postgres        *CoderPostgresStatus `json:"postgres,omitempty"`
	Run             *CoderRun            `json:"run"`
	Worker          *CoderWorkerStatus   `json:"worker,omitempty"`
	Entries         []CoderEntry         `json:"entries"`
	Publications    []CoderPublication   `json:"publications"`
	Catalog         CoderCatalog         `json:"catalog"`
	SuggestedChange string               `json:"suggested_change"`
	Cursor          string               `json:"cursor"`
	More            bool                 `json:"more"`
}
type CoderWorkerStatus struct {
	State             string     `json:"state"`
	PoolID            *uuid.UUID `json:"pool_id,omitempty"`
	FreshForMS        int64      `json:"fresh_for_ms"`
	CanConfirmCleanup bool       `json:"can_confirm_cleanup,omitempty"`
}
type CoderCleanupConfirmation struct {
	RunID            uuid.UUID `json:"run_id"`
	PoolID           uuid.UUID `json:"pool_id"`
	CleanupConfirmed bool      `json:"cleanup_confirmed"`
}
type CoderStart struct {
	OperationID uuid.UUID `json:"operation_id"`
	ChangeName  string    `json:"change_name"`
	Branch      string    `json:"branch"`
}
type CoderSubmit struct {
	OperationID uuid.UUID  `json:"operation_id"`
	RunID       uuid.UUID  `json:"run_id"`
	Kind        string     `json:"kind"`
	Body        string     `json:"body,omitempty"`
	TurnID      string     `json:"turn_id,omitempty"`
	QuestionID  string     `json:"question_id,omitempty"`
	Answers     [][]string `json:"answers,omitempty"`
}
type CoderUpdate struct {
	Postgres          *CoderPostgresStatus `json:"postgres,omitempty"`
	OperationID       uuid.UUID            `json:"operation_id"`
	ConflictStoppedAt *time.Time           `json:"conflict_stopped_at,omitempty"`
	Phase             string               `json:"phase,omitempty"`
	TurnID            string               `json:"turn_id,omitempty"`
	Slot              string               `json:"slot,omitempty"`
	Entries           []CoderEntry         `json:"entries,omitempty"`
	Publication       *CoderPublication    `json:"publication,omitempty"`
}

func coderPhase(p string) bool {
	return oneOf(p, "queued", "preparing", "working", "waiting", "pausing", "paused", "publishing", "ready_for_review", "finalizing", "completed", "failed", "blocked", "resetting")
}
func coderBranch(branch string) bool {
	if len(branch) == 0 || len(branch) > 255 || !utf8.ValidString(branch) || oneOf(branch, "master", "HEAD", "@") || strings.HasPrefix(branch, "-") || strings.HasSuffix(branch, ".") || strings.Contains(branch, "..") || strings.Contains(branch, "@{") || strings.ContainsAny(branch, " ~^:?*[\\") {
		return false
	}
	for _, r := range branch {
		if r < 32 || r == 127 {
			return false
		}
	}
	for _, component := range strings.Split(branch, "/") {
		if component == "" || strings.HasPrefix(component, ".") || strings.HasSuffix(component, ".lock") {
			return false
		}
	}
	return true
}
func coderChange(name string) bool {
	// Keep this in sync with OpenSpec's existing-change lookup in the worker.
	return name != "" && name != "archive" && !strings.HasPrefix(name, ".") &&
		utf8.ValidString(name) && !strings.ContainsAny(name, "/\\\x00")
}
func validCoderPublication(p *CoderPublication, runID, taskID uuid.UUID) bool {
	if p == nil || p.ID == uuid.Nil || p.RunID != runID || p.TaskID != taskID || !coderChange(p.ChangeName) || p.VerifiedAt.IsZero() || len(p.Repositories) == 0 {
		return false
	}
	seen := map[string]bool{}
	specs := 0
	branch := p.Repositories[0].Branch
	if !coderBranch(branch) {
		return false
	}
	for _, repo := range p.Repositories {
		u, err := url.Parse(repo.ProjectURL)
		if err != nil || u.Host == "" || !oneOf(u.Scheme, "https", "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || repo.Name == "" || seen[repo.Name] || repo.Branch != branch || !coderObjectID.MatchString(repo.BaseSHA) || !coderObjectID.MatchString(repo.CommitSHA) || len(repo.BaseSHA) != len(repo.CommitSHA) {
			return false
		}
		seen[repo.Name] = true
		if repo.Role == "openspec" {
			specs++
		} else if repo.Role != "code" {
			return false
		}
	}
	return specs == 1
}
func coderPublication(r q.CoderPublication) (CoderPublication, error) {
	p := CoderPublication{ID: r.ID, TaskID: r.TaskID, RunID: r.RunID, ChangeName: r.ChangeName, VerifiedAt: r.VerifiedAt}
	err := json.Unmarshal(r.Repositories, &p.Repositories)
	return p, err
}
func matchesQuestion(q []CoderQuestionItem, answers [][]string) bool {
	if len(q) == 0 || len(q) != len(answers) {
		return false
	}
	for i, item := range q {
		if len(answers[i]) == 0 || (!item.Multiple && len(answers[i]) != 1) {
			return false
		}
		seen := map[string]bool{}
		for _, a := range answers[i] {
			if strings.TrimSpace(a) == "" || seen[a] || (!item.allowsCustom() && !slices.ContainsFunc(item.Options, func(o Option) bool { return o.Label == a })) {
				return false
			}
			seen[a] = true
		}
	}
	return true
}
