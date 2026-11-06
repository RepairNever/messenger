//go:build integration

package analytics_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"msgnr/internal/analytics"
	"msgnr/internal/auth"
	"testing"
)

const adminPool = "/api/admin/openspec-analytics"
const botPool = "/api/bot/v1/analytics/pool"

func TestIntegration_AnalyticsAdminMemberDenied(t *testing.T) {
	e := newFlow(t)
	e.call("GET", adminPool, e.humanToken, "", nil, 403, nil)
	e.call("POST", botPool+"/register", e.botToken, "", map[string]string{"pool_id": uuid.NewString(), "incarnation": "1"}, 200, nil)
}

func (e *flowEnv) adminToken(role string) string {
	e.t.Helper()
	ctx := context.Background()
	email := role + "@flow.invalid"
	password, err := auth.HashPassword("fixture-password")
	require.NoError(e.t, err)
	_, err = e.pool.Exec(ctx, "INSERT INTO users(email,password_hash,display_name,role) VALUES($1,$2,'Operator',$3)", email, password, role)
	require.NoError(e.t, err)
	pair, _, err := e.authSvc.Login(ctx, email, "fixture-password", "test", "127.0.0.1")
	require.NoError(e.t, err)
	return pair.AccessToken
}
func (e *flowEnv) dashboard(token string) analytics.AdminSnapshot {
	e.t.Helper()
	var d analytics.AdminSnapshot
	e.call("GET", adminPool, token, "", nil, 200, &d)
	return d
}
func (e *flowEnv) operate(token string, req any, status int) analytics.AdminAction {
	e.t.Helper()
	var a analytics.AdminAction
	e.call("POST", adminPool+"/actions", token, "", req, status, &a)
	return a
}
func (e *flowEnv) register(pool, incarnation string, status int) string {
	e.t.Helper()
	var response struct{ Epoch string }
	e.call("POST", botPool+"/register", e.botToken, "", map[string]string{"pool_id": pool, "incarnation": incarnation}, status, &response)
	return response.Epoch
}
func (e *flowEnv) queryExec(sql string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), sql, args...)
	require.NoError(e.t, err)
}

