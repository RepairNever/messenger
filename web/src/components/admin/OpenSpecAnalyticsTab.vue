<template>
  <div class="mx-auto max-w-6xl space-y-6 text-sm text-app-text">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-lg font-semibold">OpenSpec Analytics</h2>
        <p v-if="snapshot" class="mt-1 text-app-secondaryText">
          Worker <strong>{{ reportState }}</strong> ·
          <template v-if="snapshot.worker.received_at">Last report <time :datetime="snapshot.worker.received_at">{{ date(snapshot.worker.received_at) }}</time></template>
          <template v-else>Last report unknown</template>
        </p>
      </div>
      <button type="button" class="dlg-btn dlg-btn-ghost" :disabled="loading" @click="refresh()">Refresh</button>
    </header>
    <p v-if="loadError" role="alert" class="text-app-danger">{{ loadError }}</p>
    <p v-if="operations.notice" role="status" class="text-app-secondaryText">{{ operations.notice }}</p>
    <div v-for="intent in retries" :key="intent.request.operation_id" class="box flex flex-wrap items-center justify-between gap-2" role="alert">
      <span>Receipt unknown for {{ intent.request.kind }} on {{ intent.label }}.</span>
      <button type="button" class="dlg-btn dlg-btn-ghost" @click="operations.submit(intent)">Retry request</button>
    </div>
    <p v-if="!snapshot && loading" role="status">Loading analytics…</p>
    <template v-if="snapshot">
      <section aria-label="Slots">
        <h3 class="section-heading">Slots</h3>
        <template v-if="pool">
          <dl class="my-3 grid grid-cols-2 gap-2 md:grid-cols-5">
            <div v-for="(value, label) in counts" :key="label" class="rounded border border-app-divider p-3">
              <dt class="text-xs text-app-muted">{{ label }}</dt><dd class="mt-1 text-lg font-semibold tabular-nums">{{ value }}</dd>
            </div>
          </dl>
          <div class="space-y-2">
            <article v-for="s in pool.slots" :key="s.slot" :aria-label="'Slot ' + s.slot" class="box space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h4 class="font-semibold">Slot {{ s.slot }}</h4>
                  <span class="font-medium">{{ stateLabels[s.state] }}</span>
                  <span v-if="s.draining" class="text-accent-text">Draining</span>
                  <span v-if="!s.in_capacity" class="text-app-muted">Outside configured capacity</span>
                </div>
                <button type="button" class="dlg-btn dlg-btn-ghost" :disabled="!canControlSlot(s)" @click="controlSlot(s)">{{ s.draining ? 'Enable' : 'Drain' }}</button>
              </div>
              <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-app-secondaryText">
                <span>Generation {{ s.generation }}</span>
                <span>Time in state <time v-if="s.state_since" :datetime="s.state_since" :title="date(s.state_since)">{{ elapsed(s.state_since) }}</time><template v-else>unknown</template></span>
                <span v-if="s.phase">Phase · {{ words(s.phase) }}</span>
                <span v-if="s.action">Action · {{ words(s.action) }}</span>
                <span v-if="s.sync">{{ words(s.sync.stage) }} · {{ s.sync.completed }} / {{ s.sync.total }} repositories</span>
                <span v-if="s.error_code" class="text-app-danger">Last error · {{ words(s.error_code) }}</span>
              </div>
              <p v-if="s.stage === 'coder'" class="text-xs">
                Coder · <RouterLink v-if="s.task_public_id" :to="taskLink(s.task_public_id, '#coder')" class="text-accent-text underline">{{ s.task_public_id }}</RouterLink>
                <span v-else class="break-all">{{ s.analysis_id }}</span>
              </p>
              <AnalyticsAnalysisRow v-else-if="s.analysis_id && analyses.has(s.analysis_id)" v-bind="row(analyses.get(s.analysis_id)!)" :show-phase="s.phase !== analyses.get(s.analysis_id)!.phase" @reset="confirmReset" @stop="stop" />
              <p v-else-if="s.analysis_id" class="break-all text-xs text-app-muted">Analysis {{ s.analysis_id }} · Task details unavailable</p>
              <p v-if="slotResets.get(s.slot)" class="text-xs">{{ resetProgress(slotResets.get(s.slot)!) }}</p>
            </article>
          </div>
        </template>
        <p v-else class="empty">Capacity and slot status are unknown until the worker reports.</p>
      </section>

      <section aria-label="Queue">
        <h3 class="section-heading">Queue</h3>
        <ol v-if="pool?.queue.length" class="space-y-2">
          <li v-for="(q, index) in pool.queue" :key="q.analysis_id" class="box space-y-2">
            <p class="text-xs text-app-secondaryText">
              #{{ index + 1 }} · {{ queueReason(q) }}
              · Time queued <time v-if="q.enqueued_at" :datetime="q.enqueued_at" :title="date(q.enqueued_at)">{{ elapsed(q.enqueued_at) }}</time><template v-else>unknown</template>
            </p>
            <p v-if="q.stage === 'coder'" class="text-xs">
              Coder · <RouterLink v-if="q.task_public_id" :to="taskLink(q.task_public_id, '#coder')" class="text-accent-text underline">{{ q.task_public_id }}</RouterLink>
              <span v-else class="break-all">{{ q.analysis_id }}</span>
            </p>
            <AnalyticsAnalysisRow v-else-if="analyses.has(q.analysis_id)" v-bind="row(analyses.get(q.analysis_id)!)" @reset="confirmReset" @stop="stop" />
            <p v-else class="break-all text-app-muted">Analysis {{ q.analysis_id }} · Task details unavailable</p>
          </li>
        </ol>
        <p v-else class="empty">{{ pool ? 'Queue is empty.' : 'Queue status unknown.' }}</p>
      </section>

      <section v-if="unassigned.length" aria-label="Unassigned analyses">
        <h3 class="section-heading">Unassigned analyses</h3>
        <ul class="space-y-2"><li v-for="a in unassigned" :key="a.analysis_id" class="box">
          <AnalyticsAnalysisRow v-bind="row(a)" @reset="confirmReset" @stop="stop" />
        </li></ul>
      </section>

      <section v-if="otherResets.length" aria-label="Reset progress">
        <h3 class="section-heading">Reset progress</h3>
        <ul class="space-y-2"><li v-for="r in otherResets" :key="r.analysis_id" class="box">
          <RouterLink v-if="analyses.has(r.analysis_id)" class="font-medium text-accent-text hover:underline" :to="taskLink(analyses.get(r.analysis_id)!.task_key)">
            {{ analyses.get(r.analysis_id)!.task_key }} {{ analyses.get(r.analysis_id)!.caption }}
          </RouterLink>
          <span v-else class="break-all">Analysis {{ r.analysis_id }}</span>
          <p class="mt-1 text-xs text-app-secondaryText">
            <template v-if="r.slot">Slot {{ r.slot }} · Generation {{ r.generation ?? 'unknown' }} · </template>{{ resetProgress(r) }}
          </p>
        </li></ul>
      </section>

      <section aria-label="Recent activity">
        <h3 class="section-heading">Recent activity</h3>
        <ul v-if="activity.length" class="divide-y divide-app-divider rounded border border-app-divider">
          <li v-for="a in activity" :key="a.operation_id" class="space-y-1 p-3">
            <div class="flex flex-wrap items-baseline gap-x-2">
              <strong>{{ words(a.kind) }}</strong>
              <template v-if="'slot' in a">Slot {{ a.slot }} · Generation {{ a.generation }}</template>
              <RouterLink v-else-if="a.task_key" class="break-words text-accent-text hover:underline" :to="taskLink(a.task_key)">{{ a.task_key }} {{ a.caption }}</RouterLink>
              <span v-else class="break-all">{{ a.task_id }}</span>
              <strong class="ml-auto">{{ words(a.status) }}</strong>
            </div>
            <p class="text-xs text-app-secondaryText">
              {{ a.requester_name || a.requested_by }} · Requested <time :datetime="a.requested_at">{{ date(a.requested_at) }}</time>
              <template v-if="a.acknowledged_at"> · Acknowledged <time :datetime="a.acknowledged_at">{{ date(a.acknowledged_at) }}</time></template>
              <template v-if="a.completed_at"> · Finished <time :datetime="a.completed_at">{{ date(a.completed_at) }}</time></template>
              <template v-if="a.outcome"> · Outcome {{ words(a.outcome) }}</template>
            </p>
          </li>
        </ul>
        <p v-else class="empty">No admin actions recorded.</p>
      </section>
    </template>
    <AnalyticResetDialog v-if="confirmation" :task-label="confirmation.label" @cancel="dismissReset" @confirm="submitReset" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { generateId } from '@/services/id'
