import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import * as api from '@/services/http/analyticsApi'
import { useAnalyticsStore } from '../analytics'
import type { Session, SessionSnapshot, Entry, Question } from '@/services/http/analyticsApi'
vi.mock('@/services/http/analyticsApi', async (original) => ({
  ...(await original<typeof api>()),
  apiGetFeatures: vi.fn(),
  apiGetTaskAnalysis: vi.fn(),
  apiStartAnalysis: vi.fn(),
  apiResetAnalysis: vi.fn(),
  apiGetAnalysis: vi.fn(),
  apiGetAnalysisEntries: vi.fn(),
  apiSubmitAnalysisInput: vi.fn(),
}))
const session = (id = 'sA', task = 'A', revision = '1'): Session => ({
  id,
  task_id: task,
  task_public_id: task,
  assigned_bot_id: 'bot',
  created_by: 'u',
  source: {
    title: task,
    description: 'raw',
    description_sha256: 'hash',
    captured_at: 'now',
    task_updated_at: 'now',
  },
  phase: 'exploring',
  resume_phase: null,
  busy: false,
  readiness: null,
  revision,
  last_input_seq: '1',
  last_entry_seq: '0',
  created_at: 'now',
  updated_at: 'now',
})
const snapshot = (s = session(), pending_questions: Question[] = []): SessionSnapshot => ({
  session: s,
  pending_questions,
  result: null,
})
const question: Question = {
  id: 'q',
  input_id: 'start',
  runtime_question_id: 'native',
  runtime_session_id: 'runtime',
  phase: 'exploring',
  items: [{ question: 'Which?', header: 'Choice', options: [], multiple: false, allow_custom: true }],
  status: 'pending',
  revision: '1',
  answer_input_id: null,
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
function entry(id: string, seq: string, kind: string, data: unknown, input_id: string | null = null): Entry {
  return { id, session_id: 'sA', entry_seq: seq, kind, body: '', data, input_id, created_at: 'now' }
}
beforeEach(() => {
  setActivePinia(createPinia())
  vi.resetAllMocks()
  vi.mocked(api.apiGetFeatures).mockResolvedValue({ openspec_analytics: true, analytics_api_version: 1 })
  vi.mocked(api.apiGetTaskAnalysis).mockImplementation(async (task) => session('s' + task, task))
  vi.mocked(api.apiGetAnalysis).mockImplementation(async (id) => snapshot(session(id, id.slice(1))))
  vi.mocked(api.apiGetAnalysisEntries).mockResolvedValue({ entries: [], next_seq: '0', has_more: false })
  vi.mocked(api.apiSubmitAnalysisInput).mockImplementation(async (id, req) => ({
    input: {
      ...req,
      id: 'input',
      session_id: id,
      input_seq: '2',
      question_id: req.question_id ?? null,
      question_revision: req.question_revision ?? null,
      answers: req.answers ?? [],
      delivery_outcome: null,
      execution_outcome: null,
      created_by: 'u',
      created_at: 'now',
    },
    entry: entry('entry', '1', 'input', { ...req, id: 'input' }),
  }))
})
describe('analytics conversation', () => {
  it('is off until enabled capabilities are known and never starts merely by opening', async () => {
    const s = useAnalyticsStore()
    expect(s.enabled).toBe(false)
    await s.openTask('A')
    expect(s.enabled).toBe(true)
    expect(api.apiStartAnalysis).not.toHaveBeenCalled()
  })
  it('ignores delayed task A and history after navigating to B', async () => {
    const d = deferred<SessionSnapshot>()
    vi.mocked(api.apiGetAnalysis).mockImplementation((id) =>
      id === 'sA' ? d.promise : Promise.resolve(snapshot(session('sB', 'B'))),
    )
    const s = useAnalyticsStore()
    const a = s.openTask('A')
    await vi.waitFor(() => expect(api.apiGetAnalysis).toHaveBeenCalledWith('sA'))
    await s.openTask('B')
    d.resolve(snapshot())
    await a
    expect(s.activeTaskId).toBe('B')
    expect(s.session?.id).toBe('sB')
  })
  it('compares revisions beyond JS number precision and ignores old responses', async () => {
    const s = useAnalyticsStore()
    vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(session('sA', 'A', '9007199254740993')))
    await s.openTask('A')
    vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(session('sA', 'A', '9007199254740992')))
    await s.refresh('sA')
    expect(s.revision).toBe('9007199254740993')
    await s.applyInvalidation('sA', '9007199254740992')
    expect(s.revision).toBe('9007199254740993')
  })
  it('retries the exact saved request ID and preserves an edited draft', async () => {
    const s = useAnalyticsStore()
    await s.openTask('A')
    s.draft = '/openspec-propose improve-retries'
    vi.mocked(api.apiSubmitAnalysisInput).mockRejectedValueOnce(
      new api.AnalyticsApiError('Network', 0, 'network_error'),
    )
    expect(await s.send(s.draft)).toBe(false)
    expect(s.draft).toBe('/openspec-propose improve-retries')
    const request = vi.mocked(api.apiSubmitAnalysisInput).mock.calls[0]![1]
    const d = deferred<api.InputReceipt>()
    vi.mocked(api.apiSubmitAnalysisInput).mockReturnValueOnce(d.promise)
    const retry = s.send(s.draft)
    s.draft = 'Next thought'
    d.resolve({ input: { id: 'i' } as api.Input, entry: entry('receipt', '1', 'input', {}) })
    await retry
    expect(vi.mocked(api.apiSubmitAnalysisInput).mock.calls[1]![1]).toEqual(request)
    expect(s.draft).toBe('Next thought')
  })
  it('accepts prompts while busy, ready, queued and completed', async () => {
    const s = useAnalyticsStore()
    for (const phase of ['queued', 'awaiting_input', 'proposing', 'completed']) {
      vi.mocked(api.apiGetAnalysis).mockResolvedValue(
        snapshot({ ...session(), phase, busy: true, readiness: true }),
      )
      await s.openTask('A')
      expect(await s.send('/openspec-propose now')).toBe(true)
    }
    expect(api.apiSubmitAnalysisInput).toHaveBeenCalledTimes(4)
  })
  it('blocks inputs for an incompatible workspace and accepts messages on a different task', async () => {
    const s = useAnalyticsStore()
    vi.mocked(api.apiGetAnalysis).mockResolvedValueOnce({ ...snapshot(session(), [question]), workspace_reset_required: true })
    await s.openTask('A')
    expect(s.workspaceResetRequired).toBe(true)
    expect(await s.send('continue')).toBe(false)
    expect(await s.answer('q', '1', [['Yes']])).toBe(false)
    expect(await s.propose()).toBe(false)
    expect(await s.updateChange()).toBe(false)
    expect(await s.cancel()).toBe(false)
    expect(api.apiSubmitAnalysisInput).not.toHaveBeenCalled()
    await s.openTask('B')
    expect(s.workspaceResetRequired).toBe(false)
    expect(await s.send('continue')).toBe(true)
  })
  it('preserves answer revision on retries across native rebind and refreshes conflicts', async () => {
    const s = useAnalyticsStore()
    vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(session(), [question]))
    await s.openTask('A')
    vi.mocked(api.apiSubmitAnalysisInput).mockRejectedValueOnce(
      new api.AnalyticsApiError('Network', 0, 'network_error'),
    )
    await s.answer('q', '1', [[' 自定义\n']])
    vi.mocked(api.apiGetAnalysis).mockResolvedValue(
      snapshot(session('sA', 'A', '3'), [
        { ...question, revision: '3', status: 'submitted', answer_input_id: 'answer' },
      ]),
    )
    await s.refresh('sA')
    await s.answer('q', '1', [[' 自定义\n']])
    const calls = vi.mocked(api.apiSubmitAnalysisInput).mock.calls
    expect(calls[1]![1]).toEqual(calls[0]![1])
    expect(calls[1]![1].question_revision).toBe('1')
    vi.mocked(api.apiSubmitAnalysisInput).mockRejectedValueOnce(
      new api.AnalyticsApiError('Already answered', 409, 'question_conflict'),
    )
    await s.answer('q', '3', [['different']])
    expect(s.error).toContain('Already answered')
    expect(s.questions[0]?.revision).toBe('3')
  })
  it('reconstructs delivery separately from execution using paginated history', async () => {
    const s = useAnalyticsStore()
    const initial = {
      id: 'input',
      kind: 'message',
      body: 'Keep exact',
      delivery_outcome: null,
      execution_outcome: null,
    }
    vi.mocked(api.apiGetAnalysisEntries)
      .mockResolvedValueOnce({ entries: [entry('1', '1', 'input', initial)], next_seq: '1', has_more: true })
      .mockResolvedValueOnce({
        entries: [
          entry('2', '2', 'input_delivery', { outcome: 'accepted' }, 'input'),
          entry('3', '3', 'input_resolved', { outcome: 'cancelled' }, 'input'),
        ],
        next_seq: '3',
        has_more: false,
      })
    await s.openTask('A')
    expect(s.inputs.input?.delivery_outcome).toBe('accepted')
    expect(s.inputs.input?.execution_outcome).toBe('cancelled')
    expect(s.entries).toHaveLength(3)
  })
  it('cancel retries are stable, do not locally mark stopped, and preserve continuation', async () => {
    const s = useAnalyticsStore()
    await s.openTask('A')
    vi.mocked(api.apiSubmitAnalysisInput).mockRejectedValueOnce(
      new api.AnalyticsApiError('Network', 0, 'network_error'),
    )
    await s.cancel()
    await s.cancel()
    const calls = vi.mocked(api.apiSubmitAnalysisInput).mock.calls
    expect(calls[0]![1]).toEqual(calls[1]![1])
    expect(calls[1]![1]).toMatchObject({ kind: 'cancel', body: '' })
    expect(s.session?.phase).toBe('exploring')
    expect(await s.send('Continue')).toBe(true)
  })
  it('refreshes capabilities and question state on reconnect and hides after disable', async () => {
    const s = useAnalyticsStore()
    await s.openTask('A')
    vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(session('sA', 'A', '2'), [question]))
    await s.reconnect()
    expect(s.questions[0]?.id).toBe('q')
    vi.mocked(api.apiGetFeatures).mockResolvedValue({ openspec_analytics: false, analytics_api_version: 1 })
    vi.mocked(api.apiSubmitAnalysisInput).mockRejectedValueOnce(
      new api.AnalyticsApiError('Disabled', 403, 'feature_disabled'),
    )
    await s.send('Work')
    expect(s.enabled).toBe(false)
  })
  it('ignores late authenticated responses after logout', async () => {
    const s = useAnalyticsStore()
    const d = deferred<SessionSnapshot>()
    vi.mocked(api.apiGetAnalysis).mockReturnValue(d.promise)
    const opening = s.openTask('A')
    await vi.waitFor(() => expect(api.apiGetAnalysis).toHaveBeenCalled())
    s.resetRuntimeState()
    d.resolve(snapshot())
    await opening
    expect(s.session).toBeNull()
    expect(s.enabled).toBe(false)
    expect(s.activeTaskId).toBeNull()
  })
})

