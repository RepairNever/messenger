<template>
  <section id="coder" ref="panel" aria-label="Coder" data-testid="coder-panel" class="space-y-3 border-t border-chat-border pt-4 text-app-text">
    <div class="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-chat-border bg-chat-bg py-2">
      <h2 class="text-sm font-semibold">Coder</h2>
      <span v-if="status" role="status" class="inline-flex items-center gap-2 text-xs text-app-secondaryText">
        <AnalyticSpinner v-if="busy" />{{ status }}
      </span>
      <div v-if="run" v-show="!collapsed" class="ml-auto flex flex-wrap gap-2">
        <button v-if="canPause || run.phase === 'pausing'" type="button" class="coder-button"
          :disabled="!canPause || store.saving.has('pause')" @click="pause">
          <AnalyticSpinner v-if="store.saving.has('pause')" />Pause
        </button>
        <button ref="resetButton" type="button" class="coder-button text-app-danger"
          :disabled="run.phase === 'resetting' || store.saving.has('reset')" @click="resetTarget = { runId: run.id }">
          <AnalyticSpinner v-if="store.saving.has('reset')" />Reset Coder
        </button>
      </div>
      <button type="button" :aria-expanded="!collapsed" :aria-controls="`coder-content-${taskId}`"
        class="rounded px-2 py-1 text-xs text-accent-text hover:bg-app-hover" :class="{ 'ml-auto': collapsed || !run }"
        @click="collapsed = !collapsed">{{ collapsed ? 'Expand' : 'Collapse' }}</button>
    </div>
    <div :id="`coder-content-${taskId}`" v-show="!collapsed" class="space-y-3">
      <p v-if="store.readError || store.actionError" role="alert" class="text-sm text-app-danger">
        {{ store.actionError || store.readError }}
        <button v-if="store.readError && run?.phase !== 'blocked'" type="button" class="ml-1 text-accent-text underline" @click="retryRead">{{ store.reconnecting || run ? 'Retry' : 'Reopen Coder' }}</button>
      </p>
      <template v-if="run">
        <p class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-app-secondaryText">
          <span>Change <strong class="break-all text-app-text">{{ run.change_name }}</strong></span>
          <span>Branch <code class="break-all">{{ run.branch }}</code></span>
          <span v-if="run.slot && run.phase !== 'completed'">Slot {{ run.slot }}</span>
        </p>
        <CoderPostgres :key="run.id" :report="store.postgres" :phase="run.phase" :worker-state="store.worker?.state" :reconnecting="store.reconnecting" />
        <div v-if="run.phase === 'blocked'" role="alert" aria-label="Coder blocker" class="space-y-1 text-sm text-app-danger">
          <p v-if="blockerReason" class="whitespace-pre-wrap break-words">{{ blockerReason }}</p>
          <p>Save any local work you need, then use Reset Coder to start again.</p>
        </div>
        <div v-if="store.worker?.state === 'retired'" class="space-y-2 text-sm text-app-secondaryText">
          <p v-if="run.phase === 'resetting'">This run belongs to a retired worker. An administrator must confirm cleanup before another run can start.</p>
          <p v-else>This run belongs to a retired worker. Reset Coder to begin cleanup.</p>
          <button v-if="cleanupPool" ref="cleanupButton" type="button" class="coder-button"
            :disabled="store.saving.has('confirm_cleanup')" @click="resetTarget = { runId: run.id, poolId: cleanupPool }">
            <AnalyticSpinner v-if="store.saving.has('confirm_cleanup')" />Confirm manual cleanup
          </button>
        </div>
        <CoderTimeline :key="run.id" :entries="store.entries" :run="run" :worker-online="!store.reconnecting && store.worker?.state === 'fresh'" :answer-saving="store.saving.has('answer')"
          :queued-turn="store.queuedPrompt?.turn_id" :answerable="run.phase === 'waiting' && store.worker?.state !== 'retired'" @answer="answer" />
        <form v-if="!store.publicationReadOnly && run.phase !== 'blocked' && store.worker?.state !== 'retired'" class="space-y-2" @submit.prevent="prompt">
          <label :for="'coder-prompt-' + taskId" class="block text-sm">Message to Coder</label>
          <textarea :id="'coder-prompt-' + taskId" v-model="draft" rows="2" class="coder-field"
            :disabled="run.phase === 'resetting'" @keydown.ctrl.enter.prevent="prompt" @keydown.meta.enter.prevent="prompt" />
          <button type="submit" class="coder-primary" :disabled="!canPrompt || !draft.trim() || store.saving.has('prompt')">
            <AnalyticSpinner v-if="store.saving.has('prompt')" />Send
          </button>
        </form>
        <label v-else-if="draft" class="block space-y-1 text-sm">
          <span>Unsent message</span>
          <textarea :value="draft" readonly rows="2" class="coder-field" />
        </label>
      </template>
      <form v-else-if="!store.loading && !store.readError" class="space-y-3" @submit.prevent="start">
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div class="space-y-1 text-sm">
            <label :for="'coder-change-' + taskId">Change</label>
            <select :id="'coder-change-' + taskId" class="coder-field" :value="change" :disabled="!store.catalog.available || store.saving.has('start')"
              @change="chooseChange(($event.target as HTMLSelectElement).value)">
              <option value="">Select a change</option>
              <option v-for="item in store.catalog.changes" :key="item" :value="item">{{ item }}</option>
            </select>
          </div>
          <label class="space-y-1 text-sm">
            <span>Branch name</span>
            <input class="coder-field font-mono" type="text" spellcheck="false" :value="branch"
              :disabled="store.saving.has('start')" @input="editBranch(($event.target as HTMLInputElement).value)" />
          </label>
        </div>
        <p v-if="!store.catalog.available" role="status" class="text-xs text-app-muted">{{ store.catalog.error || 'OpenSpec change list unavailable.' }}</p>
        <p v-else-if="!store.catalog.changes.length" class="text-xs text-app-muted">No active OpenSpec changes on master.</p>
        <p v-if="branch === 'master'" class="text-xs text-app-danger">Choose a review branch. Master is reserved for integration.</p>
        <button type="submit" :disabled="!canStart" class="coder-primary"><AnalyticSpinner v-if="store.saving.has('start')" />Start Coder</button>
      </form>
      <CoderPublications :publications="store.publications" />
    </div>
    <AnalyticResetDialog v-if="resetTarget" stage="coder" :task-label="taskKey" :completed-coder="run?.phase === 'completed'"
      :retired-cleanup="resetTarget.poolId ? { runId: resetTarget.runId, poolId: resetTarget.poolId } : undefined"
      @cancel="closeReset" @confirm="reset" />
  </section>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { routeLocationKey } from 'vue-router'
