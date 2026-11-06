<template>
  <button
    type="button"
    title="Copy raw Markdown"
    class="shrink-0 rounded px-2 py-1 text-xs font-medium text-accent-text hover:bg-app-hover"
    @click="copy"
  >Copy</button>
</template>

<script setup lang="ts">
import { useChatStore } from '@/stores/chat'

const props = defineProps<{ markdown: string }>()
const chat = useChatStore()

async function copy() {
  try {
    await navigator.clipboard.writeText(props.markdown)
    chat.showToast('Markdown copied.')
  } catch {
    chat.showToast('Failed to copy Markdown.')
  }
}
</script>