it('keeps delayed history scoped to its own task', async () => {
  const store = useAnalyticsStore()
  const history = deferred<api.EntryPage>()
  vi.mocked(api.apiGetAnalysisEntries).mockImplementation(id => id === 'sA' ? history.promise : Promise.resolve({entries: [], next_seq: '0', has_more: false}))
  const a = store.openTask('A')
  await vi.waitFor(() => expect(api.apiGetAnalysisEntries).toHaveBeenCalledWith('sA', '0'))
  await store.openTask('B')
  store.draft = 'For B'
  history.resolve({entries: [entry('old', '1', 'assistant', {})], next_seq: '1', has_more: false})
  await a
  expect(store.activeTaskId).toBe('B')
  expect(store.draft).toBe('For B')
  expect(store.entries).toEqual([])
})

it('coalesces invalidations received while history is loading and recovers the new question', async () => {
  const store = useAnalyticsStore()
  await store.openTask('A')
  const history = deferred<api.EntryPage>()
  vi.mocked(api.apiGetAnalysisEntries).mockReturnValueOnce(history.promise)
  const refresh = store.refresh('sA')
  await vi.waitFor(() => expect(api.apiGetAnalysisEntries).toHaveBeenCalledTimes(2))
  vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(session('sA','A','3'),[question]))
  const invalidation = store.applyInvalidation('sA','3')
  history.resolve({entries:[],next_seq:'0',has_more:false})
  await Promise.all([refresh,invalidation])
  expect(store.revision).toBe('3')
  expect(store.questions[0]?.id).toBe('q')
})