import { useCoderStore } from '@/stores/coder'
import { taskSlugFromPublicId } from '@/services/taskRoute'
import type { CoderEntry } from '@/services/http/coderApi'
import AnalyticSpinner from './AnalyticSpinner.vue'
import AnalyticResetDialog from './AnalyticResetDialog.vue'
import CoderPublications from './CoderPublications.vue'
import CoderPostgres from './CoderPostgres.vue'
import CoderTimeline from './CoderTimeline.vue'

const props = defineProps<{ taskId: string; taskKey: string }>()
const store = useCoderStore()
const run = computed(() => store.run)
const draft = ref('')
const change = ref('')
const branch = ref('')
const branchEdited = ref(false)
const changeEdited = ref(false)
const resetTarget = ref<{ runId: string; poolId?: string }>()
const resetButton = ref<HTMLButtonElement>()
const cleanupButton = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()
const expandedByLink = ref(false)
const collapsed = computed({
  get: () => store.collapsed && !expandedByLink.value,
  set: (value: boolean) => {
    expandedByLink.value = false
    store.setCollapsed(value)
  },
})
const route = inject(routeLocationKey, null)
watch(() => panel.value && route?.name === 'tasks-card' && route.hash === '#coder'
  && route.params.taskSlug === taskSlugFromPublicId(props.taskKey), async target => {
  expandedByLink.value = !!target
  if (target) { await nextTick(); panel.value?.scrollIntoView({ block: 'start' }) }
}, { flush: 'post' })
watch(() => props.taskId, id => { void store.openTask(id) }, { immediate: true })
onBeforeUnmount(() => store.closeTask(props.taskId))
watch([() => run.value?.id, () => store.scopeRevision], () => {
  draft.value = ''
  changeEdited.value = false
  branchEdited.value = false
  change.value = ''
  branch.value = ''
  resetTarget.value = undefined
})
function setChange(value: string) {
  change.value = value
  if (branchEdited.value) return
  const task = taskSlugFromPublicId(props.taskKey)
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const name = slug === task || slug.startsWith(task + '-') ? slug : task + '-' + (slug || 'change')
  branch.value = value ? ('feature/' + name).slice(0, 255) : ''
}
watch(() => [run.value?.id, store.catalog, store.suggestedChange] as const, () => {
  if (run.value || !store.catalog.available) return
  if (!changeEdited.value) setChange(store.catalog.changes.includes(store.suggestedChange) ? store.suggestedChange : '')
  else if (change.value && !store.catalog.changes.includes(change.value)) setChange('')
}, { immediate: true })
function chooseChange(value: string) { changeEdited.value = true; setChange(value) }
function editBranch(value: string) { branchEdited.value = true; branch.value = value }
const phases: Record<string, string> = {
  queued: 'Waiting for a slot', preparing: 'Preparing workspace', working: 'Working',
  waiting: 'Waiting for your message', pausing: 'Pausing', paused: 'Paused',
  publishing: 'Publishing branches', finalizing: 'Finalizing · Releasing slot', completed: 'Completed',
  ready_for_review: 'Ready for review', failed: 'Failed', resetting: 'Resetting',
  blocked: 'Blocked · Reset required',
}
const blockerReason = computed(() => {
  if (run.value?.phase !== 'blocked') return ''
  const entry = store.entries.find(e => e.turn_id === run.value?.turn_id && e.kind === 'error' && e.status === 'blocked')
  return entry ? [entry.title, entry.error, entry.body].filter(Boolean).join('\n') : ''
})
const executing = computed(() => ['preparing', 'working', 'publishing', 'finalizing', 'pausing', 'resetting'].includes(run.value?.phase ?? ''))
const waitingForWorker = computed(() => store.worker?.state !== 'fresh' && (executing.value || run.value?.phase === 'queued'
  || !!store.queuedPrompt || store.questionState === 'submitted'))