import { taskSlugFromPublicId } from '@/services/taskRoute'
import { useAdminAnalyticsStore, type AdminAnalyticsIntent } from '@/stores/adminAnalytics'
import { useWsStore } from '@/stores/ws'
import { AdminApiError, adminGetAnalytics } from '@/services/http/adminApi'
import type { AnalyticsAdminSnapshot, AnalyticsAnalysis, AnalyticsPoolReset, AnalyticsPoolSlot } from '@/services/http/adminApi'
import AnalyticResetDialog from '@/components/tasks/AnalyticResetDialog.vue'
import AnalyticsAnalysisRow from './AnalyticsAnalysisRow.vue'

const ws = useWsStore()
const operations = useAdminAnalyticsStore()
operations.currentScope()
let snapshotScope = operations.scope
const snapshot = shallowRef<AnalyticsAdminSnapshot>()
const pool = computed(() => snapshot.value?.pool)
const freshUntil = ref(0)
const observedAt = ref(performance.now())
const maxReportAge = 15_000
const loading = ref(false)
const loadError = ref('')
const online = ref(navigator.onLine)
const reportState = computed(() => snapshot.value?.worker.state === 'fresh' &&
  (loadError.value || !online.value || observedAt.value >= freshUntil.value)
  ? 'stale (last known)' : snapshot.value?.worker.state)
