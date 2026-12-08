<template>
  <details class="mt-2 min-w-0 text-xs">
    <summary class="cursor-pointer font-medium text-accent-text">Technical details</summary>
    <pre class="my-2 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded bg-app-bg p-2">{{ pageText ?? report.preview }}</pre>
    <div class="flex flex-wrap items-center gap-3">
      <template v-if="pageText !== null">
        <button type="button" :disabled="busy || page === 0" @click="run('view', page - 1)">Previous page</button>
        <span>Page {{ page + 1 }} of {{ pages }}</span>
        <button type="button" :disabled="busy || page + 1 >= pages" @click="run('view', page + 1)">Next page</button>
      </template>
      <button v-else-if="report.sha256" type="button" class="text-accent-text" :disabled="busy" @click="run('view', 0)">View full report</button>
      <button type="button" class="text-accent-text" :disabled="busy" @click="run('copy')">Copy report</button>
      <button v-if="report.sha256" type="button" class="text-accent-text" :disabled="busy" @click="run('download')">Download full report</button>
      <span v-if="busy" role="status">Loading report…</span>
    </div>
    <p v-if="error" role="alert" class="mt-1 text-app-danger">{{ error }}</p>
  </details>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { apiGetAnalyticReport, type AnalyticDiagnostic } from '@/services/http/analyticsApi'
import { useChatStore } from '@/stores/chat'

const props = defineProps<{ session: string; entry: string; report: AnalyticDiagnostic }>()
const chat = useChatStore()
const busy = ref(false)
const error = ref('')
const page = ref(0)
const pageText = ref<string | null>(null)
const pageSize = 32 * 1024
const pages = computed(() => Math.max(1, Math.ceil((props.report.size ?? 0) / pageSize)))
let blob: Blob | undefined
let active: AbortController | undefined
function clear() {
  active?.abort()
  blob = undefined
  busy.value = false
  page.value = 0
  pageText.value = null
  error.value = ''
}
watch(() => [props.session, props.entry, props.report.sha256], clear)
onBeforeUnmount(clear)

async function run(action: 'copy' | 'view' | 'download', index = 0) {
  if (busy.value) return
  const controller = new AbortController()
  active = controller
  busy.value = true
  error.value = ''
  try {
    const load = blob ? Promise.resolve(blob) : props.report.sha256
      ? apiGetAnalyticReport(props.session, props.entry, controller.signal)
      : Promise.resolve(new Blob([props.report.preview], { type: 'text/plain' }))
    // Safari requires the clipboard operation to start during the click.
    if (action === 'copy' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const content = load.then(report => {
        controller.signal.throwIfAborted()
        blob = report
        return report.slice(0, report.size, 'text/plain')
      })
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })])
      if (!controller.signal.aborted) chat.showToast('Report copied.')
      return
    }
    const report = await load
    if (controller.signal.aborted) return
    blob = report
    if (action === 'view') {
      const start = index * pageSize
      const bytes = new Uint8Array(await report.slice(start, start + pageSize + 3).arrayBuffer())
      // Finish a split UTF-8 character on the preceding page.
      let first = 0
      let last = Math.min(pageSize, bytes.length)
      if (start) while (first < 3 && (bytes[first] & 0xc0) === 0x80) first++
      while (last < bytes.length && (bytes[last] & 0xc0) === 0x80) last++
      const text = new TextDecoder().decode(bytes.subarray(first, last))
      if (controller.signal.aborted) return
      pageText.value = text
      page.value = index
    } else if (action === 'copy') {
      const text = await report.text()
      if (controller.signal.aborted) return
      await navigator.clipboard.writeText(text)
      if (!controller.signal.aborted) chat.showToast('Report copied.')
    } else {
      const href = URL.createObjectURL(report)
      const link = document.createElement('a')
      link.href = href
      link.download = 'analytic-' + props.entry + '.txt'
      link.click()
      setTimeout(() => URL.revokeObjectURL(href), 1000)
    }
  } catch {
    if (!controller.signal.aborted) error.value = 'Could not open or copy the report. Try again.'
  } finally {
    if (!controller.signal.aborted) busy.value = false
  }
}
</script>
