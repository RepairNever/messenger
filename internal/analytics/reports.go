package analytics

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	q "msgnr/internal/gen/analyticsqueries"
	"msgnr/internal/storage"
)

var ErrReportUnavailable = errors.New("the full report is unavailable; retry the download")

func (s *Service) SetReportStorage(store storage.Storage) { s.reportStore = store }
func validDiagnostic(d *Diagnostic) bool {
	if d == nil {
		return true
	}
	if len(d.Preview) > 8192 {
		return false
	}
	if d.SHA256 == "" {
		return d.Size == 0
	}
	sum, err := hex.DecodeString(d.SHA256)
	return err == nil && len(sum) == sha256.Size && d.Size > 0 && hex.EncodeToString(sum) == d.SHA256
}
func reportKey(session, entry uuid.UUID) string {
	return "analytics/reports/" + session.String() + "/" + entry.String() + ".txt"
}
func reportReference(ctx context.Context, queries *q.Queries, session, entry uuid.UUID) (*Diagnostic, error) {
	row, err := queries.AnalyticsEntry(ctx, q.AnalyticsEntryParams{SessionID: session, ID: entry})
	if err != nil {
		return nil, mapped(err)
	}
	var data Error
	if row.Kind != "error" || json.Unmarshal(row.Data, &data) != nil || data.Diagnostic == nil || data.Diagnostic.SHA256 == "" {
		return nil, ErrNotFound
	}
	return data.Diagnostic, nil
}

// The report lock only coordinates object I/O with Reset. Chat events, lease
// renewal and the request to stop this task can proceed while a transfer runs.
func (s *Service) reportLock(ctx context.Context, id uuid.UUID, purge bool) (pgx.Tx, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	statement := "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))"
	if purge {
		statement = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))"
	}
	if _, err = tx.Exec(ctx, statement, "analytics/report/"+id.String()); err != nil {
		tx.Rollback(context.WithoutCancel(ctx))
		return nil, err
	}
	return tx, nil
}
func (s *Service) reportAccess(ctx context.Context, queries *q.Queries, session, bot uuid.UUID, lease string, reset bool) error {
	if err := s.requireBot(ctx, queries, bot); err != nil {
		return err
	}
	row, err := queries.AnalyticsSession(ctx, session)
	if err != nil {
		return mapped(err)
	}
	if row.AssignedBotID != bot {
		return ErrForbidden
	}
	if row.ResetRequestedAt != nil && !reset {
		return ErrResetPending
	}
	if row.ResetRequestedAt == nil && reset {
		return ErrResetNotRequested
	}
	return requireLease(ctx, queries, row, lease)
}
func (s *Service) UploadReport(ctx context.Context, session, bot uuid.UUID, lease string, entry uuid.UUID, body io.Reader, size int64) error {
	if err := s.reportAccess(ctx, s.q, session, bot, lease, false); err != nil {
		return err
	}
	ref, err := reportReference(ctx, s.q, session, entry)
	if err != nil {
		return err
	}
	if size != ref.Size {
		return ErrBadRequest
	}
	if s.reportStore == nil {
		return ErrReportUnavailable
	}
	f, err := os.CreateTemp("", "msgnr-analytic-report-*")
	if err != nil {
		return err
	}
	defer func() { _ = f.Close(); _ = os.Remove(f.Name()) }()
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, hash), io.LimitReader(body, size))
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(hash.Sum(nil)) != ref.SHA256 {
		return ErrBadRequest
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	tx, err := s.reportLock(ctx, session, false)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if err = s.reportAccess(ctx, s.q.WithTx(tx), session, bot, lease, false); err != nil {
		return err
	}
	if err = s.reportStore.PutObject(ctx, reportKey(session, entry), f, size, "text/plain"); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// The human route authorizes access to the session before requesting its entry.
func (s *Service) OpenReport(ctx context.Context, session, entry uuid.UUID) (io.ReadCloser, int64, error) {
	ref, err := reportReference(ctx, s.q, session, entry)
	if err != nil {
		return nil, 0, err
	}
	if s.reportStore == nil {
		return nil, 0, ErrReportUnavailable
	}
	body, size, _, err := s.reportStore.GetObject(ctx, reportKey(session, entry))
	if err != nil {
		return nil, 0, errors.Join(ErrReportUnavailable, err)
	}
	if size != ref.Size {
		_ = body.Close()
		return nil, 0, ErrReportUnavailable
	}
	return body, size, nil
}

func (s *Service) deleteReports(ctx context.Context, id, bot uuid.UUID, lease string) error {
	tx, err := s.reportLock(ctx, id, true)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	queries := s.q.WithTx(tx)
	if err = s.reportAccess(ctx, queries, id, bot, lease, true); err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil
		} // CompleteReset checks the retired receipt.
		return err
	}
	entries, err := queries.AnalyticsReportEntries(ctx, id)
	if err != nil {
		return err
	}
	// All uploads which passed the lease check have now finished. Reset is
	// irreversible, so subsequent uploads will fail their second access check.
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	for _, entry := range entries {
		if s.reportStore == nil {
			return ErrReportUnavailable
		}
		if err = s.reportStore.DeleteObject(ctx, reportKey(id, entry)); err != nil {
			return fmt.Errorf("delete Analytic report %s: %w", entry, err)
		}
		// Remove only the transfer reference after successful deletion. A retry
		// after cancellation or storage failure resumes with the remaining keys.
		if err = s.q.AnalyticsForgetPurgedReport(ctx, q.AnalyticsForgetPurgedReportParams{SessionID: id, ID: entry}); err != nil {
			return err
		}
	}
	return nil
}