const words = (v: string) => v.replace(/_/g, ' ')
const date = (v: string) => new Date(v).toLocaleString()
const taskLink = (key: string, hash = '#analytic') => ({ name: 'tasks-card', params: { taskSlug: taskSlugFromPublicId(key) }, hash })
const stateLabels = { free: 'Free', busy: 'Working', preparing: 'Preparing', waiting_user: 'Waiting for user', releasing: 'Releasing',
  recovering: 'Recovering', resetting: 'Resetting', quarantined: 'Quarantined' }

function queueReason(q: NonNullable<AnalyticsAdminSnapshot['pool']>['queue'][number]) {
  const required = q.affinity_slot ? 'Required slot ' + q.affinity_slot : 'Required slot'
  const reasons: Record<string, string> = {
    ready: 'Ready for assignment',
    earlier_eligible: 'An earlier eligible analysis is ahead',
    no_capacity: 'No available slots',
    all_drained: 'All slots are drained',
    quarantined: 'Available slots are quarantined',
    affinity_out_of_capacity: required + ' is outside configured capacity',
    affinity_drained: required + ' is drained',
    affinity_quarantined: required + ' is quarantined',
    affinity_busy: required + ' is busy',
  }
  const reason = reasons[q.reason] ?? words(q.reason)
  return q.affinity_slot && !q.reason.startsWith('affinity_') ? reason + ' · ' + required : reason
}

function elapsed(since: string) {
  const end = Date.parse(snapshot.value?.worker.received_at ?? '')
  const seconds = Math.floor((end - Date.parse(since)) / 1000)
  if (!Number.isFinite(seconds) || seconds < 0) return 'unknown'
  if (seconds < 60) return seconds + 's'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm'
  return Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm'
}
const counts = computed(() => ({
  'Configured capacity': pool.value?.capacity,
  Available: pool.value?.available,
  Active: pool.value?.slots.filter(s => ['busy', 'preparing', 'releasing', 'recovering', 'resetting'].includes(s.state)).length,
  'Waiting for user': pool.value?.slots.filter(s => s.state === 'waiting_user').length,
  Queued: pool.value?.queue.length,
}))
const analyses = computed(() => new Map(snapshot.value?.analyses.map(a => [a.analysis_id, a])))
const unassigned = computed(() => {
  const assigned = new Set([...pool.value?.slots.map(s => s.analysis_id) ?? [], ...pool.value?.queue.map(q => q.analysis_id) ?? []])
  return snapshot.value?.analyses.filter(a => !assigned.has(a.analysis_id)) ?? []
})
const slotResets = computed(() => {
  const slots = new Map(pool.value?.slots.map(s => [s.slot, s]))
  const result = new Map<string, AnalyticsPoolReset>()
  for (const r of pool.value?.resets ?? []) {
    const s = r.slot && slots.get(r.slot)
    if (s && s.analysis_id === r.analysis_id && s.generation === r.generation) result.set(s.slot, r)
  }
  return result
})
const otherResets = computed(() => pool.value?.resets.filter(r => !r.slot || slotResets.value.get(r.slot) !== r) ?? [])
function resetProgress(r: AnalyticsPoolReset) {
  return 'Reset · ' + words(r.step) + (r.blocker_code ? ' · Blocked: ' + words(r.blocker_code) : '')
}

