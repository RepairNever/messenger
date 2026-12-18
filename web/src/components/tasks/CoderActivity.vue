<template>
  <article class="space-y-1 rounded border px-3 py-2 text-sm" :class="frame" :data-entry="entry.key">
    <template v-if="entry.kind === 'tool'">
      <button type="button" class="flex w-full flex-wrap items-baseline gap-x-2 gap-y-1 text-left"
        :aria-expanded="expanded" @click="expanded = !expanded">
        <span class="text-xs text-app-muted" aria-hidden="true">{{ expanded ? '▾' : '▸' }}</span>
        <span class="font-mono font-medium">{{ entry.tool || entry.title || 'Tool' }}</span>
        <span v-if="target" class="min-w-0 break-all font-mono text-xs">{{ target }}</span>
        <span v-if="directory" class="break-all text-xs text-app-secondaryText">{{ shellTool && !shellDatabase ? 'requested directory' : 'in' }} {{ directory }}</span>
        <span v-if="shellDatabaseLabel" class="break-words text-xs font-medium text-app-secondaryText">{{ shellDatabaseLabel }}</span>
        <span class="ml-auto text-xs text-app-muted">
          <time v-if="entry.started_at" :datetime="entry.started_at" :title="new Date(entry.started_at).toLocaleString()">{{ new Date(entry.started_at).toLocaleTimeString() }}</time><template v-if="entry.started_at"> · </template>
          {{ displayStatus }}<template v-if="duration"> · {{ duration }}</template>
        </span>
      </button>
      <p v-if="entry.error && !expanded" class="line-clamp-2 whitespace-pre-wrap break-words text-app-danger">{{ entry.error }}</p>
      <dl v-if="expanded" class="space-y-2 border-t border-chat-border pt-2 text-xs">
        <div v-if="details.input !== undefined && details.input !== null"><dt>Arguments</dt><dd><pre class="payload">{{ formattedInput }}</pre></dd></div>
        <div v-if="details.body"><dt>Details</dt><dd><pre class="payload">{{ details.body }}</pre></dd></div>
        <div v-if="details.output"><dt>Output</dt><dd><pre class="payload">{{ details.output }}</pre></dd></div>
        <div v-if="details.error" class="text-app-danger"><dt>Error</dt><dd><pre class="payload">{{ details.error }}</pre></dd></div>
        <div v-if="details.truncated" class="text-app-muted">Output truncated by Kilo.</div>
      </dl>
      <p v-if="detailError" role="alert" class="text-xs text-app-danger">
        {{ detailError }} <button type="button" class="underline" @click="retryDetails?.()">Retry details</button>
      </p>
      <p v-if="loadingDetails && !fullEntry" role="status" class="flex items-center gap-2 text-xs text-app-muted"><AnalyticSpinner />Loading tool details</p>
    </template>
    <template v-else-if="entry.kind === 'question'">
      <p class="text-xs font-medium text-accent-text">Agent question</p>
      <AnalyticQuestion v-if="question && !answers?.length" :question="question" :read-only="!canAnswer" :saving="answerSaving"
        :submitting="answerSaving" @answer="value => emit('answer', entry, value.answers)" />
      <template v-else>
        <p v-for="(item, index) in entry.questions" :key="index">{{ item.question }}</p>
        <p v-if="!entry.questions?.length">{{ entry.body || entry.title }}</p>
        <p v-if="entry.status" class="text-xs text-app-muted">{{ entry.status }}</p>
      </template>
      <div v-if="answers?.length" class="border-l-2 border-chat-border pl-2">
        <span class="text-xs text-app-muted">You</span>
        <p v-for="(row, i) in answers" :key="i" class="whitespace-pre-wrap">{{ row.join(', ') }}</p>
      </div>
    </template>
    <template v-else>
      <div class="flex items-baseline justify-between gap-2">
        <span class="text-xs font-medium" :class="entry.kind === 'assistant' ? 'text-accent-text' : 'text-app-muted'">{{ label }}</span>
        <AnalyticCopyButton v-if="entry.kind === 'assistant' && entry.body" :markdown="entry.body" />
      </div>
      <div v-if="entry.body && (entry.kind === 'assistant' || entry.kind === 'input')" class="markdown-body" v-html="renderMarkdownToHtml(entry.body)" />
      <p v-else-if="detailText" class="whitespace-pre-wrap break-words">{{ detailText }}</p>
      <template v-if="entry.kind === 'input'">
        <p v-for="(row, i) in entry.answers" :key="i" class="whitespace-pre-wrap">{{ row.join(', ') }}</p>
        <p v-if="entry.status === 'cancelled'" class="text-xs text-app-muted">Cancelled</p>
      </template>
      <p v-if="entry.status && entry.kind !== 'input'" class="text-xs text-app-muted">{{ displayStatus }}</p>
    </template>
  </article>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { renderMarkdownToHtml } from '@/utils/markdown'
import { coderError, type CoderEntry } from '@/services/http/coderApi'
import { useCoderStore } from '@/stores/coder'
import AnalyticQuestion from './AnalyticQuestion.vue'
import AnalyticCopyButton from './AnalyticCopyButton.vue'
import AnalyticSpinner from './AnalyticSpinner.vue'