func TestIntegration_AnalyticsAdminAccessAndOfflineLifecycle(t *testing.T) {
	e := newFlow(t)
	admin := e.adminToken("admin")
	owner := e.adminToken("owner")
	current := e.start()
	e.queryExec("UPDATE users SET display_name='Initiator' WHERE id=$1", e.human)
	d := e.dashboard(owner)
	require.Equal(t, "unreported", d.Worker.State)
	require.Nil(t, d.Pool)
	require.Len(t, d.Analyses, 1)
	require.Equal(t, current.ID, d.Analyses[0].AnalysisID.String())
	require.Equal(t, current.TaskPublicID, d.Analyses[0].TaskKey)
	require.Equal(t, "Initiator", d.Analyses[0].InitiatorName)
	stop := map[string]string{"kind": "stop", "operation_id": uuid.NewString(), "task_id": current.TaskID, "analysis_id": current.ID}
	e.operate(e.humanToken, stop, 403)
	e.cfg.OpenSpecAnalyticsEnabled = false
	e.call("GET", adminPool, admin, "", nil, 403, nil)
	e.operate(admin, stop, 403)
	e.cfg.OpenSpecAnalyticsEnabled = true
	e.queryExec("UPDATE users SET status='blocked' WHERE id=$1", e.bot)
	e.call("GET", adminPool, admin, "", nil, 403, nil)
	e.operate(admin, stop, 403)
	e.queryExec("UPDATE users SET status='active' WHERE id=$1", e.bot)
	a := e.operate(admin, stop, 202)
	require.Equal(t, "pending", a.Status)
	require.Equal(t, "Operator", a.RequesterName)
	e.operate(owner, stop, 409)
	replay := e.operate(admin, stop, 202)
	require.Equal(t, a, replay)
	stop["kind"] = "reset"
	e.operate(admin, stop, 409)
	stop["kind"] = "stop"
	e.cfg.OpenSpecAnalyticsEnabled = false
	agent := e.claim(current, false)
	inputs := agent.inputs()
	require.Len(t, inputs, 2)
	require.Equal(t, "cancel", inputs[1].Kind)
	agent.ack(inputs[1].ID, "accepted")
	agent.resolved(inputs[0].ID, "cancelled")
	agent.resolved(inputs[1].ID, "completed")
	agent.phase("cancelled", false, nil)
	e.cfg.OpenSpecAnalyticsEnabled = true
	acknowledged := e.operate(admin, stop, 202)
	require.Equal(t, "acknowledged", acknowledged.Status)
	require.Nil(t, acknowledged.CompletedAt)
	// Simulate loss of the worker immediately before transport release.
	e.cfg.OpenSpecAnalyticsEnabled = false
	e.queryExec("UPDATE analytics_session SET lease_expires_at=now()-interval '1 minute' WHERE id=$1", current.ID)
	var pending analytics.SessionPage
	e.call("GET", "/api/bot/v1/analytics/sessions?pending=true", e.botToken, "", nil, 200, &pending)
	require.Len(t, pending.Sessions, 1)
	agent = e.claim(current, false)
	agent.release()
	e.cfg.OpenSpecAnalyticsEnabled = true
	released := e.operate(admin, stop, 200)
	require.Equal(t, "released", *released.Outcome)
	d = e.dashboard(owner)
	require.Equal(t, "cancelled", d.Analyses[0].Phase)
	reset := map[string]string{"kind": "reset", "operation_id": uuid.NewString(), "task_id": current.TaskID, "analysis_id": current.ID}
	r := e.operate(owner, reset, 202)
	require.Equal(t, "pending", r.Status)
	require.NotNil(t, e.dashboard(owner).Analyses[0].ResetRequestedAt)
	e.cfg.OpenSpecAnalyticsEnabled = false
	agent = e.claim(current, false)
	e.call("POST", agent.path("/reset-complete"), e.botToken, agent.lease, nil, 200, nil)
	e.call("POST", agent.path("/reset-complete"), e.botToken, "", nil, 200, nil)
	e.cfg.OpenSpecAnalyticsEnabled = true
	e.queryExec("UPDATE task SET title='Renamed after cleanup' WHERE id=$1", current.TaskID)
	d = e.dashboard(owner)
	require.Empty(t, d.Analyses)
	require.Len(t, d.Activity, 2)
	r = e.operate(owner, reset, 200)
	require.Equal(t, "reset_completed", *r.Outcome)
	require.Equal(t, "Renamed after cleanup", r.Caption)
	require.NotNil(t, r.AcknowledgedAt)
	var replacement struct{ Session analytics.Session }
	e.call("POST", "/api/tasks/"+current.TaskID+"/analytics", e.humanToken, "", map[string]string{"client_operation_id": uuid.NewString()}, 200, &replacement)
	require.NotEqual(t, current.ID, replacement.Session.ID)
	reset["operation_id"] = uuid.NewString()
	e.operate(owner, reset, 409)
	require.Nil(t, e.dashboard(owner).Analyses[0].ResetRequestedAt)
}