let expiryTimer: ReturnType<typeof setTimeout>
function recordFreshness(worker: AnalyticsAdminSnapshot['worker'], startedAt: number) {
  const previous = snapshot.value?.worker
  const sameReport = previous && worker.pool_id === previous.pool_id && worker.received_at === previous.received_at
  const remaining = worker.state === 'fresh' ? Math.min(worker.fresh_for_ms ?? maxReportAge, maxReportAge) : 0
  const deadline = startedAt + remaining
  // Re-reading a heartbeat cannot extend it, even with an older Msgnr API.
  freshUntil.value = sameReport ? Math.min(freshUntil.value, deadline) : deadline
  observedAt.value = performance.now()
  clearTimeout(expiryTimer)
  const delay = freshUntil.value - observedAt.value
  if (delay > 0) {
    expiryTimer = setTimeout(() => { observedAt.value = Math.max(performance.now(), freshUntil.value) }, Math.ceil(delay))
  }
}

let requestVersion = 0
let alive = true
async function refresh(force = false) {
  if (!alive || (loading.value && !force)) return
  const scope = operations.currentScope()
  const version = ++requestVersion
  const operationsVersion = operations.refreshVersion
  const startedAt = performance.now()
  loading.value = true
  try {
    const data = await adminGetAnalytics()
    if (scope !== operations.currentScope() || version !== requestVersion || !alive) return
    recordFreshness(data.worker, startedAt)
    snapshotScope = scope
    snapshot.value = data
    operations.reconcile(data.activity, operationsVersion)
    loadError.value = ''
  } catch (err) {
    if (scope !== operations.currentScope() || version !== requestVersion || !alive) return
    loadError.value = 'Could not refresh analytics. Displaying the last known report when available.'
    if (err instanceof AdminApiError && err.status === 403) operations.denied = true
  } finally {
    if (version === requestVersion) loading.value = false
  }
}
function refreshVisible() {
  observedAt.value = performance.now()
  if (document.visibilityState !== 'hidden') void refresh()
}
function reconnected() { online.value = true; refreshVisible() }
function disconnected() { online.value = false }
watch(() => ws.state, state => { if (state === 'LIVE_SYNCED') refreshVisible() })
let timer: ReturnType<typeof setInterval>
onMounted(() => {
  refreshVisible()
  timer = setInterval(refreshVisible, 5000)
  window.addEventListener('online', reconnected)
  window.addEventListener('offline', disconnected)
  document.addEventListener('visibilitychange', refreshVisible)
})
onBeforeUnmount(() => {
  alive = false
  clearInterval(timer)
  clearTimeout(expiryTimer)
  window.removeEventListener('online', reconnected)
  window.removeEventListener('offline', disconnected)
  document.removeEventListener('visibilitychange', refreshVisible)
})

