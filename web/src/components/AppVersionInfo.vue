<template>
  <div class="relative" data-testid="app-version-info" @mouseleave="hidePreview">
    <button
      ref="trigger"
      type="button"
      class="-mr-1.5 flex h-8 w-8 items-center justify-center rounded-lg text-sidebar-textMuted transition-colors hover:bg-sidebar-hover hover:text-sidebar-text focus-visible:ring-2 focus-visible:ring-accent"
      aria-label="About Msgnr"
      aria-haspopup="dialog"
      :aria-describedby="mode === 'preview' ? panelId : undefined"
      @mousemove="showPreview"
      @focus="showPreview"
      @blur="hidePreview"
      @click="openDialog"
    >
      <svg class="h-[18px] w-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5m0-9v.1" />
      </svg>
    </button>

    <Teleport v-if="mode" to="body" :disabled="!isDialog">
      <div
        :class="isDialog ? 'dlg-overlay z-50' : 'absolute right-0 top-full z-30 w-48 pt-1.5'"
        @click.self="close"
        @keydown.tab.prevent="closeButton?.focus()"
      >
        <section
          :id="panelId"
          :role="isDialog ? 'dialog' : 'tooltip'"
          :aria-modal="isDialog || undefined"
          :aria-labelledby="isDialog ? titleId : undefined"
          :class="isDialog ? 'dlg-window max-w-xs' : 'rounded-xl border border-chat-border bg-app-tertiary shadow-xl'"
        >
          <header v-if="isDialog" class="dlg-head flex items-center justify-between border-b border-app-divider py-3">
            <h2 :id="titleId" class="dlg-title">About Msgnr</h2>
            <button
              ref="closeButton"
              type="button"
              aria-label="Close"
              class="-mr-1 rounded-md p-1 text-app-secondaryText transition-colors hover:bg-app-hover hover:text-app-text focus-visible:ring-2 focus-visible:ring-accent"
              @click="close"
            >
              <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <path d="m6 6 12 12M6 18 18 6" />
              </svg>
            </button>
          </header>
          <dl
            class="grid select-text grid-cols-[auto_minmax(0,1fr)] gap-x-4 overflow-y-auto text-app-secondaryText"
            :class="isDialog ? 'gap-y-3 p-4 text-[14px]' : 'gap-y-1.5 px-3 py-2.5 text-xs'"
          >
            <dt>Client</dt>
            <dd class="break-all text-right font-mono text-app-text">{{ clientVersion }}</dd>
            <dt>Server</dt>
            <dd class="break-all text-right" :class="serverVersion ? 'font-mono text-app-text' : ''">{{ serverVersion || 'Unavailable' }}</dd>
          </dl>
        </section>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watchEffect } from 'vue'

defineProps<{ clientVersion: string; serverVersion: string | null }>()

const trigger = ref<HTMLButtonElement>()
const closeButton = ref<HTMLButtonElement>()
const panelId = useId()
const titleId = useId()
const mode = ref<'preview' | 'dialog' | null>(null)
const isDialog = computed(() => mode.value === 'dialog')

function showPreview() {
  if (!isDialog.value) mode.value = 'preview'
}

function hidePreview() {
  if (!isDialog.value) mode.value = null
}

async function openDialog() {
  mode.value = 'dialog'
  await nextTick()
  closeButton.value?.focus()
}

function close() {
  if (isDialog.value) trigger.value?.focus()
  mode.value = null
}

// Hover can open the preview while keyboard focus is elsewhere in the chat.
watchEffect((onCleanup) => {
  if (!mode.value) return
  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close()
  }
  document.addEventListener('keydown', onKeydown, true)
  onCleanup(() => document.removeEventListener('keydown', onKeydown, true))
})
</script>