func TestIntegration_PoolReportOrderingAndCommandLoss(t *testing.T) {
	e := newFlow(t)
	admin := e.adminToken("admin")
	s := e.start()
	queued := e.start()
	pool := uuid.NewString()
	other := uuid.New()
	token := uuid.NewString()
	hash := sha256.Sum256([]byte(token))
	e.queryExec("INSERT INTO users(id,email,password_hash,role) VALUES($1,'wrong@flow.invalid','x','bot')", other)
	e.queryExec("INSERT INTO integration_token(user_id,token_hash) VALUES($1,$2)", other, hex.EncodeToString(hash[:]))
	e.call("POST", botPool+"/register", token, "", map[string]string{"pool_id": pool, "incarnation": "1"}, 403, nil)
	epoch := e.register(pool, "5", 200)
	require.Equal(t, epoch, e.register(pool, "5", 200))
	require.Equal(t, "unreported", e.dashboard(admin).Worker.State)
	e.register(pool, "4", 409)
	slot := map[string]any{"slot": "A", "generation": "9007199254740993", "control_revision": "2", "draining": false, "in_capacity": true, "state": "preparing", "phase": "preparing", "action": "prepare", "analysis_id": s.ID, "sync": map[string]any{"stage": "fetch", "completed": 0, "total": 1}}
	snapshot := map[string]any{"capacity": 1, "available": 0, "slots": []any{slot}, "queue": []any{map[string]any{"analysis_id": queued.ID, "affinity_slot": "A", "enqueued_at": nil, "reason": "affinity_busy"}}, "resets": []any{}}
	report := map[string]any{"pool_id": pool, "epoch": epoch, "sequence": "5", "snapshot": snapshot}
	exchange := func(code int) []analytics.SlotCommand {
		t.Helper()
		var result analytics.PoolExchange
		e.call("POST", botPool+"/exchange", e.botToken, "", report, code, &result)
		return result.Commands
	}
	slot["error_code"] = "arbitrary payload"
	exchange(400)
	delete(slot, "error_code")
	slot["tool_log"] = "arbitrary payload"
	exchange(400)
	delete(slot, "tool_log")
	require.Empty(t, exchange(200))
	d := e.dashboard(admin)
	require.Equal(t, "fresh", d.Worker.State)
	require.Positive(t, d.Worker.FreshForMS)
	require.LessOrEqual(t, d.Worker.FreshForMS, int64(15000))
	require.NotNil(t, d.Worker.ReceivedAt)
	require.Len(t, d.Analyses, 2)
	require.Equal(t, s.ID, d.Pool.Slots[0].AnalysisID)
	require.Equal(t, "affinity_busy", d.Pool.Queue[0].Reason)
	require.Equal(t, "fetch", d.Pool.Slots[0].Sync.Stage)
	op := map[string]string{"kind": "drain", "pool_id": pool, "slot": "A", "generation": "9007199254740993", "control_revision": "2", "operation_id": uuid.NewString()}
	slot["action"] = "turn"
	exchange(409)
	slot["action"] = "prepare"
	report["sequence"] = "4"
	exchange(409)
	report["sequence"] = "5"
	e.queryExec("UPDATE analytics_pool SET received_at=now()-interval '12 seconds' WHERE pool_id=$1", pool)
	remaining := e.dashboard(admin).Worker.FreshForMS
	require.Positive(t, remaining)
	require.LessOrEqual(t, remaining, int64(3000))
	e.queryExec("UPDATE analytics_pool SET received_at=now()-interval '16 seconds' WHERE pool_id=$1", pool)
	last := e.dashboard(admin).Worker.ReceivedAt
	e.register(pool, "5", 200)
	exchange(200)
	stale := e.dashboard(admin).Worker
	require.Equal(t, "stale", stale.State)
	require.Zero(t, stale.FreshForMS)
	require.Equal(t, last, stale.ReceivedAt)
	e.operate(admin, op, 409)
	report["sequence"] = "6"
	exchange(200)
	op["generation"] = "7"
	e.operate(admin, op, 409)
	op["generation"] = "9007199254740993"
	op["control_revision"] = "1"
	e.operate(admin, op, 409)
	op["control_revision"] = "2"
	op["pool_id"] = uuid.NewString()
	e.operate(admin, op, 409)
	op["pool_id"] = pool
	a := e.operate(admin, op, 202)
	require.Equal(t, a, e.operate(admin, op, 202))
	op["kind"] = "enable"
	e.operate(admin, op, 409)
	op["kind"] = "drain"
	cmd := exchange(200)
	require.Len(t, cmd, 1)
	require.Equal(t, a.OperationID, cmd[0].OperationID)
	require.Equal(t, cmd, exchange(200))
	// A fresh incarnation can finish an outstanding command from its own pool.
	epoch2 := e.register(pool, "6", 200)
	require.NotEqual(t, epoch, epoch2)
	e.register(pool, "5", 409)
	require.Equal(t, "stale", e.dashboard(admin).Worker.State)
	exchange(409)
	report["epoch"] = epoch2
	report["sequence"] = "1"
	require.Equal(t, cmd, exchange(200))
	ack := map[string]any{"pool_id": pool, "epoch": epoch, "receipt": map[string]string{"kind": "drain", "slot": "A", "operation_id": op["operation_id"], "generation": op["generation"], "control_revision": "2", "outcome": "applied", "applied_revision": "3"}}
	receipt := ack["receipt"].(map[string]string)
	postAck := func(status int) { t.Helper(); e.call("POST", botPool+"/receipts", e.botToken, "", ack, status, nil) }
	postAck(409)
	ack["epoch"] = epoch2
	receipt["slot"] = "B"
	postAck(409)
	receipt["slot"] = "A"
	e.cfg.OpenSpecAnalyticsEnabled = false
	postAck(200)
	postAck(200)
	require.Empty(t, exchange(200))
	e.cfg.OpenSpecAnalyticsEnabled = true
	receipt["outcome"] = "stale_generation"
	postAck(409)
	require.Equal(t, "applied", *e.operate(admin, op, 200).Outcome)
	op["operation_id"] = uuid.NewString()
	op["kind"] = "enable"
	e.operate(admin, op, 409)
	slot["control_revision"] = "3"
	slot["draining"] = true
	report["sequence"] = "2"
	exchange(200)
	op["control_revision"] = "3"
	e.operate(admin, op, 202)
	newPool := uuid.NewString()
	newEpoch := e.register(newPool, "1", 200)
	require.Equal(t, "unreported", e.dashboard(admin).Worker.State)
	require.Equal(t, "pool_replaced", *e.operate(admin, op, 200).Outcome)
	e.register(pool, "7", 409)
	postAck(409)
	exchange(409)
	report["pool_id"] = newPool
	report["epoch"] = newEpoch
	report["sequence"] = "1"
	require.Empty(t, exchange(200))
}

