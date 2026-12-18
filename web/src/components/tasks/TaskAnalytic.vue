<template>
  <section
    v-if="store.enabled"
    ref="panel"
    id="analytic"
    data-testid="analytic-panel"
    aria-label="Analytic"
    class="border-t border-chat-border pt-4 space-y-4 text-app-text"
  >
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h2 class="text-sm font-semibold">Analytic</h2>
      <AnalyticStatus v-if="collapsed" v-bind="status" />
      <button
        type="button"
        :aria-expanded="!collapsed"
        :aria-controls="`analytic-content-${taskId}`"
        class="ml-auto rounded px-2 py-1 text-xs text-accent-text hover:bg-app-hover"
        @click="collapsed = !collapsed"
      >
        {{ collapsed ? 'Expand' : 'Collapse' }}
      </button>
    </div>
    <div :id="`analytic-content-${taskId}`" v-show="!collapsed" class="space-y-4">
      <p v-if="store.error" role="alert" class="text-sm text-app-text">
        {{ store.error }}
        <button v-if="store.session" class="underline" type="button" @click="store.refresh(store.session.id)">
          Refresh
        </button>
      </p>
      <template v-if="store.session">
        <ol aria-label="Analysis conversation" class="space-y-3">
          <li
            v-for="entry in visibleEntries"
            :id="`analytic-entry-${entry.id}`"
            :key="'question' in entry ? `question-${entry.question.id}` : entry.id"
            :class="entryStyle(entry)"
            class="rounded border p-3 text-sm"
          >
            <div class="mb-1 flex items-center justify-between gap-2">
              <p class="text-xs font-medium" :class="entryLabelColor(entry)">{{ entryLabel(entry) }}</p>
              <AnalyticCopyButton v-if="entry.kind !== 'input'" :markdown="entryMarkdown(entry)" />
            </div>
            <template v-if="'question' in entry">
              <span v-for="alias in entry.aliases" :id="`analytic-entry-${alias}`" :key="alias" aria-hidden="true" />
              <AnalyticQuestion
                v-if="entry.interactive"
                :question="entry.question"
                :saving="store.saving || store.resetPending"
                :submitting="store.isSaving('answer:' + entry.question.id)"
                @answer="onAnswer"
              />
              <template v-else>
                <p v-for="(item, index) in entry.question.items" :key="index">{{ item.question }}</p>
                <p class="text-xs text-app-muted">{{ entry.question.status }}</p>
              </template>
            </template>
            <template v-else-if="entry.kind === 'summary'">
              <div class="markdown-body" v-html="renderMarkdownToHtml(summary(entry).summary)" />
              <ul v-if="summary(entry).decisions?.length" class="list-disc pl-5">
                <li v-for="(decision, index) in summary(entry).decisions" :key="index">
                  {{ decision.text }}
                  <a
                    v-for="(source, n) in decision.source_entry_ids"
                    :key="source"
                    :href="`#analytic-entry-${source}`"
                    class="text-accent-text underline"
                    >[{{ n + 1 }}]</a
                  >
                </li>
              </ul>
              <ul v-if="summary(entry).open_questions?.length" class="mt-2 list-disc pl-5">
                <li v-for="question in summary(entry).open_questions" :key="question">{{ question }}</li>
              </ul>
            </template>
            <p v-else-if="entry.kind === 'warning'" class="whitespace-pre-wrap break-words">{{ entry.body }}</p>
            <template v-else-if="entry.kind === 'error' && entryDiagnostic(entry)">
              <p class="whitespace-pre-wrap break-words">{{ entry.body }}</p>
              <p v-if="verifiedPublication(entry)" class="mt-1 font-medium">Verified on master · {{ verifiedPublication(entry) }}</p>
              <AnalyticErrorReport :session="entry.session_id" :entry="entry.id" :report="entryDiagnostic(entry)!" />
            </template>
            <template v-else>
              <div v-if="entry.body" class="markdown-body" v-html="renderMarkdownToHtml(entry.body)" />
              <p v-if="entry.kind === 'input' && input(entry)?.kind === 'start'">
                Analysis started with the task description.
              </p>
              <p v-if="entry.kind === 'input' && input(entry)?.kind === 'cancel'">
                Stop requested. Waiting for the agent to finish stopping safely.
              </p>
              <ul v-if="entry.kind === 'input' && input(entry)?.kind === 'answer'" class="space-y-1">
                <li v-for="(answer, index) in input(entry)?.answers" :key="index" class="whitespace-pre-wrap">
                  {{ answer.join(', ') }}
                </li>
              </ul>
            </template>
            <p v-if="entry.kind === 'input'" class="mt-2 text-xs text-app-muted">
              {{ deliveryLabel(entry) }} · {{ executionLabel(entry) }}
            </p>
          </li>
        </ol>
        <div v-if="store.result" class="rounded border border-chat-border p-3 text-sm space-y-1">
          <div class="flex items-start justify-between gap-2">
            <p>Published change: <strong>{{ store.result.change_name }}</strong></p>
            <AnalyticCopyButton :markdown="publicationMarkdown" />
          </div>
          <a :href="safeCommitURL" target="_blank" rel="noopener noreferrer" class="text-accent-text underline"
            >Commit {{ store.result.commit_sha.slice(0, 12) }}</a
          >
          <ul aria-label="Published files" class="text-xs text-app-muted">
            <li v-for="file in publishedFiles" :key="file.path">
              <a
                v-if="file.href"
                :href="file.href"
                target="_blank"
                rel="noopener noreferrer"
                class="block break-all text-accent-text underline"
              >{{ file.path }}</a>
              <span v-else class="break-all">{{ file.path }}</span>
            </li>
          </ul>
        </div>
      </template>
      <AnalyticStatus v-if="!collapsed" v-bind="status" />
      <form v-if="store.session" data-testid="analytic-composer" class="space-y-2" @submit.prevent="store.send(store.draft)">
        <label class="block text-sm" :for="`analytic-input-${taskId}`">Message or command</label>
        <textarea
          :id="`analytic-input-${taskId}`"
          v-model="store.draft"
          :disabled="resetLocked || store.workspaceResetRequired"
          data-testid="analytic-input"
          rows="3"
          placeholder="Ask a question, add context, or type /openspec-propose"
          class="w-full rounded border border-chat-border bg-chat-input p-3 text-sm text-app-text"
          @keydown.ctrl.enter.prevent="store.send(store.draft)"
          @keydown.meta.enter.prevent="store.send(store.draft)"
        />
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            :disabled="!store.draft.trim() || inputsLocked"
            class="inline-flex items-center gap-2 rounded bg-accent px-3 py-1.5 text-sm text-app-onAccent disabled:opacity-50"
          >
            <AnalyticSpinner v-if="store.isSaving('send')" />
            Send
          </button>
          <button
            type="button"
            data-testid="proposal-button"
            :disabled="inputsLocked"
            class="inline-flex items-center gap-2 rounded border border-chat-border px-3 py-1.5 font-mono text-sm text-accent-text hover:bg-app-hover disabled:opacity-50"
            @click="store.propose()"
          >
            <AnalyticSpinner v-if="store.isSaving('propose')" />
            /openspec-propose
          </button>
          <button
            type="button"
            data-testid="update-button"
            :disabled="inputsLocked"
            :title="store.result ? `Update and publish ${store.result.change_name}` : 'Update a published change for this task'"
            class="inline-flex items-center gap-2 rounded border border-chat-border px-3 py-1.5 font-mono text-sm text-accent-text hover:bg-app-hover disabled:opacity-50"
            @click="store.updateChange()"
          >
            <AnalyticSpinner v-if="store.isSaving('update')" />
            /openspec-update-change
          </button>
          <button
            v-if="canCancel"
            data-testid="analytic-cancel"
            type="button"
            :disabled="store.saving || store.resetPending || stopRequested"
            class="ml-auto inline-flex items-center gap-2 rounded border border-chat-border px-3 py-1.5 text-sm disabled:opacity-50"
            @click="store.cancel()"
          >
            <AnalyticSpinner v-if="store.isSaving('cancel')" />
            Stop analysis
          </button>
          <button
            ref="resetButton" type="button" data-testid="analytic-reset"
            :disabled="resetLocked"
            class="inline-flex items-center gap-2 rounded border border-chat-border px-3 py-1.5 text-sm text-app-danger disabled:opacity-50"
            @click="openReset"
          >
            <AnalyticSpinner v-if="store.isSaving('reset')" />
            Reset analytics
          </button>
        </div>
      </form>
      <div v-else-if="!store.loading && !store.starting && !store.resetPending" class="space-y-2">
        <p class="text-sm text-app-muted">
          Explore this task with the agent, then use /openspec-propose to prepare and commit an OpenSpec change.
        </p>
        <button
          type="button"
          class="rounded border border-chat-border px-3 py-1.5 text-sm"
          @click="store.start()"
        >
          Start analysis
        </button>
      </div>
    </div>
    <AnalyticResetDialog v-if="resetTarget" @cancel="closeReset" @confirm="confirmReset" />
  </section>