describe.each([
  ['propose', '/openspec-propose'],
  ['update', '/openspec-update-change'],
] as const)('%s shortcut', (action, command) => {
  it('includes the draft, deduplicates retries and clears it only after acceptance', async () => {
    const store = useAnalyticsStore()
    await store.openTask('A')
    const shortcut = action === 'update' ? store.updateChange : store.propose
    const draft = '  Keep $HOME, $$ and $& literal.\nУточнить решение.\n'
    store.draft = draft
    vi.mocked(api.apiSubmitAnalysisInput).mockRejectedValueOnce(new Error('Lost reply'))
    expect(await shortcut()).toBe(false)
    const saved = vi.mocked(api.apiSubmitAnalysisInput).mock.calls[0]![1]
    expect(saved).toMatchObject({ kind: 'message', body: `${command}\n${draft}` })
    expect(store.draft).toBe(draft)
    const receipt = deferred<api.InputReceipt>()
    vi.mocked(api.apiSubmitAnalysisInput).mockReturnValueOnce(receipt.promise)
    const first = shortcut(), second = shortcut()
    expect(store.isSaving(action)).toBe(true)
    expect(store.isSaving('send')).toBe(false)
    expect(store.draft).toBe(draft)
    receipt.resolve({ input: { id: 'i' } as api.Input, entry: entry('receipt', '1', 'input', {}) })
    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(api.apiSubmitAnalysisInput).toHaveBeenCalledTimes(2)
    expect(vi.mocked(api.apiSubmitAnalysisInput).mock.calls[1]![1]).toEqual(saved)
    expect(store.draft).toBe('')
    expect(store.saving).toBe(false)
  })

  it('preserves text typed while the command is being sent', async () => {
    const store = useAnalyticsStore()
    await store.openTask('A')
    const shortcut = action === 'update' ? store.updateChange : store.propose
    store.draft = 'Use the latest decision'
    const receipt = deferred<api.InputReceipt>()
    vi.mocked(api.apiSubmitAnalysisInput).mockReturnValueOnce(receipt.promise)
    const pending = shortcut()
    store.draft = 'One more decision'
    receipt.resolve({ input: { id: 'i' } as api.Input, entry: entry('receipt', '1', 'input', {}) })
    expect(await pending).toBe(true)
    expect(vi.mocked(api.apiSubmitAnalysisInput).mock.calls[0]![1].body).toBe(`${command}\nUse the latest decision`)
    expect(store.draft).toBe('One more decision')
  })

  it.each(['', ' \n\t'])('sends the bare command when the draft is blank (%j)', async (draft) => {
    const store = useAnalyticsStore()
    await store.openTask('A')
    const shortcut = action === 'update' ? store.updateChange : store.propose
    store.draft = draft
    expect(await shortcut()).toBe(true)
    expect(vi.mocked(api.apiSubmitAnalysisInput).mock.calls[0]![1]).toMatchObject({ kind: 'message', body: command })
    expect(store.draft).toBe('')
  })
})

