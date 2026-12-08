import { reactive } from 'vue'
import { TasksApiConflictError } from '@/services/http/tasksApi'

function comparableMarkdown(value: string): string | null {
  return value.replace(/\r\n/g, '\n').trim() || null
}

function conflictingSource(error: unknown): string | undefined {
  if (!(error instanceof TasksApiConflictError)) return
  const details: unknown = error.details
  if (!details || typeof details !== 'object' || !('latest_description' in details)) return
  const latest = details.latest_description
  if (latest === null) return ''
  if (typeof latest === 'string') return latest
}

export function createTaskDescriptionAutosave(
  source: string,
  save: (markdown: string | null, base: string) => Promise<unknown>,
) {
  const state = reactive({ markdown: source, saving: false, error: '', dirty: false, conflict: null as { saved: string } | null })
  let baseline = comparableMarkdown(source)
  let persisted = baseline
  let unacknowledged: string | null | undefined
  let editRevision = 0
  let open = true
  let debounce: ReturnType<typeof setTimeout> | undefined
  let maxWait: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1000

  function clearTimers() {
    clearTimeout(debounce)
    clearTimeout(maxWait)
    clearTimeout(retry)
    debounce = maxWait = retry = undefined
  }

  function display(markdown: string) {
    state.markdown = markdown
    if (state.conflict && comparableMarkdown(markdown) === persisted) {
      state.conflict = null
      state.dirty = false
    }
    if (!state.dirty) baseline = comparableMarkdown(markdown)
  }

  function edit(markdown: string) {
    if (!open) return
    if (state.conflict) {
      display(markdown)
      return
    }
    state.markdown = markdown
    editRevision++
    // An in-flight or unacknowledged request may already have changed the
    // server. Reconcile an undo after that request finishes.
    state.dirty = state.saving || !!state.error || comparableMarkdown(markdown) !== baseline
    if (!state.dirty) {
      clearTimers()
      return
    }
    clearTimeout(debounce)
    debounce = setTimeout(flush, 800)
    maxWait ??= setTimeout(flush, 10_000)
  }

  async function flush() {
    clearTimers()
    if (!state.dirty || state.saving || state.conflict) return
    const markdown = comparableMarkdown(state.markdown)
    if (markdown === baseline && !state.error) {
      state.dirty = false
      return
    }
    const revision = editRevision
    state.saving = true
    try {
      await save(markdown, persisted ?? '')
    } catch (error) {
      const conflicting = conflictingSource(error)
      if (conflicting !== undefined) {
        const latest = comparableMarkdown(conflicting)
        const attemptedBase = persisted
        persisted = latest
        state.error = ''
        if (latest === comparableMarkdown(state.markdown)) {
          // Another editor already saved the merged document.
          state.dirty = false
          baseline = latest
        } else if (latest !== attemptedBase && (latest === baseline || latest === unacknowledged)) {
          // The server caught up to the revision this edit was based on.
          baseline = latest
          queueMicrotask(() => { void flush() })
        } else {
          state.conflict = { saved: conflicting }
        }
        unacknowledged = undefined
        return
      }
      unacknowledged = markdown
      state.error = (error instanceof Error ? error.message : 'Failed to save description') + '. Retrying...'
      if (open) {
        retry = setTimeout(flush, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 15_000)
      }
      return
    } finally {
      state.saving = false
    }
    retryDelay = 1000
    persisted = markdown
    unacknowledged = undefined
    state.error = ''
    if (revision === editRevision) {
      // A peer may have advanced the display while this request was in flight.
      // That peer owns its edit. Only another local edit requires a second save.
      state.dirty = false
      baseline = comparableMarkdown(state.markdown)
    } else {
      baseline = markdown
      await flush()
    }
  }

  function saveCurrentVersion() {
    if (!state.conflict) return
    state.conflict = null
    baseline = persisted
    state.dirty = comparableMarkdown(state.markdown) !== baseline
    void flush()
  }

  function close() {
    open = false
    void flush()
  }

  function discard() {
    open = false
    state.dirty = false
    clearTimers()
  }

  return { state, display, edit, flush, saveCurrentVersion, close, discard }
}