</template>
<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { routeLocationKey } from 'vue-router'
import { taskSlugFromPublicId } from '@/services/taskRoute'
import { useWsStore } from '@/stores/ws'
import { useAnalyticsStore } from '@/stores/analytics'
import type { Entry, Input, Question, Summary } from '@/services/http/analyticsApi'
import { renderMarkdownToHtml } from '@/utils/markdown'
import { entryDiagnostic, isTaskImageWarning } from '@/services/http/analyticsApi'
import AnalyticErrorReport from './AnalyticErrorReport.vue'
import AnalyticCopyButton from './AnalyticCopyButton.vue'
import AnalyticQuestion from './AnalyticQuestion.vue'
import AnalyticSpinner from './AnalyticSpinner.vue'
import AnalyticStatus from './AnalyticStatus.vue'
import AnalyticResetDialog from './AnalyticResetDialog.vue'
const props = defineProps<{ taskId: string; taskKey?: string }>()
const store = useAnalyticsStore()
const ws = useWsStore()
const reconnecting = computed(() => ws.state !== 'LIVE_SYNCED')
watch(
  () => props.taskId,
  (id) => void store.openTask(id),
  { immediate: true },
)
const panel = ref<HTMLElement>()
const expandedByLink = ref(false)
const collapsed = computed({
  get: () => store.collapsed && !expandedByLink.value,
  set: (value: boolean) => {
    expandedByLink.value = false
    store.collapsed = value
  },
})
const route = inject(routeLocationKey, null)
watch(
  () => panel.value && route?.name === 'tasks-card' && route.hash === '#analytic' &&
    props.taskKey && route.params.taskSlug === taskSlugFromPublicId(props.taskKey),
  async targeted => {
    expandedByLink.value = !!targeted
    if (!targeted) return
    await nextTick()
    panel.value?.scrollIntoView({ block: 'start' })
  },
  { flush: 'post' },
)
onBeforeUnmount(() => store.closeTask(props.taskId))

