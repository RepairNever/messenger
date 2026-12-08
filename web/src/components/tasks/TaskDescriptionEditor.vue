<template>
  <div class="flex min-h-0 flex-col gap-2">
    <div class="flex flex-wrap items-center gap-2">
      <div class="inline-flex overflow-hidden rounded text-[11px]">
        <button
          type="button"
          class="px-2 py-0.5 disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="uploadLocksTabs"
          :class="tab === 'rendered' ? 'bg-accent text-app-onAccent' : 'bg-chat-input text-app-secondaryText hover:text-app-text'"
          data-testid="task-description-tab-rendered"
          @click="switchTab('rendered')"
        >
          Rendered
        </button>
        <button
          type="button"
          class="border-l border-chat-border px-2 py-0.5"
          :class="tab === 'markdown'
            ? 'bg-accent text-app-onAccent'
            : markdownTabDisabled || waitingForInitialSync || uploadLocksTabs
              ? 'cursor-not-allowed bg-chat-input text-app-muted opacity-70'
              : 'bg-chat-input text-app-secondaryText hover:text-app-text'"
          :disabled="markdownTabDisabled || waitingForInitialSync || uploadLocksTabs"
          data-testid="task-description-tab-markdown"
          @click="switchTab('markdown')"
        >
          Markdown
        </button>
      </div>
      <template v-if="showAttachmentPicker && editable">
        <button
          type="button"
          class="rounded border border-chat-border bg-chat-input px-2 py-0.5 text-[11px] text-app-secondaryText hover:text-app-text disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="description-attach-files"
          :disabled="attachmentPickerDisabled"
          @click="openAttachmentPicker"
        >
          {{ uploadsInFlight ? 'Uploading...' : 'Attach files' }}
        </button>
        <input
          ref="attachmentInputRef"
          type="file"
          multiple
          hidden
          aria-label="Attach files"
          data-testid="description-attachment-input"
          :disabled="attachmentPickerDisabled"
          @change="onAttachmentFilesSelected"
          @cancel="cancelAttachmentPicker"
        >
      </template>
    </div>

    <div
      v-show="tab === 'rendered'"
      class="min-h-0 flex-1 overflow-y-auto space-y-2"
      data-testid="task-description-rendered"
    >
      <AttachmentMarkdownContent
        v-if="!editable"
        :markdown="markdownDraft"
      />
      <TaskDescriptionRichEditor
        v-else
        ref="richEditorRef"
        :key="collabDoc?.guid"
        v-model="markdownDraft"
        :editable="editable && !waitingForInitialSync"
        :auto-link-urls="autoLinkUrls"
        :collab-doc="collabDoc"
        :collab-provider="collabProvider"
        :collab-field="collabField"
        :allow-local-draft-seed="allowLocalDraftSeed"
        :has-synced-content="hasSyncedContent"
        :waiting-for-initial-sync="waitingForInitialSync"
        :collab-has-remote-peers="collabHasRemotePeers"
        :force-local-sync-token="combinedForceLocalSyncToken"
        :owner-kind="ownerKind"
        :owner-id="ownerId"
        :attachment-upload-mode="taskStagedAttachmentUpload ? 'task-staged' : 'owner'"
        :collab-user="collabUser"
        :upload-attachments="uploadAttachments"
        @blur="emit('blur')"
        @local-edit="emit('localEdit', $event)"
        @hydrate-content="emit('hydrateContent', $event)"
        @attachment-error="setAttachmentNotice($event, true)"
      />
    </div>

    <div
      v-show="tab === 'markdown'"
      class="flex min-h-0 flex-1 flex-col"
    >
      <textarea
        ref="markdownInputRef"
        v-model="markdownInput"
        class="min-h-[140px] w-full resize-none overflow-hidden rounded border border-chat-border bg-chat-input px-3 py-2 text-sm text-app-text placeholder-app-muted outline-none focus:border-accent"
        :placeholder="placeholder"
        :disabled="!editable || markdownTabDisabled || waitingForInitialSync"
        data-testid="task-description-markdown-input"
        @blur="onMarkdownBlur"
        @input="onMarkdownInput"
        @paste="onMarkdownPaste"
        @dragover="onMarkdownDragOver"
        @drop="onMarkdownDrop"
      />
    </div>

    <p
      v-if="attachmentNotice"
      data-testid="task-description-attachment-note"
      role="status"
      aria-live="polite"
      class="text-xs"
      :class="attachmentNoticeIsError ? 'text-app-warning' : 'text-app-muted'"
    >
      {{ attachmentNotice }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { Doc as YDoc } from 'yjs'
import type { RichTextCollabProvider } from '@/composables/useRichTextCollab'
import type { AttachmentInsertion } from '@/editor/pendingAttachmentInsertions'
import AttachmentMarkdownContent from '@/components/AttachmentMarkdownContent.vue'
import { uploadOwnedAttachments, type OwnedAttachmentUpload } from '@/services/http/attachmentOwnersApi'
import {
  buildAttachmentMarkdown,
  buildTaskStagedAttachmentMarkdown,
  type AttachmentOwnerKind,
} from '@/utils/attachmentMarkdown'

type DescriptionTab = 'rendered' | 'markdown'
const MARKDOWN_DRAFT_SYNC_DEBOUNCE_MS = 300

const TaskDescriptionRichEditor = defineAsyncComponent(() => import('./TaskDescriptionRichEditor.vue'))

const props = withDefaults(defineProps<{
  modelValue: string
  defaultTab?: DescriptionTab
  placeholder?: string
  editable?: boolean
  showAttachmentPicker?: boolean
  autoLinkUrls?: boolean
  collabDoc?: YDoc | null
  collabProvider?: RichTextCollabProvider | null
  collabField?: string
  allowLocalDraftSeed?: boolean
  hasSyncedContent?: boolean
  waitingForInitialSync?: boolean
  collabHasRemotePeers?: boolean
  forceLocalSyncToken?: number
  ownerKind?: AttachmentOwnerKind | null
  ownerId?: string | null
  taskStagedAttachmentUpload?: ((files: File[]) => Promise<OwnedAttachmentUpload[] | null>) | null
  collabUser?: {
    id: string
    name: string
    color: string
  } | null
}>(), {
  defaultTab: 'rendered',
  placeholder: 'Description',
  editable: true,
  showAttachmentPicker: false,
  autoLinkUrls: false,
  collabDoc: null,
  collabProvider: null,
  collabField: 'task_description',
  allowLocalDraftSeed: true,
  collabHasRemotePeers: false,
  forceLocalSyncToken: 0,
  ownerKind: null,
  ownerId: null,
  taskStagedAttachmentUpload: null,
  collabUser: null,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'localEdit': [value: string]
  'hydrateContent': [value: string]
  'blur': []
}>()

const tab = ref<DescriptionTab>(props.defaultTab)
const markdownDraft = ref(props.modelValue ?? '')
const markdownInput = computed({
  get: () => markdownDraft.value,
  set(value: string) {
    markdownDraft.value = value
    emit('localEdit', value)
  },
})
const markdownInputRef = ref<HTMLTextAreaElement | null>(null)
const attachmentInputRef = ref<HTMLInputElement | null>(null)
const richEditorRef = ref<{ captureAttachmentInsertion: () => AttachmentInsertion | null } | null>(null)
const uploadsInFlight = ref(0)
const uploadLocksTabs = computed(() => props.showAttachmentPicker && uploadsInFlight.value > 0)
const attachmentPickerDisabled = computed(() =>
  !attachmentsEnabledForUpload() || uploadsInFlight.value > 0 ||
  (tab.value === 'markdown' ? markdownTabDisabled.value : !richEditorRef.value),
)
let uploadGeneration = 0
let disposed = false
let pickerInsertion: AttachmentInsertion | null = null
const markdownInsertions = new Set<{ position: number; cancelled: boolean }>()
const attachmentNotice = ref('')
const attachmentNoticeIsError = ref(false)
const editable = computed(() => !!props.editable)
const markdownTabDisabled = computed(() => !!props.collabDoc && !!props.collabHasRemotePeers && editable.value)
const markdownDraftSyncToken = ref(0)
const combinedForceLocalSyncToken = computed(() => props.forceLocalSyncToken + markdownDraftSyncToken.value)
let markdownDraftSyncTimer: ReturnType<typeof setTimeout> | null = null
const MARKDOWN_COLLAB_NOTICE = 'Markdown editing is disabled while collaborators are active.'

function setAttachmentNotice(message: string, isError = false) {
  attachmentNotice.value = message
  attachmentNoticeIsError.value = isError
}

function clearAttachmentNotice() {
  attachmentNotice.value = ''
  attachmentNoticeIsError.value = false
}

function showMarkdownCollabNotice() {
  setAttachmentNotice(MARKDOWN_COLLAB_NOTICE)
}

function resizeMarkdownTextarea() {
  const el = markdownInputRef.value
  if (!el || tab.value !== 'markdown') return
  el.style.height = '0px'
  el.style.height = `${el.scrollHeight}px`
}

function clearMarkdownDraftSyncTimer() {
  if (!markdownDraftSyncTimer) return
  clearTimeout(markdownDraftSyncTimer)
  markdownDraftSyncTimer = null
}

function bumpMarkdownDraftSyncToken() {
  if (!props.collabDoc) return
  markdownDraftSyncToken.value += 1
}

function flushMarkdownDraftSync() {
  if (!markdownDraftSyncTimer) return
  clearMarkdownDraftSyncTimer()
  bumpMarkdownDraftSyncToken()
}

function scheduleMarkdownDraftSync() {
  if (!props.collabDoc) return
  clearMarkdownDraftSyncTimer()
  markdownDraftSyncTimer = setTimeout(() => {
    markdownDraftSyncTimer = null
    bumpMarkdownDraftSyncToken()
  }, MARKDOWN_DRAFT_SYNC_DEBOUNCE_MS)
}

function onMarkdownInput() {
  if (markdownTabDisabled.value) {
    showMarkdownCollabNotice()
    return
  }
  resizeMarkdownTextarea()
  scheduleMarkdownDraftSync()
}

function onMarkdownBlur() {
  flushMarkdownDraftSync()
  emit('blur')
}

function attachmentsEnabledForUpload(): boolean {
  return editable.value && !props.waitingForInitialSync &&
    (!!props.taskStagedAttachmentUpload || (!!props.ownerKind && !!props.ownerId))
}

function buildInsertedAttachmentMarkdown(rows: OwnedAttachmentUpload[]): string {
  const build = props.taskStagedAttachmentUpload
    ? (row: OwnedAttachmentUpload) => buildTaskStagedAttachmentMarkdown(row.id, row.file_name, row.mime_type)
    : (row: OwnedAttachmentUpload) => buildAttachmentMarkdown(
      props.ownerKind!,
      props.ownerId!,
      row.id,
      row.file_name,
      row.mime_type,
    )
  return rows.map(build).join('\n\n')
}

async function uploadAttachments(files: File[]): Promise<OwnedAttachmentUpload[] | null> {
  if (!files.length || disposed || (props.showAttachmentPicker && uploadsInFlight.value > 0)) return null
  if (!attachmentsEnabledForUpload()) {
    setAttachmentNotice(props.waitingForInitialSync || !editable.value
      ? 'Attachments are available when editing is ready.'
      : 'Attachments are available after save.')
    return null
  }
  const generation = uploadGeneration
  const ownerKind = props.ownerKind
  const ownerId = props.ownerId
  const stagedUpload = props.taskStagedAttachmentUpload
  const isCurrent = () => !disposed && generation === uploadGeneration
  uploadsInFlight.value += 1
  setAttachmentNotice(`Uploading ${files.length === 1 ? 'attachment' : `${files.length} attachments`}...`)
  try {
    const imageFiles = stagedUpload ? files.filter(file => file.type.startsWith('image/')) : files
    if (!imageFiles.length) {
      setAttachmentNotice('Only images can be pasted before save.')
      return null
    }
    const result = stagedUpload
      ? { attachments: await stagedUpload(imageFiles) ?? [], errors: [] }
      : await uploadOwnedAttachments(ownerKind!, ownerId!, files)
    if (!isCurrent()) return null
    if (!attachmentsEnabledForUpload()) {
      setAttachmentNotice('Files uploaded, but editing is unavailable. Please attach them again when editing is ready.', true)
      return null
    }
    if (result.errors.length) {
      setAttachmentNotice(result.errors.map(error => `${error.file_name || 'Attachment'}: ${error.message || 'Upload failed'}`).join('; '), true)
    } else {
      clearAttachmentNotice()
    }
    return result.attachments.length ? result.attachments : null
  } catch (error) {
    if (isCurrent()) setAttachmentNotice(error instanceof Error ? error.message : 'Attachment upload failed', true)
    return null
  } finally {
    if (isCurrent()) uploadsInFlight.value -= 1
  }
}

function insertMarkdownAtPosition(value: string, position: number) {
  const generation = uploadGeneration
  const input = markdownInputRef.value
  const before = markdownDraft.value.slice(0, position)
  const after = markdownDraft.value.slice(position)
  const needsLeadingBreak = before.length > 0 && !before.endsWith('\n')
  const needsTrailingBreak = after.length > 0 && !after.startsWith('\n')
  const inserted = `${needsLeadingBreak ? '\n\n' : ''}${value}${needsTrailingBreak ? '\n\n' : ''}`
  markdownInput.value = `${before}${inserted}${after}`
  bumpMarkdownDraftSyncToken()
  emit('update:modelValue', markdownDraft.value)
  nextTick(() => {
    if (disposed || generation !== uploadGeneration || tab.value !== 'markdown' || !input || input !== markdownInputRef.value) return
    const caret = before.length + inserted.length
    input.focus()
    input.setSelectionRange(caret, caret)
  })
}

function captureMarkdownInsertion(): AttachmentInsertion {
  const generation = uploadGeneration
  const point = { position: markdownInputRef.value?.selectionStart ?? markdownDraft.value.length, cancelled: false }
  markdownInsertions.add(point)
  const cancel = () => {
    point.cancelled = true
    markdownInsertions.delete(point)
  }
  return {
    cancel,
    async upload(files) {
      try {
        if (point.cancelled) return
        const uploaded = await uploadAttachments(files)
        if (!uploaded?.length || disposed || generation !== uploadGeneration) return
        if (point.cancelled || tab.value !== 'markdown' || markdownTabDisabled.value) {
          setAttachmentNotice('Files uploaded, but the editing mode changed. Please attach them again in the current editor.', true)
          return
        }
        const position = point.position
        cancel()
        insertMarkdownAtPosition(buildInsertedAttachmentMarkdown(uploaded), position)
      } finally {
        cancel()
      }
    },
  }
}

// Keep the insertion point in the current draft, including while the user types
// during an upload. A deletion across it leaves the point at the deletion start.
watch(markdownDraft, (next, previous) => {
  if (!markdownInsertions.size) return
  let start = 0
  while (start < previous.length && start < next.length && previous[start] === next[start]) start += 1
  let oldEnd = previous.length
  let newEnd = next.length
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd -= 1
    newEnd -= 1
  }
  for (const point of markdownInsertions) {
    if (point.position <= start) continue
    point.position = point.position >= oldEnd ? point.position + newEnd - oldEnd : start
  }
}, { flush: 'sync' })

function cancelAttachmentPicker() {
  pickerInsertion?.cancel()
  pickerInsertion = null
}

function openAttachmentPicker() {
  if (attachmentPickerDisabled.value) return
  cancelAttachmentPicker()
  pickerInsertion = tab.value === 'markdown'
    ? captureMarkdownInsertion()
    : richEditorRef.value?.captureAttachmentInsertion() ?? null
  if (pickerInsertion) attachmentInputRef.value?.click()
}

async function onAttachmentFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  const insertion = pickerInsertion
  pickerInsertion = null
  if (!insertion) return
  try {
    if (files.length) await insertion.upload(files)
  } finally {
    insertion.cancel()
  }
}

