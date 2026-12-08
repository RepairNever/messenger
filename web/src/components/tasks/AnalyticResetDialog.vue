<template>
  <Teleport to="body">
    <div class="dlg-overlay z-50" @click.self="emit('cancel')" @keydown.esc.stop.prevent="emit('cancel')">
      <section role="alertdialog" aria-modal="true" :aria-labelledby="heading" :aria-describedby="description" class="dlg-window max-w-sm p-5">
        <h2 :id="heading" class="dlg-title">{{ label }}?</h2>
        <p v-if="taskLabel" class="mt-3 break-words font-semibold text-app-text">{{ taskLabel }}</p>
        <template v-if="retiredCleanup">
          <p :id="description" class="mt-2 text-sm text-app-secondaryText">
            Confirm that the retired worker and its child processes have stopped and that you have removed this run’s local checkout and private state.
            Confirming finishes the reset and unlocks the task.
          </p>
          <dl class="mt-2 text-xs text-app-secondaryText">
            <dt>Retired pool</dt><dd class="break-all font-mono">{{ retiredCleanup.poolId }}</dd>
            <dt>Coder run</dt><dd class="break-all font-mono">{{ retiredCleanup.runId }}</dd>
          </dl>
        </template>
        <p v-else-if="completedCoder" :id="description" class="mt-2 text-sm text-app-secondaryText">
          Reset deletes this Coder conversation so you can start a new run. Published branches and their records stay on the task.
        </p>
        <p v-else-if="stage === 'coder'" :id="description" class="mt-2 text-sm text-app-secondaryText">
          Reset deletes this Coder conversation and unpublished local work, and releases its slot after cleanup.
          Published branches and their records stay on the task.
        </p>
        <p v-else :id="description" class="mt-2 text-sm text-app-secondaryText">
          Delete this task’s analysis conversation and unpublished drafts? Reset may discard the local analytics
          workspace. Published files and commits stay in GitLab. You can start a fresh analysis after cleanup finishes.
        </p>
        <div class="mt-5 flex justify-end gap-2">
          <button ref="cancelButton" type="button" class="dlg-btn dlg-btn-ghost"
            @keydown.shift.tab.prevent="confirmButton?.focus()" @click="emit('cancel')">Cancel</button>
          <button ref="confirmButton" type="button" class="dlg-btn dlg-btn-danger"
            @keydown.tab.exact.prevent="cancelButton?.focus()" @click="emit('confirm')">{{ label }}</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, useId } from 'vue'
const props = defineProps<{ taskLabel?: string; stage?: 'coder'; completedCoder?: boolean; retiredCleanup?: { runId: string; poolId: string } }>()
const label = computed(() => props.retiredCleanup ? 'Confirm manual cleanup' : props.stage === 'coder' ? 'Reset Coder' : 'Reset analytics')
const emit = defineEmits<{ cancel: []; confirm: [] }>()
const heading = useId()
const description = useId()
const cancelButton = ref<HTMLButtonElement>()
const confirmButton = ref<HTMLButtonElement>()
onMounted(() => cancelButton.value?.focus())
</script>