const resetButton = ref<HTMLButtonElement>()
const resetTarget = ref<{ taskId: string; sessionId: string } | null>(null)
const inputsLocked = computed(() => store.saving || store.resetPending || store.workspaceResetRequired)
const resetLocked = computed(() => store.resetPending || store.isSaving('reset'))
function openReset() {
  if (store.session && !resetLocked.value) {
    resetTarget.value = { taskId: props.taskId, sessionId: store.session.id }
  }
}
function closeReset() {
  resetTarget.value = null
  void nextTick(() => resetButton.value?.focus())
}
function confirmReset() {
  const target = resetTarget.value
  closeReset()
  if (target && props.taskId === target.taskId && store.session?.id === target.sessionId) {
    void store.resetAnalysis(target.taskId, target.sessionId)
  }
}
watch(() => [props.taskId, store.session?.id, store.resetPending], () => {
  if (resetTarget.value) closeReset()
})

const stopRequested = computed(() =>
  Object.values(store.inputs).some(input => input.kind === 'cancel' && !input.execution_outcome),
)
const activePhases = ['preparing', 'exploring', 'proposing', 'validating', 'publishing']
const workerBusy = computed(() =>
  !store.workspaceResetRequired && !store.resetPending && !reconnecting.value && !!store.session?.busy && activePhases.includes(store.session.phase),
)
const showSpinner = computed(() =>
  (store.loading && !store.session) ||
  (!reconnecting.value && store.workerStatus === 'current' && (workerBusy.value || store.resetPending)),
)
const statusLabel = computed(() => {
  const s = store.session
  if (store.starting) return 'Starting analysis…'
  if (store.loading && !s) return 'Loading conversation…'
  if (store.resetPending) {
    if (reconnecting.value) return 'Resetting analytics… · Reconnecting'
    return store.workerStatus === 'unclaimed' ? 'Resetting analytics… · Waiting for worker' : 'Resetting analytics…'
  }
  if (reconnecting.value) return 'Reconnecting'
  if (!s) return ''
  if (store.workspaceResetRequired) return 'Reset required · Select Reset analytics to start again'
  if (!s.busy && store.pendingMessage && !['queued', 'awaiting_input'].includes(s.phase)) {
    return store.workerStatus === 'unclaimed' ? 'Message saved · waiting for worker' : 'Message queued'
  }
  if (s.phase === 'completed') return 'Completed'
  if (s.phase === 'cancelled') return 'Cancelled'
  if (s.phase === 'failed') return 'Analysis failed'
  if (stopRequested.value) return 'Stop requested'
  if (s.phase === 'queued') {
    if (store.workerStatus === 'current') return 'Waiting for capacity'
    if (store.workerStatus === 'unclaimed') return 'Waiting for worker'
    return 'Queued'
  }
  if (s.phase === 'awaiting_input') {
    return store.questions.length && store.questions.every(q => q.status === 'submitted')
      ? 'Answer saved · awaiting delivery'
      : 'Waiting for your input'
  }
  if (s.phase === 'exploring' && !s.busy) {
    return s.readiness === true ? 'Ready for proposal' : 'Waiting for your next message'
  }
  const phases: Record<string, string> = {
    preparing: 'Preparing workspace', exploring: 'Exploring', proposing: 'Preparing proposal',
    validating: 'Validating change', publishing: 'Publishing to master',
  }
  const label = phases[s.phase] ?? s.phase
  if (workerBusy.value && store.workerStatus !== 'current') {
    if (store.workerStatus === 'unclaimed') return `Waiting for worker · last reported ${label.toLowerCase()}`
    return `Last reported · ${label}`
  }
  return label
})
const status = computed(() => ({
  label: statusLabel.value,
  spinning: showSpinner.value,
  activity: workerBusy.value && store.workerStatus === 'current' && !stopRequested.value ? store.activity : '',
}))
const canCancel = computed(
  () => !store.workspaceResetRequired && store.session && (store.session.busy || !['completed', 'cancelled'].includes(store.session.phase)),
)
type QuestionRow = {
  id: string
  kind: 'question'
  question: Question
  aliases: string[]
  interactive: boolean
}
const hiddenEntryKinds = new Set(['input_delivery', 'input_resolved', 'phase', 'progress', 'result'])
const visibleEntries = computed(() => {
  const rows: (Entry | QuestionRow)[] = []
  const questions = new Map<string, QuestionRow>()
  function includeQuestion(question: Question, entryId?: string) {
    let row = questions.get(question.id)
    if (!row) {
      row = { id: entryId ?? question.id, kind: 'question', question, aliases: [], interactive: false }
      questions.set(question.id, row)
      rows.push(row)
    } else {
      if (entryId) row.aliases.push(entryId)
      if (BigInt(question.revision) > BigInt(row.question.revision)) row.question = question
    }
    return row
  }

  for (const entry of store.entries) {
    if (entry.kind === 'question' || entry.kind === 'question_resolved') {
      includeQuestion(entry.data as Question, entry.id)
    } else if (!hiddenEntryKinds.has(entry.kind)) {
      rows.push(isTaskImageWarning(entry) ? { ...entry, kind: 'warning' } : entry)
    }
  }
  // The snapshot and history load separately. Only offer answers for a still-open question.
  for (const question of store.questions) {
    const row = includeQuestion(question)
    row.interactive = !store.workspaceResetRequired && (row.question.status === 'pending' || row.question.status === 'submitted')
  }
  return rows
})
function input(entry: Entry): Input | undefined {
  const original = entry.data as Input
  return store.inputs[original?.id] ?? (entry.kind === 'input' ? original : undefined)
}
function summary(entry: Entry) {
  return entry.data as Summary
}
const publicationCommits = computed(() => new Map(store.entries
  .filter(e => e.kind === 'result' && e.input_id)
  .map(e => [e.input_id, (e.data as { commit_sha?: string })?.commit_sha?.slice(0, 12)])))