function invalidateUploads() {
  uploadGeneration += 1
  uploadsInFlight.value = 0
  cancelAttachmentPicker()
  for (const point of markdownInsertions) point.cancelled = true
  markdownInsertions.clear()
  clearAttachmentNotice()
}

watch(
  [() => props.ownerKind, () => props.ownerId, () => props.collabDoc, () => props.forceLocalSyncToken, () => props.taskStagedAttachmentUpload],
  invalidateUploads,
  { flush: 'sync' },
)

async function onMarkdownPaste(event: ClipboardEvent) {
  if (markdownTabDisabled.value) {
    event.preventDefault()
    showMarkdownCollabNotice()
    return
  }
  const files = Array.from(event.clipboardData?.files ?? [])
  if (!files.length) return
  event.preventDefault()
  await captureMarkdownInsertion().upload(files)
}

function onMarkdownDragOver(event: DragEvent) {
  if ((event.dataTransfer?.files?.length ?? 0) > 0) {
    event.preventDefault()
    event.dataTransfer!.dropEffect = 'copy'
  }
}

async function onMarkdownDrop(event: DragEvent) {
  if (markdownTabDisabled.value) {
    event.preventDefault()
    showMarkdownCollabNotice()
    return
  }
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (!files.length) return
  event.preventDefault()
  await captureMarkdownInsertion().upload(files)
}