func TestIntegration_AnalyticsAdminStopConfirmedWhileLeaseRetained(t *testing.T) {
	e := newFlow(t)
	token := e.adminToken("owner")
	session := e.start()
	agent := e.claim(session, true)
	stop := map[string]string{"kind": "stop", "operation_id": uuid.NewString(), "task_id": session.TaskID, "analysis_id": session.ID}
	e.operate(token, stop, 202)
	later := e.input(session.ID, "message", "Follow-up", nil, nil)
	inputs := agent.inputs()
	cancel := inputs[1].ID
	require.Equal(t, "cancel", inputs[1].Kind)
	agent.ack(cancel, "accepted")
	agent.resolved(inputs[0].ID, "cancelled")
	agent.resolved(cancel, "completed")
	agent.phase("cancelled", false, nil) // Old workers did this before finishing the slot release.
	require.Equal(t, "acknowledged", e.operate(token, stop, 202).Status)
	agent.update("phase", &cancel, analytics.Phase{Phase: "cancelled", Busy: false})
	require.Equal(t, "released", *e.operate(token, stop, 200).Outcome)
	// A subsequent input holds the same transport lease. Resetting that later work
	// preserves the completed Stop receipt.
	agent.ack(later.Input.ID, "accepted")
	reset := map[string]string{"kind": "reset", "operation_id": uuid.NewString(), "task_id": session.TaskID, "analysis_id": session.ID}
	e.operate(token, reset, 202)
	p := uuid.NewString()
	epoch := e.register(p, "1", 200)
	marker := map[string]string{"analysis_id": session.ID, "step": "purge_runtime", "blocker_code": "runtime_purge_failed"}
	snap := map[string]any{"slots": []any{}, "queue": []any{}, "resets": []any{marker}, "available": 0, "capacity": 0}
	report := map[string]any{"pool_id": p, "epoch": epoch, "sequence": "1", "snapshot": snap}
	e.call("POST", botPool+"/exchange", e.botToken, "", report, 200, nil)
	d := e.dashboard(token)
	require.Equal(t, "purge_runtime", d.Pool.Resets[0].Step)
	require.Equal(t, "runtime_purge_failed", d.Pool.Resets[0].BlockerCode)
	require.Equal(t, "acknowledged", e.operate(token, reset, 202).Status)
	marker["blocker_code"] = "raw diagnostic body"
	report["sequence"] = "2"
	e.call("POST", botPool+"/exchange", e.botToken, "", report, 400, nil)
	e.call("POST", agent.path("/reset-complete"), e.botToken, agent.lease, nil, 200, nil)
	require.Equal(t, "released", *e.operate(token, stop, 200).Outcome)
}

