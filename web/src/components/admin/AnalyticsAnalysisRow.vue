<template>
  <div class="flex min-w-0 flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <RouterLink :to="{ name: 'tasks-card', params: { taskSlug: taskSlugFromPublicId(analysis.task_key) }, hash: '#analytic' }"
        class="break-words font-medium text-accent-text hover:underline">{{ analysis.task_key }} {{ analysis.caption }}</RouterLink>
      <p class="mt-1 text-xs text-app-muted">Started by {{ analysis.initiator_name || analysis.initiator_id }}<template v-if="showPhase !== false"> · {{ analysis.phase.replace(/_/g, ' ') }}</template></p>
      <p v-if="resetting || stopping" class="mt-1 text-xs font-medium text-app-text">{{ resetting ? 'Resetting analytics' : 'Stopping analysis' }}<template v-if="waitingForWorker"> · Waiting for worker</template></p>
    </div>
    <div class="flex flex-wrap gap-2">
      <button v-if="!['completed', 'cancelled'].includes(analysis.phase)" type="button"
        class="dlg-btn dlg-btn-ghost" :disabled="resetLocked || stopLocked" @click="emit('stop', analysis)">Stop analysis</button>
      <button type="button" class="dlg-btn dlg-btn-ghost text-app-danger" :disabled="resetLocked"
        @click="emit('reset', analysis, $event.currentTarget as HTMLButtonElement)">Reset analytics</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { taskSlugFromPublicId } from '@/services/taskRoute'
import type { AnalyticsAnalysis } from '@/services/http/adminApi'

defineProps<{ analysis: AnalyticsAnalysis; stopping: boolean; resetting: boolean; stopLocked: boolean; resetLocked: boolean; waitingForWorker: boolean; showPhase?: boolean }>()
const emit = defineEmits<{ stop: [analysis: AnalyticsAnalysis]; reset: [analysis: AnalyticsAnalysis, button: HTMLButtonElement] }>()
</script>
