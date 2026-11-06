<template>
  <div v-if="label" data-testid="analytic-status" role="status" aria-live="polite" class="flex min-w-0 flex-wrap items-center gap-2 text-xs text-app-muted">
    <AnalyticSpinner v-if="spinning" data-testid="analytic-status-spinner" />
    <span>{{ label }}</span>
    <span v-if="activity" class="break-words text-app-secondaryText">{{ activity }}</span>
  </div>
</template>

<script setup lang="ts">
import AnalyticSpinner from './AnalyticSpinner.vue'

defineProps<{ label: string; spinning: boolean; activity: string }>()
</script>
