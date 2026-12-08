package analytics

import (
	"errors"
	"github.com/google/uuid"
	"math"
	"regexp"
	"slices"
	"time"
)

var ErrStaleTarget = errors.New("analytics target or worker incarnation has changed")
var poolSlotID = regexp.MustCompile("^[A-Z]{1,4}$")

type PoolSnapshot struct {
	Capacity  int              `json:"capacity"`
	Available int              `json:"available"`
	Slots     []PoolSlot       `json:"slots"`
	Queue     []PoolQueueEntry `json:"queue"`
	Resets    []PoolReset      `json:"resets"`
}
type PoolSlot struct {
	Stage           string     `json:"stage,omitempty"`
	TaskPublicID    string     `json:"task_public_id,omitempty"`
	Slot            string     `json:"slot"`
	Generation      *Sequence  `json:"generation"`
	ControlRevision *Sequence  `json:"control_revision"`
	Draining        bool       `json:"draining"`
	InCapacity      bool       `json:"in_capacity"`
	State           string     `json:"state"`
	AnalysisID      string     `json:"analysis_id,omitempty"`
	StateSince      *time.Time `json:"state_since"`
	Phase           string     `json:"phase,omitempty"`
	Action          string     `json:"action,omitempty"`
	ErrorCode       string     `json:"error_code,omitempty"`
	Sync            *PoolSync  `json:"sync,omitempty"`
}
type PoolSync struct {
	Stage     string `json:"stage"`
	Completed int    `json:"completed"`
	Total     int    `json:"total"`
}
type PoolQueueEntry struct {
	Stage        string     `json:"stage,omitempty"`
	TaskPublicID string     `json:"task_public_id,omitempty"`
	AnalysisID   string     `json:"analysis_id"`
	AffinitySlot string     `json:"affinity_slot,omitempty"`
	EnqueuedAt   *time.Time `json:"enqueued_at"`
	Reason       string     `json:"reason"`
}
type PoolReset struct {
	AnalysisID  string   `json:"analysis_id"`
	Slot        string   `json:"slot,omitempty"`
	Generation  Sequence `json:"generation,omitempty"`
	Step        string   `json:"step"`
	BlockerCode string   `json:"blocker_code,omitempty"`
}
type SlotCommand struct {
	OperationID     uuid.UUID `json:"operation_id"`
	Kind            string    `json:"kind"`
	Slot            string    `json:"slot"`
	Generation      *Sequence `json:"generation"`
	ControlRevision *Sequence `json:"control_revision"`
}
type SlotReceipt struct {
	SlotCommand
	Outcome         string    `json:"outcome"`
	AppliedRevision *Sequence `json:"applied_revision"`
}
type PoolRegistration struct {
	PoolID      uuid.UUID `json:"pool_id"`
	Incarnation Sequence  `json:"incarnation"`
}
type PoolEpoch struct {
	Epoch Sequence `json:"epoch"`
}
type PoolTarget struct {
	PoolID uuid.UUID `json:"pool_id"`
	Epoch  Sequence  `json:"epoch"`
}
type PoolReport struct {
	PoolTarget
	Sequence Sequence      `json:"sequence"`
	Snapshot *PoolSnapshot `json:"snapshot"`
}
type PoolExchange struct {
	Commands []SlotCommand `json:"commands"`
}
type PoolAck struct {
	PoolTarget
	Receipt SlotReceipt `json:"receipt"`
}