const confirmation = shallowRef<AdminAnalyticsIntent>()
let opener: HTMLButtonElement | undefined
watch(() => operations.scope, () => {
  snapshot.value = undefined
  confirmation.value = undefined
  void refresh(true)
})
watch(() => operations.refreshVersion, () => { void refresh(true) })
const submissions = computed(() => [...operations.submissions.values()])
const retries = computed(() => submissions.value.filter(s => s.state === 'uncertain').map(s => s.intent))
const activity = computed(() => [
  ...submissions.value.flatMap(s => s.receipt ? [s.receipt] : []),
  ...snapshot.value?.activity ?? [],
])
const accepted = computed(() => activity.value.filter(a => a.status === 'pending' || a.status === 'acknowledged'))
const pending = computed(() => [
  ...accepted.value,
  ...submissions.value.filter(s => !s.receipt).map(s => s.intent.request),
])
const stops = computed(() => new Set(pending.value.flatMap(a => a.kind === 'stop' ? [a.analysis_id] : [])))
const resets = computed(() => new Set(pending.value.flatMap(a => a.kind === 'reset' ? [a.analysis_id] : [])))
const blockedSlots = computed(() => {
  const result = new Set<string>()
  const settled = activity.value.filter(a => ['applied', 'stale_generation', 'stale_revision'].includes(a.outcome ?? ''))
  for (const a of [...pending.value, ...settled]) {
    if (!('slot' in a) || a.pool_id !== snapshot.value?.worker.pool_id) continue
    const key = a.slot + '/' + a.generation
    result.add('outcome' in a && a.outcome === 'stale_generation' ? key : key + '/' + a.control_revision)
  }
  return result
})
const acceptedStops = computed(() => new Set(accepted.value.flatMap(a => a.kind === 'stop' ? [a.analysis_id] : [])))
const acceptedResets = computed(() => new Set(accepted.value.flatMap(a => a.kind === 'reset' ? [a.analysis_id] : [])))
function row(a: AnalyticsAnalysis) {
  const resetting = !!a.reset_requested_at || acceptedResets.value.has(a.analysis_id)
  const resetRequired = pool.value?.slots.some(slot =>
    slot.analysis_id === a.analysis_id && slot.error_code === 'workspace_reset_required',
  )
  return { analysis: a, stopping: acceptedStops.value.has(a.analysis_id), resetting,
    waitingForWorker: resetting && reportState.value !== 'fresh',
    stopLocked: !operations.actor || !!resetRequired || stops.value.has(a.analysis_id), resetLocked: !operations.actor || resetting || resets.value.has(a.analysis_id) }
}
function canControlSlot(s: AnalyticsPoolSlot) {
  const key = s.slot + '/' + s.generation
  return !!operations.actor && reportState.value === 'fresh' && performance.now() < freshUntil.value && !!snapshot.value?.worker.pool_id &&
    !blockedSlots.value.has(key) && !blockedSlots.value.has(key + '/' + s.control_revision)
}
function controlSlot(s: AnalyticsPoolSlot) {
  const poolId = snapshot.value?.worker.pool_id
  if (!poolId || !canControlSlot(s) || snapshotScope !== operations.currentScope()) return
  const request = operations.intent({ kind: s.draining ? 'enable' : 'drain', pool_id: poolId, slot: s.slot, generation: s.generation,
    control_revision: s.control_revision, operation_id: generateId() }, 'slot ' + s.slot + ' generation ' + s.generation)
  void operations.submit(request)
}
function analysisIntent(kind: 'stop' | 'reset', a: AnalyticsAnalysis) {
  return operations.intent({ kind, task_id: a.task_id, analysis_id: a.analysis_id, operation_id: generateId() }, a.task_key + ' ' + a.caption)
}
function stop(a: AnalyticsAnalysis) {
  const state = row(a)
  if (!state.stopLocked && !state.resetLocked && snapshotScope === operations.currentScope()) void operations.submit(analysisIntent('stop', a))
}
function confirmReset(a: AnalyticsAnalysis, button: HTMLButtonElement) {
  if (row(a).resetLocked || confirmation.value || snapshotScope !== operations.currentScope()) return
  opener = button
  confirmation.value = analysisIntent('reset', a)
}
function dismissReset() {
  confirmation.value = undefined
  void nextTick(() => opener?.focus())
}
function submitReset() {
  const intent = confirmation.value
  dismissReset()
  if (intent) void operations.submit(intent)
}
</script>

<style scoped>
.box { @apply rounded border border-app-divider bg-app-secondary p-3; }
.section-heading { @apply mb-2 text-base font-semibold; }
.empty { @apply rounded border border-app-divider p-3 text-app-muted; }
</style>