func TestIntegration_AnalyticsAdminStopNegativeOutcomesBeforeLeaseRelease(t *testing.T) {
	e := newFlow(t)
	owner := e.adminToken("owner")
	session := e.start()
	agent := e.claim(session, true)
	var requests []map[string]string
	var settled []analytics.AdminAction
	for index, outcome := range []string{"rejected", "superseded", "cancelled"} {
		req := map[string]string{"kind": "stop", "operation_id": uuid.NewString(), "task_id": session.TaskID, "analysis_id": session.ID}
		requests = append(requests, req)
		e.operate(owner, req, 202)
		cancel := agent.inputs()[index+1]
		require.Equal(t, "cancel", cancel.Kind)
		agent.seq++
		data, err := json.Marshal(analytics.Outcome{Outcome: outcome})
		require.NoError(t, err)
		update := analytics.Update{ID: uuid.NewString(), ServiceSeq: agent.seq, Kind: "input_resolved", InputID: &cancel.ID, Data: data}
		e.call("POST", agent.path("/updates"), e.botToken, agent.lease, update, 200, nil)
		action := e.operate(owner, req, 200)
		require.Equal(t, "failed", action.Status)
		require.Equal(t, outcome, *action.Outcome)
		require.NotNil(t, action.AcknowledgedAt)
		require.NotNil(t, action.CompletedAt)
		e.call("POST", agent.path("/updates"), e.botToken, agent.lease, update, 200, nil)
		agent.resolved(cancel.ID, outcome)
		require.Equal(t, action, e.operate(owner, req, 200))
		settled = append(settled, action)
	}
	reset := map[string]string{"kind": "reset", "operation_id": uuid.NewString(), "task_id": session.TaskID, "analysis_id": session.ID}
	e.operate(owner, reset, 202)
	e.call("POST", agent.path("/reset-complete"), e.botToken, agent.lease, nil, 200, nil)
	for i, req := range requests {
		require.Equal(t, settled[i], e.operate(owner, req, 200))
	}
}

func TestIntegration_PoolReportStaleGenerationReceiptFencesOldSnapshot(t *testing.T) {
	e := newFlow(t)
	owner := e.adminToken("owner")
	pool := uuid.NewString()
	epoch := e.register(pool, "1", 200)
	slot := map[string]any{"slot": "A", "generation": "6", "control_revision": "2", "in_capacity": true, "state": "free"}
	snap := map[string]any{"capacity": 1, "available": 1, "slots": []any{slot}, "queue": []any{}, "resets": []any{}}
	report := map[string]any{"pool_id": pool, "epoch": epoch, "sequence": "1", "snapshot": snap}
	e.call("POST", botPool+"/exchange", e.botToken, "", report, 200, nil)
	req := map[string]string{"kind": "drain", "operation_id": uuid.NewString(), "pool_id": pool, "slot": "A", "generation": "6", "control_revision": "2"}
	e.operate(owner, req, 202)
	receipt := map[string]string{"kind": "drain", "operation_id": req["operation_id"], "slot": "A", "generation": "6", "control_revision": "2", "outcome": "stale_generation", "applied_revision": "2"}
	ack := map[string]any{"pool_id": pool, "epoch": epoch, "receipt": receipt}
	e.call("POST", botPool+"/receipts", e.botToken, "", ack, 200, nil)
	require.Equal(t, "stale_generation", *e.operate(owner, req, 200).Outcome)
	req["operation_id"] = uuid.NewString()
	e.operate(owner, req, 409)
	slot["generation"] = "7"
	report["sequence"] = "2"
	e.call("POST", botPool+"/exchange", e.botToken, "", report, 200, nil)
	req["generation"] = "7"
	e.operate(owner, req, 202)
}
