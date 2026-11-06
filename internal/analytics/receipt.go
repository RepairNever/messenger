package analytics

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	q "msgnr/internal/gen/analyticsqueries"
)

type receiptOperation struct {
	kind        string
	scope, id   uuid.UUID
	fingerprint string
}

func lookupReceipt(ctx context.Context, queries *q.Queries, kind string, scope, id uuid.UUID) (*q.AnalyticsReceipt, error) {
	row, err := queries.AnalyticsGetReceipt(ctx, q.AnalyticsGetReceiptParams{Kind: kind, ScopeID: scope, OperationID: id})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.PayloadHash == nil {
		return nil, ErrOperationRetired
	}
	return &row, nil
}

func (op receiptOperation) find(ctx context.Context, queries *q.Queries) (*q.AnalyticsReceipt, error) {
	row, err := lookupReceipt(ctx, queries, op.kind, op.scope, op.id)
	if err != nil || row == nil {
		return nil, err
	}
	if *row.PayloadHash != op.fingerprint {
		return nil, ErrIdempotencyConflict
	}
	return row, nil
}

func (op receiptOperation) save(ctx context.Context, queries *q.Queries, sessionID uuid.UUID, entrySeq *int64, snapshot []byte) error {
	return queries.AnalyticsInsertReceipt(ctx, q.AnalyticsInsertReceiptParams{
		Kind: op.kind, ScopeID: op.scope, OperationID: op.id, PayloadHash: op.fingerprint,
		SessionID: sessionID, EntrySeq: entrySeq, Snapshot: snapshot,
	})
}

func (op receiptOperation) saveSnapshot(ctx context.Context, queries *q.Queries, sessionID uuid.UUID, response any) error {
	snapshot, err := json.Marshal(response)
	if err != nil {
		return err
	}
	return op.save(ctx, queries, sessionID, nil, snapshot)
}

func (op receiptOperation) saveEntry(ctx context.Context, queries *q.Queries, sessionID uuid.UUID, entry Entry) error {
	seq := int64(entry.EntrySeq)
	return op.save(ctx, queries, sessionID, &seq, nil)
}

func receiptEntry(ctx context.Context, queries *q.Queries, receipt *q.AnalyticsReceipt) (Entry, error) {
	row, err := queries.AnalyticsReceiptEntry(ctx, q.AnalyticsReceiptEntryParams{SessionID: *receipt.SessionID, EntrySeq: *receipt.EntrySeq})
	if err != nil {
		return Entry{}, err
	}
	return entryRecord(row), nil
}

func originalInputReceipt(entry Entry) (InputReceipt, error) {
	out := InputReceipt{Entry: entry}
	err := json.Unmarshal(entry.Data, &out.Input)
	return out, err
}
