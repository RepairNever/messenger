import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import * as backend from '@/services/runtime/backendEndpoint'
import { useAuthStore } from '@/stores/auth'
import { useAdminAnalyticsStore } from '@/stores/adminAnalytics'
import OpenSpecAnalyticsTab from '../OpenSpecAnalyticsTab.vue'
import * as api from '@/services/http/adminApi'
import type { AnalyticsAdminSnapshot, AnalyticsAdminRequest, AnalyticsAdminAction } from '@/services/http/adminApi'

vi.mock('@/services/http/adminApi', async importOriginal => ({
  ...await importOriginal<typeof api>(),
  adminGetAnalytics: vi.fn(),
  adminOperateAnalytics: vi.fn(),
}))
enableAutoUnmount(afterEach)

const time = '2026-01-01T00:00:00Z'
const analysis = { analysis_id: 'session', task_id: 'task', task_key: 'TSK-1', caption: 'First task',
  phase: 'awaiting_input', initiator_id: 'owner', initiator_name: 'Sasha', reset_requested_at: null }
function fresh(): AnalyticsAdminSnapshot {
  return {
    worker: { state: 'fresh', pool_id: 'pool', received_at: time },
    pool: { capacity: 3, available: 1, slots: [
      { slot: 'A', generation: '81', control_revision: '0', state: 'waiting_user', state_since: time, analysis_id: 'session', in_capacity: true, draining: false, phase: 'awaiting_input' },
      { slot: 'B', generation: '1', control_revision: '0', state: 'preparing', state_since: null, in_capacity: true, draining: false, action: 'prepare', sync: { stage: 'fetch', completed: 2, total: 5 } },
      { slot: 'C', generation: '0', control_revision: '0', state: 'free', state_since: null, in_capacity: true, draining: false },
    ], queue: [], resets: [] },
    analyses: [{ ...analysis }], activity: [],
  }
}
function receipt(r: AnalyticsAdminRequest): AnalyticsAdminAction {
  return { ...r, requested_by: 'admin', requester_name: 'Mina', requested_at: time, acknowledged_at: null, completed_at: null, status: 'pending' }
}
let snapshot: AnalyticsAdminSnapshot
beforeEach(() => {
  setActivePinia(createPinia())
  useAuthStore().user = { id: 'admin', role: 'admin', email: 'admin@fixture.invalid', displayName: 'Mina' }
  useAuthStore().authState = 'AUTHENTICATED'
  vi.resetAllMocks()
  snapshot = fresh()
  vi.mocked(api.adminGetAnalytics).mockImplementation(async () => structuredClone(snapshot))
  vi.mocked(api.adminOperateAnalytics).mockImplementation(async r => {
    const action = receipt(r)
    snapshot.activity.unshift(action)
    return action
  })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
async function render(pinia = getActivePinia()!) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }, { path: '/tasks/:taskSlug', name: 'tasks-card', component: { template: '<div />' } }] })
  const w = mount(OpenSpecAnalyticsTab, { global: { plugins: [pinia, router], stubs: { Teleport: true } } })
  await flushPromises()
  return w
}
type View = Awaited<ReturnType<typeof render>>
function button(w: View, text: string) {
  const found = w.findAll('button').find(b => b.text() === text)
  expect(found, text).toBeDefined()
  return found!
}
async function refresh() {
  window.dispatchEvent(new Event('online'))
  await flushPromises()
}