it('opens an externally started conversation only for the open task, including when collapsed', async () => {
  const store = useAnalyticsStore()
  vi.mocked(api.apiGetTaskAnalysis).mockResolvedValue(null)
  await store.openTask('A')
  store.collapsed = true
  await store.applyInvalidation('sB', '1', 'B')
  expect(api.apiGetAnalysis).not.toHaveBeenCalled()
  vi.mocked(api.apiGetTaskAnalysis).mockResolvedValueOnce(session())
  await store.applyInvalidation('sA', '1', 'A')
  expect(store.session?.id).toBe('sA')
  expect(store.collapsed).toBe(true)
  await store.openTask('B')
  expect(store.collapsed).toBe(false)
  await store.openTask('A')
  expect(store.collapsed).toBe(true)
})

it('rechecks the active worker on lease expiry and stops checks when the card closes', async () => {
  vi.useFakeTimers()
  const store = useAnalyticsStore()
  try {
    const proposing = { ...session(), busy: true, phase: 'proposing' }
    vi.mocked(api.apiGetAnalysis)
      .mockResolvedValueOnce({ ...snapshot(proposing), worker_lease_remaining_ms: 1000 })
      .mockResolvedValueOnce({ ...snapshot(proposing), worker_lease_remaining_ms: 0 })
      .mockResolvedValueOnce({ ...snapshot(proposing), worker_lease_remaining_ms: 60_000 })
    await store.openTask('A')
    expect(store.workerStatus).toBe('current')
    await vi.advanceTimersByTimeAsync(1000)
    expect(store.workerStatus).toBe('unclaimed')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(store.workerStatus).toBe('current')
    store.closeTask('A')
    await vi.advanceTimersByTimeAsync(65_000)
    expect(api.apiGetAnalysis).toHaveBeenCalledTimes(3)
    expect(store.workerStatus).toBe('unknown')
  } finally {
    store.resetRuntimeState()
    vi.useRealTimers()
  }
})