const props = defineProps<{
  entry: CoderEntry; taskId: string; runId: string; now?: number; live: boolean; canAnswer: boolean; answerSaving: boolean; answers?: string[][]
}>()
const emit = defineEmits<{ answer: [entry: CoderEntry, answers: string[][]] }>()
const store = useCoderStore()
const detailText = computed(() => props.entry.body || props.entry.error || (props.entry.kind === 'error' ? props.entry.title : ''))
const expanded = ref(false)
const fullEntry = shallowRef<CoderEntry>()
const details = computed(() => props.entry.details_deferred && fullEntry.value ? fullEntry.value : props.entry)
const detailError = ref('')
const loadingDetails = ref(false)
const retryDetails = shallowRef<() => void>()
watch(() => expanded.value && !!props.entry.details_deferred, (deferred, _, cleanup) => {
  fullEntry.value = undefined
  detailError.value = ''
  loadingDetails.value = false
  retryDetails.value = undefined
  if (!deferred) return

  const request = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // Fetch one revision at a time. Streaming tools may advance again during a
  // download. Coalesce their revisions and keep displaying the latest result.
  function schedule() {
    if (loadingDetails.value || timer || (fullEntry.value?.seq ?? 0) >= props.entry.seq) return
    timer = setTimeout(() => { timer = undefined; void read() }, 300)
  }
  async function read() {
    if (loadingDetails.value) return
    loadingDetails.value = true
    detailError.value = ''
    try {
      const value = await store.readEntry(props.taskId, props.runId, props.entry.key, request)
      if (value && !request.signal.aborted && value.key === props.entry.key) fullEntry.value = value
    } catch (err) {
      if (!request.signal.aborted) detailError.value = coderError(err).message
    } finally {
      if (!request.signal.aborted) {
        loadingDetails.value = false
        if (!detailError.value) schedule()
      }
    }
  }
  retryDetails.value = read
  const stop = watch(() => props.entry.seq, schedule)
  cleanup(() => { stop(); clearTimeout(timer); request.abort() })
  void read()
})
const fields = computed(() => props.entry.input && typeof props.entry.input === 'object'
  ? props.entry.input as Record<string, unknown> : {})
function textField(...keys: string[]) {
  for (const key of keys) {
    const value = fields.value[key]
    if (typeof value === 'string' && value) return value
    if (Array.isArray(value) && value.length && value.every(v => typeof v === 'string')) return value.join(' ')
  }
  return ''
}
function slotPath(path: string) {
  return path.replace(/^\/workspace\/sessions\/[A-Z]+\//, '')
}
const shellDatabase = computed(() => props.entry.shell_database ?? details.value.shell_database)
const shellTool = computed(() => ['bash', 'shell', 'powershell', 'execute_command', 'run_command'].includes(props.entry.tool ?? ''))
const directory = computed(() => shellDatabase.value?.workdir || slotPath(textField('workdir', 'cwd', 'working_directory')))
const shellDatabaseLabel = computed(() => {
  const selection = shellDatabase.value
  if (selection?.state === 'selected' && selection.database) return 'Database ' + selection.database
  if (selection?.state === 'slot_root') return 'No database · slot root'
  if (selection?.state === 'unconfigured') return 'No database · no build profile'
  if (selection?.state === 'outside') return 'No database · outside the slot'
  if (!shellTool.value) return ''
  return props.live && props.entry.status === 'pending' ? 'Awaiting database selection' : 'Database selection unreported'
})
const target = computed(() => textField('command', 'cmd') || slotPath(textField('filePath', 'path', 'file_path', 'pattern'))
  || (props.entry.tool !== props.entry.title && props.entry.title) || '')
const formattedInput = computed(() => typeof details.value.input === 'string' ? details.value.input : JSON.stringify(details.value.input, null, 2))
const unfinished = computed(() => !props.entry.finished_at && (props.entry.status === 'running' || props.entry.status === 'pending'))
const displayStatus = computed(() => unfinished.value && !props.live ? 'Last reported ' + props.entry.status : props.entry.status)
const duration = computed(() => {
  const start = Date.parse(props.entry.started_at ?? '')
  const end = props.entry.finished_at ? Date.parse(props.entry.finished_at) : unfinished.value ? props.now : undefined
  if (end === undefined || !Number.isFinite(start) || !Number.isFinite(end) || (unfinished.value && end < start)) return ''
  const elapsed = Math.max(0, end - start)
  return elapsed < 1000 && !unfinished.value ? Math.round(elapsed) + ' ms' : Math.floor(elapsed / 1000) + 's'
})
const question = computed(() => props.entry.question_id && props.entry.questions?.length ? {
  id: props.entry.question_id,
  revision: String(props.entry.seq),
  status: props.entry.status || 'pending',
  items: props.entry.questions.map(item => ({
    question: item.question, header: item.header || item.question, multiple: item.multiple === true,
    options: (item.options ?? []).map(option => ({ label: option.label, description: option.description ?? '' })),
    allow_custom: item.custom ?? item.allow_custom ?? true,
  })),
} : undefined)
const label = computed(() => {
  if (props.entry.kind === 'assistant') return 'Agent'
  if (props.entry.kind === 'input') return 'You'
  if (props.entry.kind === 'error') return 'Error'
  return props.entry.title || props.entry.kind
})
const frame = computed(() => {
  if (props.entry.kind === 'error' || props.entry.error) return 'border-app-danger/50 bg-app-danger/5'
  if (props.entry.kind === 'assistant' || props.entry.kind === 'question') return 'border-accent/40 border-l-2 border-l-accent bg-accent/5'
  return 'border-chat-border bg-chat-input'
})
</script>

<style scoped>
.payload { @apply mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded bg-app-secondary p-2 font-mono; }
</style>