function verifiedPublication(entry: Entry) {
  return (entry.data as { code?: string })?.code === 'publication_recovery' && publicationCommits.value.get(entry.input_id)
}
function entryMarkdown(entry: Entry | QuestionRow): string {
  if ('question' in entry) {
    return entry.question.items.map(item => {
      const choices = (item.options ?? []).map(option =>
        option.description ? `- ${option.label} — ${option.description}` : `- ${option.label}`,
      )
      return [item.question, ...choices].join('\n')
    }).join('\n\n')
  }
  if (entry.kind === 'summary') {
    const data = summary(entry)
    const sections = [data.summary]
    if (data.decisions?.length) sections.push(data.decisions.map(d => `- ${d.text}`).join('\n'))
    if (data.open_questions?.length) sections.push(data.open_questions.map(q => `- ${q}`).join('\n'))
    return sections.filter(Boolean).join('\n\n')
  }
  return entry.body
}
function entryLabel(entry: Pick<Entry, 'kind'>) {
  switch (entry.kind) {
    case 'input': return 'You'
    case 'warning': return 'Warning'
    case 'error': return 'Error'
    case 'summary': return 'Agent · Summary and decisions'
    default: return 'Agent'
  }
}
function entryLabelColor(entry: Pick<Entry, 'kind'>) {
  if (entry.kind === 'warning') return 'text-app-warning'
  if (entry.kind === 'error') return 'text-app-danger'
  if (entry.kind === 'input') return 'text-app-muted'
  return 'text-accent-text'
}
function entryStyle(entry: Pick<Entry, 'kind'>) {
  if (entry.kind === 'warning') return 'border-app-warning/50 bg-app-warning/5'
  if (entry.kind === 'error') return 'border-app-danger/50 bg-app-danger/5'
  if (entry.kind === 'input') return 'border-chat-border bg-chat-input'
  return 'border-accent/40 border-l-2 border-l-accent bg-accent/5'
}
function deliveryLabel(entry: Entry) {
  const status = input(entry)?.delivery_outcome
  return status === 'accepted' ? 'Delivered' : status ? `Delivery ${status}` : 'Saved — pending delivery'
}
function executionLabel(entry: Entry) {
  const status = input(entry)?.execution_outcome
  return status ? `Execution ${status}` : 'Execution pending'
}
function onAnswer(value: { questionId: string; revision: string; answers: string[][] }) {
  void store.answer(value.questionId, value.revision, value.answers)
}
const safeCommitURL = computed(() => {
  try {
    const url = new URL(store.result?.commit_url ?? '')
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
})
const publishedFiles = computed(() => {
  const result = store.result
  if (!result) return []
  const commit = safeCommitURL.value ? new URL(safeCommitURL.value) : undefined
  const projectPath = commit?.pathname.match(/^(.*)\/-\/commit\/[a-f0-9]+\/?$/i)?.[1]
  const base = commit && projectPath && /^[a-f0-9]+$/i.test(result.commit_sha)
    ? `${commit.origin}${projectPath}/-/blob/${result.commit_sha}/`
    : undefined
  return result.artifact_paths.map(path => {
    const segments = path.split('/')
    const relative = segments.every(segment => segment && segment !== '.' && segment !== '..')
    return { path, href: base && relative ? base + segments.map(encodeURIComponent).join('/') : undefined }
  })
})
const publicationMarkdown = computed(() => {
  const result = store.result
  if (!result) return ''
  const commit = `Commit ${result.commit_sha.slice(0, 12)}`
  const files = publishedFiles.value.map(file =>
    file.href ? `- [${file.path}](<${file.href}>)` : `- ${file.path}`,
  )
  return [
    `Published change: **${result.change_name}**`,
    safeCommitURL.value ? `[${commit}](<${safeCommitURL.value}>)` : commit,
    files.join('\n'),
  ].filter(Boolean).join('\n\n')
})
</script>