it('uses only activity for the current busy phase and clears it on tool completion', async () => {
  const store = useAnalyticsStore()
  const proposing = { ...session(), phase: 'proposing', busy: true }
  let seq = 1
  async function append(...rows: Entry[]) {
    const next = String(seq + rows.length - 1)
    vi.mocked(api.apiGetAnalysis).mockResolvedValue({
      ...snapshot({ ...proposing, revision: next, last_entry_seq: next }), worker_lease_remaining_ms: 60_000,
    })
    vi.mocked(api.apiGetAnalysisEntries).mockResolvedValue({ entries: rows, next_seq: next, has_more: false })
    seq += rows.length
    if (store.session) await store.refresh('sA')
    else await store.openTask('A')
  }
  await append(entry('i', '1', 'input', { id: 'i', kind: 'message', execution_outcome: null }),
    { ...entry('p', '2', 'progress', {}, 'i'), body: 'Reading a file' })
  expect(store.activity).toBe('Reading a file')
  await append(entry('w', '3', 'error', { code: 'task_image_skipped' }, 'i'))
  expect(store.activity).toBe('Reading a file')
  expect(store.pendingMessage).toBe(true)
  await append(entry('e', '4', 'progress', {}, 'i'))
  expect(store.activity).toBe('')
  await append({ ...entry('p2', '5', 'progress', {}, 'i'), body: 'Running OpenSpec' },
    entry('phase', '6', 'phase', { phase: 'publishing' }))
  expect(store.activity).toBe('')
  store.resetRuntimeState()
})

it('recovers missing history on a repeated revision and clears the refresh error', async () => {
  const store = useAnalyticsStore()
  vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot({ ...session(), last_entry_seq: '1' }))
  vi.mocked(api.apiGetAnalysisEntries)
    .mockRejectedValueOnce(new Error('Unable to load history'))
    .mockResolvedValueOnce({ entries: [entry('1', '1', 'assistant', {})], next_seq: '1', has_more: false })
  await store.openTask('A')
  expect(store.error).toBe('Unable to load history')
  await store.applyInvalidation('sA', '1', 'A')
  expect(store.error).toBeNull()
  expect(store.entries).toHaveLength(1)
  store.resetRuntimeState()
})

it('remembers collapsed tasks after reload and clears them on logout', async () => {
  const first = useAnalyticsStore()
  await first.openTask('A')
  first.collapsed = true
  setActivePinia(createPinia())
  const restored = useAnalyticsStore()
  await restored.openTask('A')
  expect(restored.collapsed).toBe(true)
  await restored.openTask('B')
  expect(restored.collapsed).toBe(false)
  restored.resetRuntimeState()
  setActivePinia(createPinia())
  const nextLogin = useAnalyticsStore()
  await nextLogin.openTask('A')
  expect(nextLogin.collapsed).toBe(false)
})

