<template>
  <Teleport to="body">
    <div class="dlg-overlay z-50" @click.self="emit('cancel')" @keydown.esc.stop.prevent="emit('cancel')">
      <section role="alertdialog" aria-modal="true" :aria-labelledby="heading" :aria-describedby="description" class="dlg-window max-w-sm p-5">
        <h2 :id="heading" class="dlg-title">Reset analytics?</h2>
        <p v-if="taskLabel" class="mt-3 break-words font-semibold text-app-text">{{ taskLabel }}</p>
        <p :id="description" class="mt-2 text-sm text-app-secondaryText">
          Delete this task’s analysis conversation and unpublished drafts? Reset may discard the local analytics
          workspace. Published files and commits stay in GitLab. You can start a fresh analysis after cleanup finishes.
        </p>
        <div class="mt-5 flex justify-end gap-2">
          <button ref="cancelButton" type="button" class="dlg-btn dlg-btn-ghost"
            @keydown.shift.tab.prevent="confirmButton?.focus()" @click="emit('cancel')">Cancel</button>
          <button ref="confirmButton" type="button" class="dlg-btn dlg-btn-danger"
            @keydown.tab.exact.prevent="cancelButton?.focus()" @click="emit('confirm')">Reset analytics</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { onMounted, ref, useId } from 'vue'
defineProps<{ taskLabel?: string }>()
const emit = defineEmits<{ cancel: []; confirm: [] }>()
const heading = useId()
const description = useId()
const cancelButton = ref<HTMLButtonElement>()
const confirmButton = ref<HTMLButtonElement>()
onMounted(() => cancelButton.value?.focus())
</script>
