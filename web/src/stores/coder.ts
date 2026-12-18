import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch } from 'vue'
import { defineStore } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { coderError, coderIdentity, makeCoderOperation, readCoderEntry, readCoderTask, submitCoderOperation } from '@/services/http/coderApi'
import type { CoderCommand, CoderEntry, CoderPostgres, CoderPublication, CoderRun, CoderSnapshot, CoderWorker } from '@/services/http/coderApi'

type CardSession = ReturnType<typeof coderIdentity> & { controller: AbortController; collapseKey: string }

export const useCoderStore = defineStore('coder', () => {
  const taskId = ref('')
  const run = shallowRef<CoderRun | null>(null)
  const worker = shallowRef<CoderWorker>()
  const postgres = shallowRef<CoderPostgres>()
  const scopeRevision = ref(0)
  const collapsed = ref(false)
  const entries = shallowRef<CoderEntry[]>([])
  const publications = shallowRef<CoderPublication[]>([])
  const catalog = shallowRef<CoderSnapshot['catalog']>({ available: false, changes: [] })
  const suggestedChange = ref('')
  const loading = ref(false)
  const reconnecting = ref(false)
  const readError = ref('')
  const actionError = ref('')
  const saving = shallowReactive(new Set<string>())
  const publicationReadOnly = computed(() => ['finalizing', 'completed', 'ready_for_review'].includes(run.value?.phase ?? ''))
  const questionState = computed(() => {
    let state = ''
    for (const entry of entries.value) {
      if (entry.kind !== 'question' || entry.turn_id !== run.value?.turn_id) continue
      if (entry.status === 'pending') return 'pending'
      if (entry.status === 'submitted') state = 'submitted'
    }
    return state
  })
  const queuedPrompt = computed(() => {
    const current = run.value
    if (!current || publicationReadOnly.value || current.phase === 'blocked' || current.phase === 'resetting' || worker.value?.state === 'retired') return
    // Follow-up turns use the accepted input ID. Only inputs after the
    // current turn's prompt are waiting for the worker to pick them up.
    let reachedCurrent = current.turn_id === current.id
    for (const row of entries.value) {
      if (row.kind !== 'input' || row.status === 'cancelled' || row.question_id || !row.body) continue
      if (row.turn_id === current.turn_id) reachedCurrent = true
      else if (reachedCurrent) return row
    }
  })
  const retries = new Map<string, ReturnType<typeof makeCoderOperation>>()
  let lifetime: CardSession | undefined
  let reader: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let workerExpiry: ReturnType<typeof setTimeout> | undefined
  let cursor = ''
  let afterSeq = 0
  let backoff = 1_000

  function merge(page: CoderSnapshot) {
    if (run.value?.id !== page.run?.id) {
      entries.value = []
      afterSeq = 0
      retries.clear()
      actionError.value = ''
    }
    run.value = page.run
    postgres.value = page.run ? page.postgres : undefined
    clearTimeout(workerExpiry)
    worker.value = page.run && page.run.phase !== 'completed' ? page.worker : undefined
    if (worker.value?.state === 'fresh') {
      const report = worker.value
      if (report.fresh_for_ms > 0) {
        workerExpiry = setTimeout(() => {
          worker.value = { ...report, state: 'stale', fresh_for_ms: 0 }
          void refresh()
        }, report.fresh_for_ms)
      } else {
        worker.value = { ...report, state: 'stale' }
      }
    }
    catalog.value = page.catalog
    suggestedChange.value = page.suggested_change
    publications.value = page.publications
    if (page.entries.length) {
      const rows = new Map(entries.value.map(row => [row.key, row]))
      let changed = false
      for (const row of page.entries) {
        afterSeq = Math.max(afterSeq, row.seq)
        if (row.kind === 'postgres') continue
        const previous = rows.get(row.key)
        if (!previous || row.seq > previous.seq) {
          rows.set(row.key, row)
          changed = true
        }
      }
      if (changed) entries.value = [...rows.values()].sort((a, b) => a.first_seq - b.first_seq)
    }
    cursor = page.cursor
  }

  function cancelRead() {
    clearTimeout(timer)
    timer = undefined
    reader?.abort()
    reader = undefined
  }

  function closeTask(id?: string) {
    if (id && taskId.value !== id) return
    cancelRead()
    clearTimeout(workerExpiry)
    window.removeEventListener('storage', reconcileSession)
    window.removeEventListener('focus', reconcileSession)
    document.removeEventListener('visibilitychange', reconcileSession)
    lifetime?.controller.abort()
    lifetime = undefined
    scopeRevision.value++
    collapsed.value = false
    taskId.value = ''
    run.value = null
    worker.value = undefined
    postgres.value = undefined
    entries.value = []
    publications.value = []
    catalog.value = { available: false, changes: [] }
    suggestedChange.value = ''
    afterSeq = 0
    cursor = ''
    saving.clear()
    retries.clear()
    loading.value = false
    reconnecting.value = false
    readError.value = ''
    actionError.value = ''
    backoff = 1_000
  }

  function isCurrent(session: CardSession | undefined): session is CardSession {
    if (!session || session !== lifetime) return false
    const identity = coderIdentity()
    if (identity.actor === session.actor && identity.backend === session.backend && identity.login === session.login) return true
    const id = taskId.value
    closeTask()
    taskId.value = id
    readError.value = 'Your account or server changed. Reopen Coder to continue.'
    return false
  }

  function reconcileSession() { isCurrent(lifetime) }
  function setCollapsed(value: boolean) {
    const session = lifetime
    if (session && !isCurrent(session)) return
    collapsed.value = value
    if (!session) return
    try {
      if (value) sessionStorage.setItem(session.collapseKey, '1')
      else sessionStorage.removeItem(session.collapseKey)
    } catch { /* keep the current card usable when storage is unavailable */ }
  }
  const auth = useAuthStore()
  watch(() => auth.accessToken, reconcileSession)

  // Exactly one outstanding read per open card. Cancel it before an immediate
  // refresh so an old long-poll can never roll back a just-accepted operation.
  async function refresh(wait = false) {
    const session = lifetime
    if (!isCurrent(session)) return
    cancelRead()
    const request = new AbortController()
    reader = request
    try {
      const page = await readCoderTask(taskId.value, {
        run_id: run.value?.id,
        after_seq: afterSeq,
        cursor: wait && cursor ? cursor : undefined,
        wait_ms: wait && cursor ? 15_000 : undefined,
      }, { actor: session.actor, backend: session.backend, signal: request.signal })
      if (request.signal.aborted || !isCurrent(session)) return
      merge(page)
      loading.value = false
      reconnecting.value = false
      readError.value = ''
      backoff = 1_000
      timer = setTimeout(() => void refresh(!page.more), 0)
    } catch (err) {
      if (request.signal.aborted || !isCurrent(session)) return
      const { status, message } = coderError(err)
      loading.value = false
      if (status === 401 || status === 403 || status === 404) {
        const current = taskId.value
        closeTask()
        taskId.value = current
        readError.value = message
        return
      }
      readError.value = message
      reconnecting.value = true
      timer = setTimeout(() => void refresh(), backoff)
      backoff = Math.min(backoff * 2, 10_000)
    }
  }

  function openTask(id: string) {
    closeTask()
    taskId.value = id
    const identity = coderIdentity()
    if (!identity.actor) {
      readError.value = 'Sign in to view Coder.'
      return
    }
    const collapseKey = 'msgnr:coder:collapsed:' + JSON.stringify([identity.backend, identity.actor, identity.login, id])
    lifetime = { ...identity, collapseKey, controller: new AbortController() }
    try { collapsed.value = sessionStorage.getItem(collapseKey) === '1' } catch { /* default to expanded */ }
    window.addEventListener('storage', reconcileSession)
    window.addEventListener('focus', reconcileSession)
    document.addEventListener('visibilitychange', reconcileSession)
    loading.value = true
    return refresh()
  }

  async function readEntry(task: string, runId: string, key: string, request: AbortController) {
    const session = lifetime
    if (!isCurrent(session) || request.signal.aborted || taskId.value !== task || run.value?.id !== runId) return
    const abort = () => request.abort()
    session.controller.signal.addEventListener('abort', abort, { once: true })
    try {
      const result = await readCoderEntry(task, runId, key, { actor: session.actor, backend: session.backend, signal: request.signal })
      if (isCurrent(session) && !request.signal.aborted && run.value?.id === runId) return result
    } finally {
      session.controller.signal.removeEventListener('abort', abort)
    }
  }

  async function send(command: CoderCommand): Promise<boolean> {
    const session = lifetime
    if (!isCurrent(session)) return false
    const action = 'kind' in command ? command.kind : 'start'
    if (saving.has(action)) return false
    if ('run_id' in command && command.run_id !== run.value?.id) return false
    if ((publicationReadOnly.value || run.value?.phase === 'blocked') && action !== 'reset') return false
    if ('kind' in command && command.kind === 'confirm_cleanup' && (run.value?.phase !== 'resetting'
      || worker.value?.state !== 'retired' || worker.value?.pool_id !== command.pool_id || !worker.value?.can_confirm_cleanup)) return false
    const fingerprint = JSON.stringify(command)
    const operation = retries.get(fingerprint) ?? makeCoderOperation(command)
    retries.set(fingerprint, operation)
    saving.add(action)
    actionError.value = ''
    try {
      await submitCoderOperation(taskId.value, operation, { actor: session.actor, backend: session.backend, signal: session.controller.signal })
      if (!isCurrent(session)) return false
      retries.delete(fingerprint)
      await refresh()
      return isCurrent(session)
    } catch (err) {
      if (!isCurrent(session)) return false
      const failure = coderError(err)
      if (failure.status > 0 && failure.status < 500) retries.delete(fingerprint)
      actionError.value = failure.status ? failure.message : 'Request not confirmed. Retry to check delivery.'
      await refresh()
      return false
    } finally {
      if (session === lifetime) saving.delete(action)
    }
  }

  onScopeDispose(closeTask)
  return { taskId, run, worker, postgres, scopeRevision, entries, publications, catalog, suggestedChange, loading, reconnecting, questionState, queuedPrompt,
    collapsed, setCollapsed, publicationReadOnly, readError, actionError, saving, refresh, openTask, closeTask, readEntry, send }
})
