package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"path"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	q "msgnr/internal/gen/analyticsqueries"
)

const coderPostgresKey = "runtime/postgres"

func (d CoderShellDatabase) valid() bool {
	if !path.IsAbs(d.Workdir) || len(d.Workdir) > 4096 || strings.ContainsRune(d.Workdir, 0) {
		return false
	}
	switch d.State {
	case "selected":
		return d.Repository != "" && d.Database != "" && len(d.Database) <= 63
	case "slot_root", "unconfigured", "outside":
		return d.Repository == "" && d.Database == ""
	}
	return false
}

func coderPostgresForRun(ctx context.Context, queries *q.Queries, run uuid.UUID) (*CoderPostgresStatus, error) {
	entry, err := queries.CoderGetEntry(ctx, q.CoderGetEntryParams{RunID: run, Key: coderPostgresKey})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var row CoderEntry
	err = json.Unmarshal(entry.Content, &row)
	return row.Postgres, err
}

func saveCoderPostgres(ctx context.Context, queries *q.Queries, run *q.CoderRun, previousSlot string, u CoderUpdate) error {
	p := u.Postgres
	if !poolSlotID.MatchString(p.Slot) || p.Generation < 1 || p.ObservedAt.IsZero() ||
		!oneOf(p.State, "starting", "provisioning", "ready", "failed", "released") {
		return ErrBadRequest
	}
	if p.State == "released" && u.Phase != "completed" || p.State != "released" && run.Phase == "completed" {
		return ErrCoderState
	}
	if previousSlot != "" && previousSlot != p.Slot || u.Slot != "" && u.Slot != p.Slot {
		return ErrStaleTarget
	}
	if run.Phase != "completed" && (run.Slot == "" || run.Slot != p.Slot) {
		return ErrStaleTarget
	}
	prior, err := coderPostgresForRun(ctx, queries, run.ID)
	if err != nil {
		return err
	}
	if prior != nil {
		// A Coder run holds a single generation of one slot until cleanup.
		if p.Generation != prior.Generation || p.Slot != prior.Slot {
			return ErrStaleTarget
		}
		if prior.State == "released" || (p.State != "released" && !p.ObservedAt.After(prior.ObservedAt)) {
			return nil
		}
	}
	return writeCoderEntry(ctx, queries, run, CoderEntry{Key: coderPostgresKey, Kind: "postgres", Postgres: p})
}