func oneOf(v string, allowed ...string) bool { return slices.Contains(allowed, v) }
func validPoolID(v string) bool {
	id, err := uuid.Parse(v)
	return err == nil && id != uuid.Nil && id.String() == v
}
func resetStep(step string) bool {
	return oneOf(step, "cleanup", "purge", "acknowledge", "journal_prepare", "stop_worker", "lease", "settle_publication", "clean_workspace", "purge_runtime", "purge_journal")
}
func resetBlocker(code string) bool {
	return oneOf(code, "", "waiting_for_lease", "stop_failed", "workspace_cleanup_failed", "runtime_purge_failed", "journal_purge_failed", "publication_settlement_failed", "acknowledgement_failed", "worker_unavailable")
}
func (s PoolSlot) valid() bool {
	if !poolSlotID.MatchString(s.Slot) || s.Generation == nil || s.ControlRevision == nil ||
		!oneOf(s.State, "free", "preparing", "busy", "waiting_user", "releasing", "recovering", "quarantined", "resetting") ||
		(s.AnalysisID != "" && !validPoolID(s.AnalysisID)) || !oneOf(s.Stage, "", "analytics", "coder") || (s.Phase != "" && !(s.Stage == "coder" && coderPhase(s.Phase)) && !knownPhase(s.Phase)) {
		return false
	}
	if !(s.State == "resetting" && resetStep(s.Action)) && !oneOf(s.Action, "", "prepare", "turn", "validate", "publish", "release", "cleanup", "model_retry", "read_file", "edit_file", "write_file", "search_workspace", "shell_command", "apply_edits", "run_tool", "purge", "acknowledge") ||
		!oneOf(s.ErrorCode, "", "workspace_error", WorkspaceResetRequiredCode, "workspace_quarantined", "update_unavailable", "unsupported_command", "update_target_unavailable", "publication_recovery", "prepare_failed", "validate_failed", "cleanup_failed", "release_failed", "native_turn_failed", "model_connection_failed", "runtime_permission_wait") {
		return false
	}
	return s.Sync == nil || (s.State == "preparing" && oneOf(s.Sync.Stage, "fetch", "checkout") && s.Sync.Completed >= 0 && s.Sync.Total >= s.Sync.Completed && s.Sync.Total <= math.MaxInt32)
}
func (s *PoolSnapshot) valid() bool {
	if s == nil || s.Slots == nil || s.Queue == nil || s.Resets == nil || s.Capacity < 0 || s.Capacity > 65535 || s.Available < 0 || s.Available > s.Capacity || len(s.Slots) > 65535 || len(s.Queue) > 65535 || len(s.Resets) > 65535 {
		return false
	}
	slots := map[string]bool{}
	inCapacity := 0
	for _, slot := range s.Slots {
		if !slot.valid() || slots[slot.Slot] {
			return false
		}
		slots[slot.Slot] = true
		if slot.InCapacity {
			inCapacity++
		}
	}
	if inCapacity != s.Capacity {
		return false
	}
	for _, entry := range s.Queue {
		if !oneOf(entry.Stage, "", "analytics", "coder") || !validPoolID(entry.AnalysisID) || (entry.AffinitySlot != "" && !poolSlotID.MatchString(entry.AffinitySlot)) ||
			!oneOf(entry.Reason, "ready", "earlier_eligible", "no_capacity", "all_drained", "quarantined", "affinity_out_of_capacity", "affinity_drained", "affinity_quarantined", "affinity_busy") {
			return false
		}
	}
	for _, reset := range s.Resets {
		if !validPoolID(reset.AnalysisID) || (reset.Slot != "" && !poolSlotID.MatchString(reset.Slot)) || (!resetStep(reset.Step) || !resetBlocker(reset.BlockerCode)) {
			return false
		}
	}
	return true
}
func (r SlotReceipt) valid() bool {
	if r.OperationID == uuid.Nil || !oneOf(r.Kind, "enable", "drain") || !poolSlotID.MatchString(r.Slot) || r.Generation == nil || r.ControlRevision == nil || r.AppliedRevision == nil {
		return false
	}
	switch r.Outcome {
	case "applied":
		return *r.ControlRevision < math.MaxInt64 && *r.AppliedRevision == *r.ControlRevision+1
	case "unknown_slot":
		return *r.AppliedRevision == 0
	case "stale_revision":
		return *r.AppliedRevision != *r.ControlRevision
	case "stale_generation":
		return true
	}
	return false
}