function switchTab(nextTab: DescriptionTab) {
  if (uploadLocksTabs.value) return
  cancelAttachmentPicker()
  if (nextTab === 'markdown' && props.waitingForInitialSync) return
  if (nextTab === 'markdown' && markdownTabDisabled.value) {
    showMarkdownCollabNotice()
    return
  }
  if (nextTab === 'rendered') {
    flushMarkdownDraftSync()
  }
  tab.value = nextTab
  if (nextTab === 'markdown') {
    nextTick(() => {
      resizeMarkdownTextarea()
    })
  }
}

watch(
  () => props.modelValue,
  (next) => {
    const normalized = next ?? ''
    if (normalized === markdownDraft.value) return
    markdownDraft.value = normalized
  },
)

watch(markdownDraft, (next) => {
  if (next !== props.modelValue) {
    emit('update:modelValue', next)
  }
  if (tab.value === 'markdown') {
    nextTick(() => {
      resizeMarkdownTextarea()
    })
  }
})

watch(
  tab,
  (nextTab) => {
    if (nextTab !== 'markdown') return
    nextTick(() => {
      resizeMarkdownTextarea()
    })
  },
  { immediate: true },
)

watch(
  [() => props.ownerId, () => props.ownerKind, () => props.taskStagedAttachmentUpload, editable],
  ([ownerId, ownerKind, stagedUpload, isEditable]) => {
    if (!isEditable) return
    if (stagedUpload) {
      if (!attachmentNoticeIsError.value) {
        clearAttachmentNotice()
      }
      return
    }
    if (!ownerId || !ownerKind) {
      setAttachmentNotice('Attachments are available after save.')
      return
    }
    if (!attachmentNoticeIsError.value) {
      clearAttachmentNotice()
    }
  },
  { immediate: true },
)

watch(
  markdownTabDisabled,
  (disabled) => {
    if (!disabled) {
      if (attachmentNotice.value === MARKDOWN_COLLAB_NOTICE) {
        clearAttachmentNotice()
      }
      return
    }
    clearMarkdownDraftSyncTimer()
    if (tab.value === 'markdown') {
      for (const point of markdownInsertions) point.cancelled = true
      tab.value = 'rendered'
    }
    showMarkdownCollabNotice()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  disposed = true
  invalidateUploads()
  flushMarkdownDraftSync()
})
</script>
