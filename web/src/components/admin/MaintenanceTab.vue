<template>
  <section class="max-w-2xl space-y-4 text-sm text-app-text" aria-labelledby="maintenance-title">
    <h2 id="maintenance-title" class="text-base font-semibold">Maintenance</h2>
    <p>Clear expired records according to the current retention policy.</p>
    <p v-if="loading" role="status" class="text-app-muted">Loading retention policy…</p>
    <div v-else-if="policyError" class="space-y-2">
      <p role="alert" class="text-app-danger">Could not load the retention policy. {{ policyError }}</p>
      <button type="button" class="text-accent-text hover:underline" @click="loadPolicy">Retry</button>
    </div>
    <dl v-else-if="policy" class="divide-y divide-chat-border rounded-lg border border-chat-border bg-app-surface">
      <div class="px-4 py-3">
        <dt class="font-semibold">Workspace events</dt>
        <dd class="text-app-secondaryText">Events older than {{ policy.workspace_event_retention_hours }} hours.</dd>
      </div>
      <div class="px-4 py-3">
        <dt class="font-semibold">Bootstrap sessions</dt>
        <dd class="text-app-secondaryText">Expired sessions and their page items. Configured session lifetime is {{ policy.bootstrap_session_ttl }}.</dd>
      </div>
      <div class="px-4 py-3">
        <dt class="font-semibold">Push subscriptions</dt>
        <dd class="text-app-secondaryText">Subscriptions unused for more than {{ policy.push_subscription_inactivity_days }} days.</dd>
      </div>
    </dl>
    <button
      type="button"
      class="rounded bg-accent px-3 py-2 font-medium text-app-onAccent hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
      :disabled="!policy || clearing"
      :aria-busy="clearing"
      @click="clearData"
    >{{ clearing ? 'Clearing…' : 'Clear unnecessary data' }}</button>
    <p v-if="cleanupError" role="alert" class="text-app-danger">
      Could not confirm cleanup. {{ cleanupError }} You can try again.
    </p>
    <div v-if="result" role="status" class="space-y-1">
      <h3 class="font-semibold">Records deleted</h3>
      <dl class="grid grid-cols-[auto_auto] justify-start gap-x-6 text-app-secondaryText">
        <dt>Workspace events</dt><dd>{{ result.workspace_events }}</dd>
        <dt>Bootstrap sessions</dt><dd>{{ result.bootstrap_sessions }}</dd>
        <dt>Push subscriptions</dt><dd>{{ result.push_subscriptions }}</dd>
      </dl>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onActivated, onBeforeUnmount, onMounted, ref } from 'vue'
import { adminClearUnnecessaryData, adminGetCleanupPolicy, type CleanupPolicy, type CleanupResult } from '@/services/http/adminApi'
import { resolveApiBaseUrl } from '@/services/runtime/backendEndpoint'

const props = defineProps<{ actor: string }>()
const controller = new AbortController()
const session = { actor: props.actor, backend: resolveApiBaseUrl(), signal: controller.signal }
const policy = ref<CleanupPolicy | null>(null)
const result = ref<CleanupResult | null>(null)
const loading = ref(false)
const clearing = ref(false)
const policyError = ref('')
const cleanupError = ref('')

async function loadPolicy() {
  if (loading.value || clearing.value) return
  loading.value = true
  policy.value = null
  policyError.value = ''
  try {
    policy.value = await adminGetCleanupPolicy(session)
  } catch (e) {
    policyError.value = e instanceof Error ? e.message : 'Request failed.'
  } finally {
    loading.value = false
  }
}

async function clearData() {
  if (!policy.value || clearing.value) return
  clearing.value = true
  result.value = null
  cleanupError.value = ''
  try {
    result.value = await adminClearUnnecessaryData(session)
  } catch (e) {
    cleanupError.value = e instanceof Error ? e.message : 'Request failed.'
  } finally {
    clearing.value = false
  }
}

onMounted(loadPolicy)
onActivated(loadPolicy)
onBeforeUnmount(() => controller.abort())
</script>