describe('OpenSpec Analytics operations', () => {
  it('links Coder owners to Coder and keeps analysis controls scoped to Analytic', async () => {
    Object.assign(snapshot.pool!.slots[0]!, { stage: 'coder', task_public_id: 'DEV-12' })
    snapshot.pool!.queue = [{ analysis_id: 'coder-queued', stage: 'coder', task_public_id: 'DEV-14', enqueued_at: null, reason: 'no_capacity' }]
    const w = await render()
    const slot = w.get('[aria-label="Slot A"]')
    expect(slot.text()).toContain('Coder')
    expect(slot.get('a').attributes('href')).toBe('/tasks/dev-12#coder')
    expect(slot.text()).not.toMatch(/Stop analysis|Reset analytics/)
    expect(w.get('[aria-label="Queue"] a').attributes('href')).toBe('/tasks/dev-14#coder')
  })
  it('renders never-used capacity and ordered affinity with the confirmed timing and task identity', async () => {
    snapshot.analyses.push({ ...analysis, analysis_id: 'queued1', task_key: 'TSK-2', caption: 'Return to A' },
      { ...analysis, analysis_id: 'queued2', task_key: 'TSK-3', caption: 'New task' })
    snapshot.pool!.queue = [
      { analysis_id: 'queued1', affinity_slot: 'A', reason: 'affinity_busy', enqueued_at: null },
      { analysis_id: 'queued2', reason: 'no_capacity', enqueued_at: time },
    ]
    const w = await render()
    expect(w.text()).toContain('Slot C')
    expect(w.text()).toContain('2 / 5')
    expect(w.get('a').attributes('href')).toBe('/tasks/tsk-1#analytic')
    const queue = w.get('[aria-label="Queue"]')
    expect(queue.findAll('a').map(a => a.text())).toEqual(['TSK-2 Return to A', 'TSK-3 New task'])
    expect(queue.text()).toMatch(/required slot A is busy/i)
    expect(queue.text()).toMatch(/unknown/i)
    expect(w.text()).toContain('Sasha')
    expect(queue.get('time').attributes('datetime')).toBe(time)
  })
  it('keeps task controls available with stale or absent worker data, including finished sessions', async () => {
    snapshot.worker.state = 'stale'
    const w = await render()
    expect(w.text()).toMatch(/stale/i)
    expect(button(w, 'Drain').attributes('disabled')).toBeDefined()
    expect(button(w, 'Stop analysis').attributes('disabled')).toBeUndefined()
    snapshot.worker = { state: 'unreported', received_at: null }
    snapshot.pool = null
    snapshot.analyses[0]!.phase = 'completed'
    await refresh()
    expect(w.text()).toMatch(/unreported/i)
    expect(w.get('a').text()).toContain('First task')
    expect(button(w, 'Reset analytics').attributes('disabled')).toBeUndefined()
    expect(w.find('time').exists()).toBe(false)
  })
  it('keeps Reset available when an assigned workspace requires it', async () => {
    snapshot.pool!.slots[0]!.error_code = 'workspace_reset_required'
    const w = await render()
    expect(w.get('[aria-label="Slot A"]').text()).toMatch(/workspace reset required/i)
    expect(button(w, 'Stop analysis').attributes('disabled')).toBeDefined()
    expect(button(w, 'Reset analytics').attributes('disabled')).toBeUndefined()
  })
  it('keeps retiring reset progress with its analysis when a slot has been reused', async () => {
    snapshot.pool!.resets = [{ slot: 'A', generation: '80', analysis_id: 'retired', step: 'acknowledge', blocker_code: 'acknowledgement_failed' }]
    snapshot.analyses.push({ ...analysis, analysis_id: 'retired', task_key: 'TSK-2', caption: 'Old generation', reset_requested_at: time })
    snapshot.pool!.slots[1]!.state = 'quarantined'
    snapshot.pool!.slots[1]!.error_code = 'workspace_quarantined'
    snapshot.pool!.slots[1]!.draining = true
    delete snapshot.pool!.slots[1]!.sync
    const w = await render()
    expect(w.get('[aria-label="Slot A"]').text()).not.toMatch(/acknowledge/i)
    expect(w.text()).toMatch(/acknowledgement failed/i)
    expect(w.text()).toMatch(/workspace quarantined/i)
    expect(w.get('[aria-label="Slot B"]').text()).toMatch(/draining/i)
  })
  it('captures the reset target at dialog open and refreshes a conflicting submission', async () => {
    const w = await render()
    await button(w, 'Reset analytics').trigger('click')
    Object.assign(snapshot.analyses[0]!, { analysis_id: 'replacement', task_key: 'TSK-2', caption: 'Replacement' })
    snapshot.pool!.slots[0]!.analysis_id = 'replacement'
    await refresh()
    const dialog = w.get('[role="alertdialog"]')
    expect(dialog.text()).toContain('TSK-1')
    expect(dialog.text()).toContain('First task')
    expect(dialog.text()).toContain('unpublished drafts')
    vi.mocked(api.adminOperateAnalytics).mockRejectedValueOnce(new api.AdminApiError('stale target', 409))
    await dialog.get('.dlg-btn-danger').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.adminOperateAnalytics).mock.calls[0]![0]).toEqual({ operation_id: expect.any(String), kind: 'reset', task_id: 'task', analysis_id: 'session' })
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(3)
    expect(w.text()).toMatch(/changed/i)
  })
  it('suppresses a double click and retries an uncertain receipt with the exact original payload', async () => {
    const w = await render()
    let lose!: (e: Error) => void
    vi.mocked(api.adminOperateAnalytics).mockImplementationOnce(() => new Promise((_, reject) => { lose = reject }))
    const drain = button(w, 'Drain')
    await Promise.all([drain.trigger('click'), drain.trigger('click')])
    expect(api.adminOperateAnalytics).toHaveBeenCalledTimes(1)
    lose(new api.AdminApiError('Network error', 0))
    await flushPromises()
    const first = vi.mocked(api.adminOperateAnalytics).mock.calls[0]![0]
    expect(first).toEqual({ kind: 'drain', operation_id: expect.stringMatching(/^[\da-f-]{36}$/i), pool_id: 'pool', slot: 'A', generation: '81', control_revision: '0' })
    snapshot.pool!.slots[0]!.generation = '82'
    await refresh()
    await button(w, 'Retry request').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.adminOperateAnalytics).mock.calls[1]![0]).toEqual(first)
    expect(w.get('[aria-label="Recent activity"]').text()).toMatch(/pending/i)
  })
  it.each(['Stop analysis', 'Drain'])('retains an unresolved %s across tab unmount and retries the captured request', async label => {
    const first = await render()
    let lose!: (error: Error) => void
    vi.mocked(api.adminOperateAnalytics).mockImplementationOnce(() => new Promise((_, reject) => { lose = reject }))
    await button(first, label).trigger('click')
    const original = vi.mocked(api.adminOperateAnalytics).mock.calls[0]![0]
    first.unmount()
    const second = await render()
    expect(button(second, label).attributes('disabled')).toBeDefined()
    await button(second, label).trigger('click')
    expect(api.adminOperateAnalytics).toHaveBeenCalledTimes(1)
    lose(new api.AdminApiError('Network error', 0))
    await flushPromises()
    await button(second, 'Retry request').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.adminOperateAnalytics).mock.calls.map(([r]) => r)).toEqual([original, original])
    expect(second.get('[aria-label="Recent activity"]').text()).toMatch(/pending/i)
  })

  it('forgets unresolved requests and late replies on an account change', async () => {
    const first = await render()
    let lose!: (error: Error) => void
    vi.mocked(api.adminOperateAnalytics).mockImplementationOnce(() => new Promise((_, reject) => { lose = reject }))
    await button(first, 'Stop analysis').trigger('click')
    first.unmount()
    const auth = useAuthStore()
    auth.authState = 'LOGGING_OUT'
    auth.user = { id: 'another', role: 'owner', email: 'another@fixture.invalid', displayName: 'Other' }
    auth.authState = 'AUTHENTICATED'
    const second = await render()
    lose(new api.AdminApiError('Network error', 0))
    await flushPromises()
    expect(second.text()).not.toContain('Retry request')
    expect(button(second, 'Stop analysis').attributes('disabled')).toBeUndefined()
  })
  it('fences a retry from the previous backend even when the operator ID matches', async () => {
    const endpoint = vi.spyOn(backend, 'resolveApiBaseUrl').mockReturnValue('https://first.fixture.invalid')
    const w = await render()
    vi.mocked(api.adminOperateAnalytics).mockRejectedValueOnce(new api.AdminApiError('Network error', 0))
    await button(w, 'Stop analysis').trigger('click')
    await flushPromises()
    const retry = button(w, 'Retry request')
    endpoint.mockReturnValue('https://second.fixture.invalid')
    await retry.trigger('click')
    await flushPromises()
    expect(api.adminOperateAnalytics).toHaveBeenCalledTimes(1)
    expect(w.text()).not.toContain('Retry request')
    expect(button(w, 'Stop analysis').attributes('disabled')).toBeUndefined()
  })

  it('uses the receipt from a remounted tab even if the original POST fails later', async () => {
    const first = await render()
    let lose!: (error: Error) => void
    vi.mocked(api.adminOperateAnalytics).mockImplementationOnce(() => new Promise((_, reject) => { lose = reject }))
    await button(first, 'Stop analysis').trigger('click')
    const req = vi.mocked(api.adminOperateAnalytics).mock.calls[0]![0]
    first.unmount()
    snapshot.activity = [{ ...receipt(req), status: 'completed', outcome: 'released', completed_at: time }]
    const second = await render()
    lose(new api.AdminApiError('Network error', 0))
    await flushPromises()
    expect(second.text()).toContain('released')
    expect(second.text()).not.toMatch(/Receipt unknown|Stopping analysis/)
    expect(api.adminOperateAnalytics).toHaveBeenCalledTimes(1)
  })

  it('expires a received Stop on return when its settled history has aged out', async () => {
    const first = await render()
    const operations = useAdminAnalyticsStore()
    let acknowledge!: (a: AnalyticsAdminAction) => void
    vi.mocked(api.adminOperateAnalytics).mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve }))
    await button(first, 'Stop analysis').trigger('click')
    const request = vi.mocked(api.adminOperateAnalytics).mock.calls[0]![0]
    const beforeReceipt = operations.refreshVersion
    const reconciled = vi.spyOn(operations, 'reconcile')
    let returnOlderRead!: (data: AnalyticsAdminSnapshot) => void
    vi.mocked(api.adminGetAnalytics).mockImplementationOnce(() => new Promise(resolve => { returnOlderRead = resolve }))
    await button(first, 'Refresh').trigger('click')
    // Hold the automatic post-acceptance refresh while the earlier GET returns.
    vi.mocked(api.adminGetAnalytics).mockImplementationOnce(() => new Promise(() => {}))
    acknowledge(receipt(request))
    returnOlderRead(fresh())
    await flushPromises()
    expect(reconciled).toHaveBeenCalledWith([], beforeReceipt)
    expect(operations.submissions.get(request.operation_id)?.receipt?.status).toBe('pending')
    first.unmount()

    // All pending actions are included, but settled history is bounded to 100.
    snapshot.activity = Array.from({ length: 100 }, (_, i) => ({
      ...receipt({ kind: 'enable', operation_id: 'newer-' + i, pool_id: 'pool', slot: 'B', generation: '1', control_revision: String(i) }),
      status: 'completed', outcome: 'applied', completed_at: time,
    }))
    const second = await render()
    expect(second.get('[aria-label="Recent activity"]').findAll('li')).toHaveLength(100)
    expect(second.text()).not.toContain('Stopping analysis')
    expect(button(second, 'Stop analysis').attributes('disabled')).toBeUndefined()
    expect(operations.submissions.has(request.operation_id)).toBe(false)
    expect(api.adminOperateAnalytics).toHaveBeenCalledTimes(1)
  })

  it('handles a concurrent admin drain and displays the actual acknowledgement and outcome', async () => {
    const first = await render()
    const otherAccount = createPinia()
    useAuthStore(otherAccount).user = { id: 'second', role: 'owner', email: 'second@fixture.invalid', displayName: 'Second admin' }
    const second = await render(otherAccount)
    await button(first, 'Drain').trigger('click')
    await flushPromises()
    const action = snapshot.activity[0]!
    Object.assign(action, { requester_name: 'Other admin', acknowledged_at: time, status: 'acknowledged' })
    snapshot.pool!.slots[0]!.draining = true
    snapshot.pool!.slots[0]!.control_revision = '1'
    vi.mocked(api.adminOperateAnalytics).mockRejectedValueOnce(new api.AdminApiError('stale revision', 409))
    await button(second, 'Drain').trigger('click')
    await flushPromises()
    expect(second.text()).toContain('Other admin')
    expect(second.text()).toMatch(/acknowledged/i)
    expect(second.text()).toMatch(/waiting for user/i)
    Object.assign(action, { status: 'completed', outcome: 'applied', completed_at: time })
    await refresh()
    expect(second.get('[aria-label="Recent activity"]').text()).toMatch(/applied/i)
    await button(second, 'Enable').trigger('click')
    expect(vi.mocked(api.adminOperateAnalytics).mock.calls[2]![0]).toMatchObject({ kind: 'enable', control_revision: '1' })
  })
  it('applies a completed receipt from polling after losing the Stop response', async () => {
    const w = await render()
    vi.mocked(api.adminOperateAnalytics).mockImplementationOnce(async r => {
      snapshot.activity.unshift({ ...receipt(r), status: 'completed', outcome: 'released', completed_at: time, acknowledged_at: time })
      throw new api.AdminApiError('Network error', 0)
    })
    await button(w, 'Stop analysis').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Receipt unknown')
    await refresh()
    expect(w.text()).not.toMatch(/Receipt unknown|Stopping analysis/)
    expect(w.text()).toContain('released')
    expect(api.adminOperateAnalytics).toHaveBeenCalledTimes(1)
  })

  it('uses the database freshness budget and a new heartbeat to re-enable slot controls', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] })
    snapshot.worker.fresh_for_ms = 820
    const w = await render()
    expect(button(w, 'Drain').attributes('disabled')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(821)
    expect(button(w, 'Drain').attributes('disabled')).toBeDefined()
    snapshot.worker.received_at = '2026-01-01T00:00:05Z'
    snapshot.worker.fresh_for_ms = 14900
    await refresh()
    expect(button(w, 'Drain').attributes('disabled')).toBeUndefined()
  })

  it('does not renew the validity of repeated reads of the same worker heartbeat', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] })
    const w = await render()
    await vi.advanceTimersByTimeAsync(10000)
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(3)
    expect(button(w, 'Drain').attributes('disabled')).toBeUndefined()
    vi.mocked(api.adminGetAnalytics).mockImplementationOnce(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(5000)
    expect(button(w, 'Drain').attributes('disabled')).toBeDefined()
    expect(w.text()).toMatch(/stale/i)
  })

  it('stops offering slot actions when a refresh hangs, including on return from a hidden tab', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const w = await render()
    vi.mocked(api.adminGetAnalytics).mockImplementation(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(16000)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(w.text()).toMatch(/stale/i)
    expect(button(w, 'Drain').attributes('disabled')).toBeDefined()
    expect(button(w, 'Stop analysis').attributes('disabled')).toBeUndefined()
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(2)
  })

  it('shows an offline reset as pending and keeps the task locked during cleanup', async () => {
    snapshot.worker = { state: 'unreported', received_at: null }
    snapshot.pool = null
    const w = await render()
    await button(w, 'Reset analytics').trigger('click')
    await w.get('[role="alertdialog"] .dlg-btn-danger').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.adminOperateAnalytics).mock.calls[0]![0]).toEqual({ kind: 'reset', task_id: 'task', analysis_id: 'session', operation_id: expect.any(String) })
    expect(w.text()).toMatch(/resetting analytics.*waiting for worker/i)
    expect(button(w, 'Reset analytics').attributes('disabled')).toBeDefined()
    expect(w.get('[aria-label="Recent activity"]').text()).toMatch(/pending/i)
  })

  it('refreshes visible reports and releases polling and event listeners on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const w = await render()
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(2)
    visibility.mockReturnValue('hidden')
    await vi.advanceTimersByTimeAsync(10000)
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(2)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(3)
    w.unmount()
    await vi.advanceTimersByTimeAsync(10000)
    await refresh()
    expect(api.adminGetAnalytics).toHaveBeenCalledTimes(3)
  })
})