it('rechecks a completed session with a follow-up saved while the worker is offline', async () => {
  vi.useFakeTimers()
  const store = useAnalyticsStore()
  try {
    vi.mocked(api.apiGetAnalysis).mockResolvedValue({
      ...snapshot({ ...session(), phase: 'completed', busy: false }), worker_lease_remaining_ms: 0,
    })
    vi.mocked(api.apiGetAnalysisEntries).mockResolvedValueOnce({
      entries: [entry('m','1','input',{ id: 'm', kind: 'message', execution_outcome: null })],
      next_seq: '1', has_more: false,
    })
    await store.openTask('A')
    expect(store.pendingMessage).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.apiGetAnalysis).toHaveBeenCalledTimes(2)
    vi.mocked(api.apiGetAnalysisEntries).mockResolvedValueOnce({
      entries: [entry('done', '2', 'input_resolved', { outcome: 'completed' }, 'm')],
      next_seq: '2', has_more: false,
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(store.pendingMessage).toBe(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(api.apiGetAnalysis).toHaveBeenCalledTimes(3)
  } finally {
    store.resetRuntimeState()
    vi.useRealTimers()
  }
})

it('polls a pending reset with an offline worker and clears only the retired conversation', async () => {
  vi.useFakeTimers()
  const store = useAnalyticsStore()
  try {
    await store.openTask('B')
    store.draft = 'draft for B'
    await store.openTask('A')
    store.draft = 'retired draft'
    vi.mocked(api.apiResetAnalysis).mockResolvedValue({ status: 'pending', session_id: 'sA' })
    await Promise.all([store.resetAnalysis('A', 'sA'), store.resetAnalysis('A', 'sA')])
    expect(api.apiResetAnalysis).toHaveBeenCalledTimes(1)
    expect(store.resetPending).toBe(true)
    expect(await store.send('blocked')).toBe(false)
    expect(await store.start()).toBe(false)
    vi.mocked(api.apiGetTaskAnalysis).mockResolvedValueOnce(null)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(store.session).toBeNull()
    expect(store.resetPending).toBe(false)
    expect(store.draft).toBe('')
    expect(store.entries).toEqual([])
    expect(api.apiStartAnalysis).not.toHaveBeenCalled()
    await store.openTask('B')
    expect(store.draft).toBe('draft for B')
  } finally {
    store.resetRuntimeState()
    vi.useRealTimers()
  }
})

it('keeps a replacement session when a removed event, old prompt and older lookup arrive late', async () => {
  const store = useAnalyticsStore()
  await store.openTask('A')
  const oldLookup = deferred<Session | null>()
  vi.mocked(api.apiGetTaskAnalysis).mockReturnValueOnce(oldLookup.promise)
  const opening = store.openTask('A')
  const sent = deferred<api.InputReceipt>()
  vi.mocked(api.apiSubmitAnalysisInput).mockReturnValueOnce(sent.promise)
  store.draft = 'same text'
  const sending = store.send(store.draft)
  const replacement = session('new', 'A')
  vi.mocked(api.apiGetTaskAnalysis).mockResolvedValue(replacement)
  vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(replacement))
  await store.applyInvalidation('sA', '5', 'A', true)
  expect(store.session?.id).toBe('new')
  store.draft = 'same text'
  oldLookup.resolve(session())
  sent.resolve({ input: { id: 'stale' } as api.Input, entry: entry('stale', '2', 'input', {}) })
  await Promise.all([sending, opening])
  await store.applyInvalidation('sA', '6', 'A', true)
  expect(store.session?.id).toBe('new')
  expect(store.draft).toBe('same text')
  expect(store.entries).toEqual([])
  expect(await store.resetAnalysis('A', 'sA')).toBe(false)
  expect(api.apiResetAnalysis).not.toHaveBeenCalled()
})

it('reconciles a lost reset reply on reload without starting another analysis', async () => {
  const store = useAnalyticsStore()
  await store.openTask('A')
  const pending = { ...session(), reset_requested_at: '2026-11-19T18:00:00Z' }
  vi.mocked(api.apiResetAnalysis).mockRejectedValueOnce(new Error('Lost response'))
  vi.mocked(api.apiGetTaskAnalysis).mockResolvedValue(pending)
  vi.mocked(api.apiGetAnalysis).mockResolvedValue({ ...snapshot(pending), worker_lease_remaining_ms: 0 })
  try {
    await store.resetAnalysis('A', 'sA')
    expect(store.resetPending).toBe(true)
    expect(store.error).toBeNull()
    expect(store.workerStatus).toBe('unclaimed')
    store.closeTask('A')
    setActivePinia(createPinia())
    const reloaded = useAnalyticsStore()
    await reloaded.openTask('A')
    expect(reloaded.resetPending).toBe(true)
    vi.mocked(api.apiGetTaskAnalysis).mockResolvedValue(null)
    await reloaded.reconnect()
    expect(reloaded.session).toBeNull()
    expect(api.apiStartAnalysis).not.toHaveBeenCalled()
    reloaded.resetRuntimeState()
  } finally { store.resetRuntimeState() }
})

it('preserves a new Start in flight when a duplicate old removal arrives', async () => {
  const store = useAnalyticsStore()
  await store.openTask('A')
  vi.mocked(api.apiGetTaskAnalysis).mockResolvedValue(null)
  await store.applyInvalidation('sA', '4', 'A', true)
  const starting = deferred<Session>()
  vi.mocked(api.apiStartAnalysis).mockReturnValueOnce(starting.promise)
  const start = store.start()
  await store.applyInvalidation('sA', '4', 'A', true)
  const fresh = session('new', 'A')
  vi.mocked(api.apiGetAnalysis).mockResolvedValue(snapshot(fresh))
  starting.resolve(fresh)
  expect(await start).toBe(true)
  expect(store.session?.id).toBe('new')
})

it('refreshes the task association after a missing session during history refresh', async () => {
  const store = useAnalyticsStore()
  await store.openTask('A')
  store.draft = 'old draft'
  vi.mocked(api.apiGetTaskAnalysis).mockResolvedValue(null)
  vi.mocked(api.apiGetAnalysisEntries).mockRejectedValueOnce(
    new api.AnalyticsApiError('Missing session', 404, 'not_found'),
  )
  await store.refresh('sA')
  expect(store.session).toBeNull()
  expect(store.draft).toBe('')
})
