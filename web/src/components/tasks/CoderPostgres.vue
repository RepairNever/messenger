<template>
  <section aria-label="PostgreSQL" class="postgres-section min-w-0 rounded border border-chat-border px-3 py-2 text-sm">
    <details v-if="report">
      <summary class="cursor-pointer rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <span class="font-semibold">PostgreSQL</span>
        <span class="ml-2 inline-flex items-center gap-1.5 text-xs" :class="report.state === 'failed' ? 'text-app-danger' : 'text-app-secondaryText'">
          <AnalyticSpinner v-if="!historic && (report.state === 'starting' || report.state === 'provisioning')" />
          {{ summary }}
        </span>
        <span v-if="freshness" class="ml-2 inline-block text-xs text-app-muted">{{ freshness }}</span>
        <span v-if="projects.length" class="ml-2 inline-block text-xs text-app-muted">{{ inventoryCount }}</span>
      </summary>
      <dl class="mt-2 flex flex-wrap gap-x-5 gap-y-2 border-t border-chat-border pt-2 text-xs">
        <div><dt>Slot</dt><dd>{{ report.slot }} · generation {{ report.generation }}</dd></div>
        <div v-if="report.host && report.port"><dt>{{ historic ? 'Last endpoint' : 'Endpoint' }}</dt><dd><code>{{ report.host }}:{{ report.port }}</code></dd></div>
        <div v-if="report.pid"><dt>{{ historic ? 'Last PID' : 'PID' }}</dt><dd><code>{{ report.pid }}</code></dd></div>
        <div v-if="report.observed_at"><dt>Last reported</dt><dd><time :datetime="report.observed_at">{{ new Date(report.observed_at).toLocaleString() }}</time></dd></div>
      </dl>
      <div v-if="projects.length" tabindex="0" role="region" aria-label="Project databases" class="mt-3 max-h-72 overflow-auto rounded text-xs">
        <table role="table" class="projects-table w-full text-left">
          <caption class="sr-only">PostgreSQL databases for this Coder run</caption>
          <thead role="rowgroup" class="sticky top-0 bg-chat-bg text-app-secondaryText">
            <tr role="row"><th scope="col">Project / shell working directory</th><th scope="col">Database</th><th scope="col">Role</th><th scope="col">Schemas</th><th scope="col">Extensions</th><th scope="col">{{ historic ? 'Last setup status' : 'Setup status' }}</th></tr>
          </thead>
          <tbody role="rowgroup" class="divide-y divide-chat-border">
            <tr v-for="project in projects" role="row" :key="project.repository">
              <th scope="row" role="rowheader"><span class="font-medium">{{ project.repository }}</span><code class="block text-app-secondaryText">{{ project.workdir }}</code></th>
              <td role="cell"><span class="project-label" aria-hidden="true">Database</span><code>{{ project.database }}</code></td>
              <td role="cell"><span class="project-label" aria-hidden="true">Role</span><code>{{ project.role }}</code></td>
              <td role="cell"><span class="project-label" aria-hidden="true">Schemas</span>{{ project.schemas?.join(', ') || '—' }}</td>
              <td role="cell"><span class="project-label" aria-hidden="true">Extensions</span>{{ project.extensions?.join(', ') || '—' }}</td>
              <td role="cell" class="project-status" :class="{ 'text-app-danger': project.state === 'failed' }">
                <span class="project-label" aria-hidden="true">{{ historic ? 'Last setup status' : 'Setup status' }}</span>
                {{ projectStates[project.state] }}
                <p v-if="project.error" class="mt-1 whitespace-pre-wrap break-words">{{ project.error }}</p>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="mt-2 text-xs text-app-muted">{{ report.state === 'ready' ? 'No project databases configured.' : 'No project database results reported.' }}</p>
    </details>
    <p v-else class="flex flex-wrap items-baseline gap-x-2">
      <span class="font-semibold">PostgreSQL</span>
      <span class="text-xs text-app-muted">{{ missingReport }}</span>
    </p>
    <p v-if="report?.error" role="alert" class="mt-1 whitespace-pre-wrap break-words text-xs text-app-danger">{{ report.error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { CoderPostgres, CoderWorker } from '@/services/http/coderApi'
import AnalyticSpinner from './AnalyticSpinner.vue'

const props = defineProps<{
  report?: CoderPostgres
  phase: string
  workerState?: CoderWorker['state']
  reconnecting: boolean
}>()
const processStates = { starting: 'Starting', provisioning: 'Provisioning databases', ready: 'Ready', failed: 'Setup failed', released: 'Released' }
const projectStates = { pending: 'Pending', provisioning: 'Provisioning', ready: 'Verified', failed: 'Failed' }
const projects = computed(() => props.report?.projects ?? [])
const inventoryCount = computed(() => {
  const databases = new Set(projects.value.map(project => project.database)).size
  const inventory = databases + (databases === 1 ? ' database configured' : ' databases configured')
  const count = projects.value.length
  const projectCount = count + (count === 1 ? ' project' : ' projects')
  if (props.report?.state === 'released') return inventory + ' · ' + projectCount
  const ready = projects.value.filter(project => project.state === 'ready').length
  return inventory + ' · ' + ready + ' of ' + projectCount + ' verified'
})
const missingReport = computed(() => {
  if (props.phase === 'queued') return 'Waiting for a slot'
  if (props.phase === 'completed' || props.workerState === 'retired') return 'No PostgreSQL report recorded'
  return 'No PostgreSQL report yet'
})
const freshness = computed(() => {
  if (props.report?.state === 'released') return ''
  if (props.reconnecting) return 'Reconnecting'
  if (props.workerState === 'retired') return 'Worker retired'
  if (props.phase === 'completed') return 'Run completed'
  if (props.phase === 'blocked' || props.phase === 'failed') return 'Coder stopped'
  if (props.workerState !== 'fresh') return 'Waiting for worker'
  if (props.phase === 'finalizing' || props.phase === 'resetting') return 'Releasing slot'
  return ''
})
const historic = computed(() => !!freshness.value || props.report?.state === 'released' || props.report?.state === 'failed')
const summary = computed(() => {
  const state = props.report && processStates[props.report.state]
  return state && freshness.value ? 'Last reported ' + state.toLowerCase() : state
})
</script>

<style scoped>
.postgres-section { container-type: inline-size; }
.project-label { display: none; }
dt { @apply text-app-muted; }
th, td { @apply px-2 py-1.5 align-top; }
th[scope="row"] { @apply font-normal; }

@container (max-width: 39rem) {
  .projects-table, tbody { display: block; }
  thead { @apply sr-only; }
  tbody tr {
    @apply grid grid-cols-2 gap-x-3 gap-y-1.5 py-2;
  }
  th[scope="row"] { @apply col-span-2; }
  td, th[scope="row"] { @apply min-w-0 p-0; overflow-wrap: anywhere; }
  .project-label { @apply block text-app-muted; }
  .project-status { @apply col-span-2 row-start-2 flex flex-wrap items-baseline gap-x-1.5; }
  .project-status p { @apply w-full; }
}
</style>
