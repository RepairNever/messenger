import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { useFeaturesStore } from '@/stores/features'
import * as api from '@/services/http/analyticsApi'
import type { Entry, Input, InputRequest, Session, SessionSnapshot } from '@/services/http/analyticsApi'

type TaskState = {
  sessionId: string | null
  draft: string
  error: string | null
  refreshError: string | null
  loading: boolean
  starting: boolean
  lookupVersion: number
  resetPending: boolean
  collapsed: boolean
  savingActions: Record<string, number>
  startOperation: string | null
  retries: Record<string, InputRequest>
}
type WorkerStatus = 'current' | 'unclaimed' | 'checking' | 'unknown'
const collapseKey = 'msgnr:analytics:collapsed-tasks'
function rememberedCollapsedTasks(): Set<string> {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(collapseKey) ?? '[]')
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}
const terminalPhases = new Set(['completed', 'failed', 'cancelled'])

type Conversation = { snapshot: SessionSnapshot | null; entries: Entry[]; cursor: string }
const newer = (a: string, b: string) => BigInt(a) > BigInt(b)

export const useAnalyticsStore = defineStore('analytics', () => {
  const collapsedTasks = rememberedCollapsedTasks()
  const features = useFeaturesStore()
  const enabled = computed(() => features.analyticsEnabled === true)
  const activeTaskId = ref<string | null>(null)
  const tasks = reactive<Record<string, TaskState>>({})
  const conversations = reactive<Record<string, Conversation>>({})
  const workerStatus = ref<WorkerStatus>('unknown')
  let leaseTimer: ReturnType<typeof setTimeout> | undefined
  let epoch = 0
  const refreshing = new Map<string, { promise: Promise<void>; again: boolean }>()
  const sending = new Map<string, Promise<boolean>>()
  const retiredSessions = new Set<string>()
  function taskState(id: string): TaskState {
    tasks[id] ??= {
      sessionId: null,
      draft: '',
      error: null,
      refreshError: null,
      loading: false,
      starting: false,
      lookupVersion: 0,
      resetPending: false,
      collapsed: collapsedTasks.has(id),
      savingActions: {},
      startOperation: null,
      retries: {},
    }
    return tasks[id]!
  }
  function conversation(id: string): Conversation {
    conversations[id] ??= { snapshot: null, entries: [], cursor: '0' }
    return conversations[id]!
  }
  const active = computed(() => (activeTaskId.value ? tasks[activeTaskId.value] : undefined))
  const current = computed(() =>
    active.value?.sessionId ? conversations[active.value.sessionId] : undefined,
  )
  const session = computed(() => current.value?.snapshot?.session ?? null)
  const questions = computed(() => current.value?.snapshot?.pending_questions ?? [])
  const result = computed(() => current.value?.snapshot?.result ?? null)
  const entries = computed(() => current.value?.entries ?? [])
  const revision = computed(() => session.value?.revision ?? '0')
  const loading = computed(() => active.value?.loading ?? false)
  const starting = computed(() => active.value?.starting === true)
  const workspaceResetRequired = computed(() => current.value?.snapshot?.workspace_reset_required === true)
  const resetPending = computed(() => active.value?.resetPending === true)
  const saving = computed(() => Object.keys(active.value?.savingActions ?? {}).length > 0)
  function isSaving(action: string) {
    return (active.value?.savingActions[action] ?? 0) > 0
  }
  const collapsed = computed({
    get: () => active.value?.collapsed ?? false,
    set: (value: boolean) => {
      const id = activeTaskId.value
      if (!id || !active.value) return
      active.value.collapsed = value
      if (value) collapsedTasks.add(id)
      else collapsedTasks.delete(id)
      try { sessionStorage.setItem(collapseKey, JSON.stringify([...collapsedTasks])) } catch { /* storage unavailable */ }
    },
  })
  const error = computed(() => active.value?.error ?? active.value?.refreshError ?? null)
  const draft = computed({
    get: () => active.value?.draft ?? '',
    set: (value: string) => {
      if (active.value) active.value.draft = value
    },
  })
  const inputs = computed(() => {
    const out: Record<string, Input> = {}
    for (const entry of entries.value) {
      if (entry.kind === 'input') {
        const input = entry.data as Input
        if (input?.id) out[input.id] = { ...input }
      } else if (entry.input_id && out[entry.input_id]) {
        const outcome = (entry.data as { outcome: string }).outcome
        if (entry.kind === 'input_delivery') out[entry.input_id]!.delivery_outcome = outcome
        if (entry.kind === 'input_resolved') out[entry.input_id]!.execution_outcome = outcome
      }
    }
    return out
  })
  const pendingMessage = computed(() => {
    const failed = new Set(entries.value.filter(e => e.kind === 'error' && !api.isTaskImageWarning(e)).map(e => e.input_id))
    return Object.values(inputs.value).some(input =>
      input.kind === 'message' && !input.execution_outcome && !failed.has(input.id),
    )
  })
  const activity = computed(() => {
    const s = session.value
    if (!s?.busy || workerStatus.value !== 'current' || !current.value ||
        newer(s.last_entry_seq, current.value.cursor)) return ''
    for (let i = entries.value.length - 1; i >= 0; i--) {
      const e = entries.value[i]!
      if (api.isTaskImageWarning(e)) continue
      if (['phase', 'question', 'question_resolved', 'result', 'error'].includes(e.kind)) break
      if (e.kind === 'progress') {
        const input = e.input_id && inputs.value[e.input_id]
        return input && !input.execution_outcome ? e.body : ''
      }
    }
    return ''
  })
  function clearLeaseTimer() {
    clearTimeout(leaseTimer)
    leaseTimer = undefined
  }
  onScopeDispose(clearLeaseTimer)
  // Only the open card rechecks its worker. A lease renewal does not produce a WS event.
  function setWorkerStatus(id: string, status: WorkerStatus, refreshAfter?: number) {
    if (active.value?.sessionId !== id) return
    clearLeaseTimer()
    workerStatus.value = status
    if (refreshAfter === undefined || !enabled.value || !session.value) return
    leaseTimer = setTimeout(() => {
      if (active.value?.sessionId !== id || !enabled.value) return
      if (resetPending.value) {
        if (workerStatus.value === 'current') workerStatus.value = 'checking'
        return
      }
      if (session.value && terminalPhases.has(session.value.phase) && !pendingMessage.value) return
      if (workerStatus.value === 'current') workerStatus.value = 'checking'
      void refresh(id)
    }, refreshAfter)
  }
  // Reset is asynchronous even for a completed analysis without a worker lease.
  // Re-read the task association so a missed deletion or replacement event converges.
  watch(() => enabled.value && resetPending.value ? activeTaskId.value : null, (taskId, _, onCleanup) => {
    if (!taskId) return
    const target = taskId
    let cancelled = false
    let delay = 2000
    let timer = setTimeout(poll, delay)
    async function poll() {
      await lookupTask(target)
      if (!cancelled) {
        delay = Math.min(delay * 2, 10_000)
        timer = setTimeout(poll, delay)
      }
    }
    onCleanup(() => { cancelled = true; clearTimeout(timer) })
  })
  function mergeEntries(c: Conversation, incoming: Entry[]) {
    const byId = new Map(c.entries.map((e) => [e.id, e]))
    for (const entry of incoming) byId.set(entry.id, entry)
    c.entries = [...byId.values()].sort((a, b) =>
      BigInt(a.entry_seq) < BigInt(b.entry_seq) ? -1 : BigInt(a.entry_seq) > BigInt(b.entry_seq) ? 1 : 0,
    )
  }
  async function report(t: TaskState, failure: unknown, started: number, field: 'error' | 'refreshError' = 'error') {
    if (started !== epoch) return
    t[field] = failure instanceof Error ? failure.message : 'Analytics request failed'
    if (failure instanceof api.AnalyticsApiError && failure.code === 'feature_disabled') {
      features.analyticsEnabled = null
      await features.refresh()
    }
  }
  async function refresh(id: string): Promise<void> {
    const c = conversations[id]
    if (!c) return
    const existing = refreshing.get(id)
    if (existing) {
      existing.again = true
      return existing.promise
    }
    const started = epoch
    const work = { promise: Promise.resolve(), again: false }
    // Install the in-flight record before invoking transport so invalidations coalesce.
    refreshing.set(id, work)
    work.promise = (async () => {
      do {
        work.again = false
        try {
          const requestedAt = performance.now()
          const snap = await api.apiGetAnalysis(id)
          if (started !== epoch || conversations[id] !== c) return
          if (!c.snapshot || !newer(c.snapshot.session.revision, snap.session.revision)) {
            c.snapshot = snap
            const t = tasks[snap.session.task_id]
            if (t?.sessionId === id && snap.session.reset_requested_at) t.resetPending = true
            const lease = snap.worker_lease_remaining_ms
            if (typeof lease === 'number' && Number.isFinite(lease)) {
              const remaining = lease - (performance.now() - requestedAt)
              setWorkerStatus(id, remaining > 0 ? 'current' : 'unclaimed', remaining > 0 ? remaining : 10_000)
            } else {
              setWorkerStatus(id, 'unknown')
            }
          } else if (workerStatus.value === 'checking') {
            setWorkerStatus(id, 'unknown', 10_000)
          }
          let more = true
          while (more) {
            const after = c.cursor
            const page = await api.apiGetAnalysisEntries(id, after)
            if (started !== epoch || conversations[id] !== c) return
            mergeEntries(c, page.entries)
            if (newer(page.next_seq, c.cursor)) c.cursor = page.next_seq
            if (page.has_more && !newer(page.next_seq, after))
              throw new Error('Analytics history could not advance. Retry loading the conversation.')
            more = page.has_more
          }
          const t = tasks[snap.session.task_id]
          if (t?.sessionId === id) t.refreshError = null
        } catch (failure) {
          const owner = Object.entries(tasks).find(([, task]) => task.sessionId === id)
          if (owner && started === epoch) {
            const [taskId, t] = owner
            setWorkerStatus(id, 'unknown', 10_000)
            await report(t, failure, started, 'refreshError')
            // A removal event can be missed between lookup and fetching this page.
            if (failure instanceof api.AnalyticsApiError && failure.status === 404) {
              await lookupTask(taskId, false, id)
            }
          }
          break
        }
      } while (work.again && started === epoch)
    })().finally(() => {
      if (refreshing.get(id) === work) refreshing.delete(id)
    })
    return work.promise
  }
  function closeTask(taskId: string) {
    if (activeTaskId.value !== taskId) return
    clearLeaseTimer()
    workerStatus.value = 'unknown'
    activeTaskId.value = null
  }
  // Replacing the task state also fences pending starts, lookups, and submissions.
  // Keep the collapse preference, which belongs to the task across conversations.
  function replaceSession(taskId: string, id: string | null) {
    const old = tasks[taskId]?.sessionId
    if (old) {
      retiredSessions.add(old)
      delete conversations[old]
      refreshing.delete(old)
      for (const key of sending.keys()) if (key.startsWith(old + ':')) sending.delete(key)
    }
    if (activeTaskId.value === taskId) {
      clearLeaseTimer()
      workerStatus.value = 'unknown'
    }
    delete tasks[taskId]
    const next = taskState(taskId)
    next.sessionId = id
    if (id) conversation(id)
    return next
  }
  async function lookupTask(taskId: string, showLoading = false, missingSession?: string) {
    let t = taskState(taskId)
    let version = ++t.lookupVersion
    const started = epoch
    const current = () => started === epoch && tasks[taskId] === t && t.lookupVersion === version
    if (showLoading) t.loading = true
    try {
      if (features.analyticsEnabled === null) await features.load(true)
      if (!current() || !enabled.value) return
      const found = await api.apiGetTaskAnalysis(taskId)
      if (!current()) return
      if (found && retiredSessions.has(found.id)) return
      const id = found?.id ?? null
      if (t.sessionId !== id) {
        t = replaceSession(taskId, id)
        version = t.lookupVersion
        t.loading = showLoading
      }
      t.refreshError = null
      if (found) {
        if (found.reset_requested_at) t.resetPending = true
        if (found.id !== missingSession) await refresh(found.id)
      }
    } catch (failure) {
      if (current()) await report(t, failure, started, 'refreshError')
    } finally {
      if (current()) t.loading = false
    }
  }
  async function openTask(taskId: string) {
    if (activeTaskId.value !== taskId) {
      clearLeaseTimer()
      workerStatus.value = 'unknown'
    }
    activeTaskId.value = taskId
    taskState(taskId).error = null
    await lookupTask(taskId, true)
  }
  async function start() {
    const taskId = activeTaskId.value
    if (!taskId || !enabled.value) return false
    const t = taskState(taskId),
      started = epoch
    if (t.loading || t.starting || t.sessionId) return false
    t.lookupVersion++
    t.startOperation ??= crypto.randomUUID()
    t.starting = true
    t.loading = true
    t.error = null
    try {
      const created = await api.apiStartAnalysis(taskId, t.startOperation)
      if (started !== epoch || tasks[taskId] !== t) return false
      if (retiredSessions.has(created.id)) {
        t.startOperation = null
        await lookupTask(taskId)
        return false
      }
      const next = replaceSession(taskId, created.id)
      next.loading = true
      await refresh(created.id)
      next.loading = false
      return true
    } catch (failure) {
      if (tasks[taskId] === t) {
        await report(t, failure, started)
        if (failure instanceof api.AnalyticsApiError && ['operation_retired', 'reset_pending'].includes(failure.code)) {
          t.startOperation = null
          await lookupTask(taskId)
        }
      }
      return false
    } finally {
      if (tasks[taskId] === t && started === epoch) {
        t.loading = false
        t.starting = false
      }
    }
  }
  async function submit(
    payload: Omit<InputRequest, 'client_operation_id'>,
    action: string,
    submittedDraft?: string,
  ): Promise<boolean> {
    const t = active.value,
      id = t?.sessionId,
      started = epoch
    if (!t || !id || workspaceResetRequired.value || t.resetPending || t.savingActions.reset || (!enabled.value && payload.kind !== 'cancel')) return false
    const taskId = activeTaskId.value!
    const current = () => started === epoch && tasks[taskId] === t
    const key = JSON.stringify(payload),
      flightKey = id + ':' + key
    const inFlight = sending.get(flightKey)
    if (inFlight) return inFlight
    const req = (t.retries[key] ??= { ...payload, client_operation_id: crypto.randomUUID() })
    // Freeze user intent across failed replies and later question rebinds.
    t.retries[key] = req
    t.savingActions[action] = (t.savingActions[action] ?? 0) + 1
    t.error = null
    const promise = (async () => {
      try {
        const receipt = await api.apiSubmitAnalysisInput(id, req)
        if (!current()) return false
        delete t.retries[key]
        mergeEntries(conversation(id), [receipt.entry])
        if (submittedDraft !== undefined && t.draft === submittedDraft) t.draft = ''
        await refresh(id)
        return true
      } catch (failure) {
        if (!current()) return false
        await report(t, failure, started)
        if (failure instanceof api.AnalyticsApiError && failure.code === 'reset_pending') {
          t.resetPending = true
          await lookupTask(taskId)
        } else if (failure instanceof api.AnalyticsApiError && failure.status === 409) await refresh(id)
        return false
      } finally {
        if (current()) {
          const remaining = (t.savingActions[action] ?? 1) - 1
          if (remaining > 0) t.savingActions[action] = remaining
          else delete t.savingActions[action]
          sending.delete(flightKey)
        }
      }
    })()
    sending.set(flightKey, promise)
    return promise
  }
  function send(body: string) {
    if (!body.trim()) return Promise.resolve(false)
    return submit({ kind: 'message', body }, 'send', body)
  }
  function sendCommand(command: string, action: string) {
    const draft = active.value?.draft ?? ''
    const body = draft.trim() ? `${command}\n${draft}` : command
    return submit({ kind: 'message', body }, action, draft)
  }
  function propose() {
    return sendCommand('/openspec-propose', 'propose')
  }
  function updateChange() {
    return sendCommand('/openspec-update-change', 'update')
  }
  function answer(questionId: string, revision: string, answers: string[][]) {
    return submit({
      kind: 'answer',
      body: '',
      question_id: questionId,
      question_revision: revision,
      answers: answers.map((row) => [...row]),
    }, `answer:${questionId}`)
  }
  function cancel() {
    return submit({ kind: 'cancel', body: '' }, 'cancel')
  }
  async function resetAnalysis(taskId: string, expectedSessionId: string) {
    const t = tasks[taskId]
    if (!enabled.value || activeTaskId.value !== taskId || t?.sessionId !== expectedSessionId ||
        t.resetPending || t.savingActions.reset) return false
    t.savingActions.reset = 1
    t.error = null
    const started = epoch
    try {
      const receipt = await api.apiResetAnalysis(taskId, expectedSessionId)
      if (tasks[taskId] !== t || started !== epoch) return false
      if (receipt.session_id !== expectedSessionId) throw new Error('Unexpected analysis reset response.')
      if (receipt.status === 'pending') {
        t.resetPending = true
      } else {
        replaceSession(taskId, null)
        await lookupTask(taskId, true)
      }
      return true
    } catch (failure) {
      if (tasks[taskId] === t && started === epoch) {
        await report(t, failure, started)
        await lookupTask(taskId)
        if (t.resetPending) t.error = null
      }
      return false
    } finally {
      delete t.savingActions.reset
    }
  }
  async function applyInvalidation(id: string, nextRevision: string, taskId?: string, removed = false) {
    if (taskId && enabled.value) {
      const t = tasks[taskId]
      if (!t) return
      if (removed) {
        retiredSessions.add(id)
        if (t.sessionId === id) replaceSession(taskId, null)
      }
      if (removed || tasks[taskId]?.sessionId !== id) {
        if (activeTaskId.value === taskId) await lookupTask(taskId, true)
        return
      }
    }
    const c = conversations[id]
    if (!c) return
    const snapshot = c.snapshot?.session
    if (snapshot && !newer(nextRevision, snapshot.revision) && !newer(snapshot.last_entry_seq, c.cursor)) return
    await refresh(id)
  }
  async function reconnect() {
    await features.refresh()
    if (activeTaskId.value) await openTask(activeTaskId.value)
  }
  function resetRuntimeState() {
    collapsedTasks.clear()
    try { sessionStorage.removeItem(collapseKey) } catch { /* storage unavailable */ }
    clearLeaseTimer()
    workerStatus.value = 'unknown'
    epoch++
    features.reset()
    activeTaskId.value = null
    for (const key of Object.keys(tasks)) delete tasks[key]
    for (const key of Object.keys(conversations)) delete conversations[key]
    refreshing.clear()
    sending.clear()
    retiredSessions.clear()
  }
  return {
    enabled,
    activeTaskId,
    session,
    questions,
    result,
    entries,
    revision,
    loading,
    starting,
    collapsed,
    saving,
    isSaving,
    workerStatus,
    pendingMessage,
    activity,
    error,
    draft,
    inputs,
    refreshFeatures: features.refresh,
    openTask,
    closeTask,
    start,
    resetAnalysis,
    resetPending,
    workspaceResetRequired,
    send,
    propose,
    updateChange,
    answer,
    cancel,
    refresh,
    applyInvalidation,
    reconnect,
    resetRuntimeState,
  }
})