const cleanupPool = computed(() => run.value?.phase === 'resetting' && store.worker?.state === 'retired'
  && store.worker.can_confirm_cleanup ? store.worker.pool_id : undefined)
watch(cleanupPool, pool => {
  if (resetTarget.value?.poolId && resetTarget.value.poolId !== pool) resetTarget.value = undefined
})
const status = computed(() => {
  if (run.value?.phase === 'blocked') return phases.blocked
  if (run.value?.phase === 'completed') return phases.completed
  if (store.reconnecting) return 'Reconnecting'
  if (store.loading) return 'Loading Coder'
  if (!run.value) return ''
  if (store.worker?.state === 'retired' && run.value.phase === 'resetting') return 'Resetting · Waiting for manual cleanup'
  if (waitingForWorker.value) return executing.value ? phases[run.value.phase] + ' · Waiting for worker' : 'Waiting for worker'
  if (run.value.phase === 'waiting' && store.questionState === 'pending') return 'Waiting for your answer'
  if (run.value.phase === 'waiting' && store.questionState === 'submitted') return 'Answer queued for Kilo'
  if (store.queuedPrompt && run.value.phase !== 'resetting') return 'Prompt queued for Kilo'
  return phases[run.value.phase] || run.value.phase
})
const busy = computed(() => !store.reconnecting && (store.loading || (executing.value && !waitingForWorker.value)))
const canStart = computed(() => !run.value && store.catalog.available && store.catalog.changes.includes(change.value)
  && !!branch.value.trim() && branch.value === branch.value.trim() && branch.value !== 'master' && !store.saving.has('start'))
const canPause = computed(() => store.worker?.state !== 'retired' && !!run.value?.turn_id && (run.value.phase === 'working' || (run.value.phase === 'waiting' && !!store.questionState)))
const canPrompt = computed(() => store.worker?.state !== 'retired' && !store.queuedPrompt && (run.value?.phase === 'waiting' ? !store.questionState
  : ['paused', 'failed'].includes(run.value?.phase || '')))
function start() {
  if (canStart.value) void store.send({ change_name: change.value, branch: branch.value })
}
function pause() {
  if (run.value?.turn_id && canPause.value) void store.send({ kind: 'pause', run_id: run.value.id, turn_id: run.value.turn_id })
}
async function prompt() {
  const text = draft.value
  if (!run.value || !canPrompt.value || !text.trim()) return
  if (await store.send({ kind: 'prompt', run_id: run.value.id, body: text }) && draft.value === text) draft.value = ''
}
function answer(entry: CoderEntry, answers: string[][]) {
  if (run.value?.phase === 'waiting' && entry.question_id && entry.turn_id === run.value.turn_id && entry.status === 'pending')
    void store.send({ kind: 'answer', run_id: run.value.id, turn_id: entry.turn_id, question_id: entry.question_id, answers })
}
function closeReset() {
  const button = resetTarget.value?.poolId ? cleanupButton : resetButton
  resetTarget.value = undefined
  void nextTick(() => button.value?.focus())
}
function reset() {
  const target = resetTarget.value
  closeReset()
  if (!target || target.runId !== run.value?.id) return
  if (target.poolId) {
    if (target.poolId === cleanupPool.value) void store.send({ kind: 'confirm_cleanup', run_id: target.runId, pool_id: target.poolId })
  } else if (run.value.phase !== 'resetting') void store.send({ kind: 'reset', run_id: target.runId })
}
function retryRead() {
  if (store.reconnecting || run.value) void store.refresh()
  else void store.openTask(props.taskId)
}
</script>

<style scoped>
.coder-button { @apply inline-flex items-center gap-2 rounded border border-chat-border px-2.5 py-1.5 text-xs font-medium hover:bg-app-hover disabled:opacity-50; }
.coder-primary { @apply inline-flex items-center gap-2 rounded bg-accent px-3 py-1.5 text-sm text-app-onAccent hover:bg-accent-hover disabled:opacity-50; }
.coder-field { @apply block w-full rounded border border-chat-border bg-chat-input p-2 text-sm text-app-text; }
</style>
