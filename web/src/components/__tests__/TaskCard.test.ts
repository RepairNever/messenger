import { computed, reactive, ref, shallowRef } from 'vue'
import * as Y from 'yjs'
import type { Editor } from '@tiptap/core'
import { createTaskDescriptionSnapshot } from '@/editor/taskDescriptionSchema'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TaskCard from '@/components/tasks/TaskCard.vue'
import { TasksApiConflictError, type Task } from '@/services/http/tasksApi'
import {
  loadSubtaskCreateDraft,
  saveSubtaskCreateDraft,
} from '@/services/storage/taskCreateDraftStorage'
import { storage } from '@/services/storage/storageAdapter'

const platformMocks = vi.hoisted(() => ({
  getPlatformOrNull: vi.fn(),
  initPlatform: vi.fn(),
  exportTaskToPdfBlob: vi.fn(),
}))
const clipboardWriteText = vi.fn()
const sessionUserIds = ref<string[] | null>(null)
let liveDoc: Y.Doc | undefined
const liveSynced = ref(false)
let onRoomReplaced: (markdown: string) => void
const analyticsMock = reactive({ enabled: false, refreshFeatures: vi.fn(async () => {}) })
vi.mock('@/stores/analytics', () => ({ useAnalyticsStore: () => analyticsMock }))

const selectedTask: Task = {
  id: 'task-1',
  public_id: 'TASK-1',
  template_id: 'tpl-1',
  template_snapshot_prefix: 'TASK',
  sequence_number: 1,
  title: 'Initial title',
  description: '**old** description',
  status_id: 'st-1',
  parent_task_id: null,
  parent_public_id: null,
  created_by: 'u-1',
  updated_by: 'u-2',
  created_at: '2026-03-10T12:00:00Z',
  updated_at: '2026-03-10T12:00:00Z',
  field_values: [],
  subtasks: [],
}

const baseTemplates = [
  {
    id: 'tpl-1',
    prefix: 'TASK',
    sort_order: 1,
    deleted_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    created_by: 'u-1',
    updated_by: 'u-1',
  },
  {
    id: 'tpl-2',
    prefix: 'BUG',
    sort_order: 2,
    deleted_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    created_by: 'u-1',
    updated_by: 'u-1',
  },
]

const baseStatuses = [
  {
    id: 'st-1',
    code: 'open',
    name: 'Open',
    sort_order: 1,
    deleted_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    created_by: 'u-1',
    updated_by: 'u-1',
  },
  {
    id: 'st-2',
    code: 'todo',
    name: 'Todo',
    sort_order: 2,
    deleted_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    created_by: 'u-1',
    updated_by: 'u-1',
  },
]

const tasksStoreMock = reactive({
  selectedTask,
  taskLoading: false,
  taskError: null as string | null,
  users: [
    {
      id: 'u-1',
      display_name: 'Creator User',
      email: 'creator@example.com',
      avatar_url: '/api/public/avatars/avatars/u-1/creator.png',
    },
    {
      id: 'u-2',
      display_name: 'Updater User',
      email: 'updater@example.com',
      avatar_url: '/api/public/avatars/avatars/u-2/updater.png',
    },
  ],
  activeTemplates: [...baseTemplates],
  activeStatuses: [...baseStatuses],
  allStatuses: vi.fn(() => [
    {
      id: 'st-1',
      code: 'open',
      name: 'Open',
      sort_order: 1,
      deleted_at: null,
    },
  ]),
  statusById: vi.fn(() => ({ id: 'st-1', name: 'Open' })),
  activeFieldsFor: vi.fn(() => []),
  enumDictionaryFor: vi.fn(() => undefined),
  enumItemsFor: vi.fn(() => []),
  enumKnownItemsFor: vi.fn(() => []),
  enumItemCreateLoadingFor: vi.fn(() => false),
  enumItemSearchLoadingFor: vi.fn(() => false),
  enumVersionFor: vi.fn(() => undefined),
  loadUsers: vi.fn(async () => {}),
  loadEnumItemsFor: vi.fn(async () => {}),
  searchEnumItemsFor: vi.fn(async () => []),
  loadConfig: vi.fn(async () => {}),
  loadFieldsFor: vi.fn(async () => {}),
  updateTask: vi.fn(async () => selectedTask),
  updateTaskTitle: vi.fn(async () => selectedTask),
  updateTaskStatus: vi.fn(async () => selectedTask),
  updateTaskDescription: vi.fn(async () => selectedTask),
  listTaskChangeHistory: vi.fn(async () => ({ items: [] })),
  updateTaskFieldValue: vi.fn(async () => ({})),
  createSubtask: vi.fn(async () => ({})),
  selectTask: vi.fn(async () => {}),
})

const chatStoreMock = {
  showToast: vi.fn(),
}

vi.mock('@/stores/tasks', () => ({
  useTasksStore: () => tasksStoreMock,
}))

vi.mock('@/stores/chat', () => ({
  useChatStore: () => chatStoreMock,
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    user: {
      id: 'u-1',
      email: 'u-1@example.com',
      displayName: 'User 1',
    },
  }),
}))

vi.mock('@/platform', () => ({
  getPlatformOrNull: platformMocks.getPlatformOrNull,
  initPlatform: platformMocks.initPlatform,
}))

vi.mock('@/services/taskPdfExport', () => ({
  exportTaskToPdfBlob: platformMocks.exportTaskToPdfBlob,
}))

vi.mock('@/composables/useTaskDescriptionCollab', () => ({
  useTaskDescriptionCollab: (params: { onRoomReplaced: (markdown: string) => void }) => {
    onRoomReplaced = params.onRoomReplaced
    return {
      doc: shallowRef(liveDoc ?? {}),
      provider: shallowRef(liveDoc ? null : { awareness: { states: new Map() } }),
      subscribeError: ref(''),
      serverMarkdown: ref<string | null>(null),
      allowLocalDraftSeed: ref(!liveDoc),
      hasRemotePeers: ref(false),
      hasSyncedContent: liveDoc ? liveSynced : ref(false),
      waitingForInitialSync: liveDoc ? computed(() => !liveSynced.value) : ref(false),
      sessionUserIds,
    }
  },
}))

function mountTaskCard() {
  return mount(TaskCard, {
    attachTo: liveDoc ? document.body : undefined,
    props: { templateFilter: null },
    global: {
      stubs: {
        TaskFieldInput: true,
        UserAvatar: true,
        TaskAttachments: true,
        TaskComments: true,
        TaskAnalytic: true,
        TaskCoder: true,
        TaskDescriptionEditor: liveDoc ? false : {
          name: 'TaskDescriptionEditor',
          props: ['modelValue'],
          emits: ['update:modelValue', 'localEdit', 'blur'],
          template: '<textarea data-testid="description-stub" :value="modelValue" @input="$emit(\'localEdit\', $event.target.value); $emit(\'update:modelValue\', $event.target.value)" @blur="$emit(\'blur\')" />',
        },
      },
    },
  })
}

async function openSyncedTask(source: string) {
  const doc = new Y.Doc()
  liveDoc = doc
  tasksStoreMock.selectedTask = { ...selectedTask, description: source }
  const wrapper = mountTaskCard()
  await vi.waitFor(() => expect(wrapper.findComponent({ name: 'EditorContent' }).exists()).toBe(true))
  Y.applyUpdate(doc, createTaskDescriptionSnapshot(source), 'remote-snapshot')
  liveSynced.value = true
  await flushPromises()
  const editor = wrapper.getComponent({ name: 'EditorContent' }).props('editor') as Editor
  return { wrapper, editor, doc }
}

describe('TaskCard', () => {
  it('preserves the saved source when opening, syncing, focusing and closing the real editor', async () => {
    vi.useFakeTimers()
    const source = '* item\r\n* next'
    const { wrapper, editor, doc } = await openSyncedTask(source)
    try {
      expect(editor.getText()).toContain('item')
      editor.view.focus()
      editor.view.dom.blur()
      await vi.advanceTimersByTimeAsync(11_000)
      expect(wrapper.getComponent({ name: 'TaskDescriptionEditor' }).props('modelValue')).toBe(source)
    } finally {
      wrapper.unmount()
      doc.destroy()
      vi.useRealTimers()
    }
    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
  })

  it('saves rendered formatting and text only from the editing tab, including undo and redo', async () => {
    vi.useFakeTimers()
    const writer = await openSyncedTask('* item')
    const viewer = await openSyncedTask('* item')
    try {
      writer.editor.commands.selectAll()
      expect(writer.editor.commands.toggleBold()).toBe(true)
      expect(writer.editor.commands.undo()).toBe(true)
      await vi.advanceTimersByTimeAsync(1000)
      expect(writer.wrapper.getComponent({ name: 'TaskDescriptionEditor' }).props('modelValue')).toBe('* item')
      expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()

      expect(writer.editor.commands.redo()).toBe(true)
      Y.applyUpdate(viewer.doc, Y.encodeStateAsUpdate(writer.doc), 'remote')
      await flushPromises()
      expect(viewer.editor.getHTML()).toContain('<strong>item</strong>')
      viewer.wrapper.getComponent({ name: 'TaskDescriptionEditor' }).vm.$emit('blur')
      expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1000)
      expect(tasksStoreMock.updateTaskDescription.mock.calls).toEqual([['task-1', '- **item**', { baseDescription: '* item' }]])

      expect(writer.editor.isDestroyed).toBe(false)
      let textStart = 0
      writer.editor.state.doc.descendants((node, pos) => {
        if (node.text === 'item') textStart = pos
      })
      expect(textStart).toBeGreaterThan(0)
      writer.editor.view.dispatch(writer.editor.state.tr.insertText('new ', textStart, textStart))
      expect(writer.editor.getText()).toContain('new item')
      await vi.advanceTimersByTimeAsync(1000)
      expect(tasksStoreMock.updateTaskDescription).toHaveBeenCalledTimes(2)
      expect(tasksStoreMock.updateTaskDescription).toHaveBeenLastCalledWith('task-1', '- **new item**', { baseDescription: '- **item**' })
    } finally {
      writer.wrapper.unmount()
      viewer.wrapper.unmount()
      writer.doc.destroy()
      viewer.doc.destroy()
      vi.useRealTimers()
    }
    expect(tasksStoreMock.updateTaskDescription).toHaveBeenCalledTimes(2)
  })

  it('autosaves a rich-text paste once while the second viewer displays it', async () => {
    vi.useFakeTimers()
    const writer = await openSyncedTask('original')
    const viewer = await openSyncedTask('original')
    try {
      writer.editor.commands.selectAll()
      await writer.wrapper.get('.ProseMirror').trigger('paste', {
        clipboardData: { files: [], getData: (type: string) => type === 'text/plain' ? 'pasted text' : '' },
      })
      Y.applyUpdate(viewer.doc, Y.encodeStateAsUpdate(writer.doc), 'remote')
      await flushPromises()
      expect(viewer.editor.getText()).toBe('pasted text')
      expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1000)
    } finally {
      writer.wrapper.unmount()
      viewer.wrapper.unmount()
      writer.doc.destroy()
      viewer.doc.destroy()
      vi.useRealTimers()
    }
    expect(tasksStoreMock.updateTaskDescription.mock.calls).toEqual([['task-1', 'pasted text', { baseDescription: 'original' }]])
  })

  it('saves a deliberate source-only list marker change', async () => {
    vi.useFakeTimers()
    const { wrapper, doc } = await openSyncedTask('* item')
    try {
      await wrapper.get('[data-testid="task-description-tab-markdown"]').trigger('click')
      const input = wrapper.get<HTMLTextAreaElement>('[data-testid="task-description-markdown-input"]')
      expect(input.element.value).toBe('* item')
      await input.setValue('- item')
      await vi.advanceTimersByTimeAsync(11_000)
      expect(tasksStoreMock.updateTaskDescription.mock.calls).toEqual([['task-1', '- item', { baseDescription: '* item' }]])
    } finally {
      wrapper.unmount()
      doc.destroy()
      vi.useRealTimers()
    }
  })

  it('preserves a link-definition-only source when switching back to Rendered', async () => {
    vi.useFakeTimers()
    const { wrapper, editor, doc } = await openSyncedTask('old')
    try {
      const source = '[ref]: https://example.org'
      await wrapper.get('[data-testid="task-description-tab-markdown"]').trigger('click')
      await wrapper.get('[data-testid="task-description-markdown-input"]').setValue(source)
      await wrapper.get('[data-testid="task-description-tab-rendered"]').trigger('click')
      await vi.advanceTimersByTimeAsync(1000)
      expect(editor.getText().trim()).toBe(source)
      expect(tasksStoreMock.updateTaskDescription.mock.calls).toEqual([['task-1', source, { baseDescription: 'old' }]])
    } finally {
      wrapper.unmount()
      doc.destroy()
      vi.useRealTimers()
    }
  })

  it('collapses the description without losing the Markdown tab or interrupting autosave', async () => {
    vi.useFakeTimers()
    const { wrapper, doc } = await openSyncedTask('original')
    try {
      const toggle = wrapper.get('[data-testid="task-description-toggle"]')
      const content = wrapper.get(`#${toggle.attributes('aria-controls')}`)
      expect(toggle.text()).toBe('Collapse')
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(content.isVisible()).toBe(true)

      await wrapper.get('[data-testid="task-description-tab-markdown"]').trigger('click')
      const input = wrapper.get<HTMLTextAreaElement>('[data-testid="task-description-markdown-input"]')
      await input.setValue('my draft')
      await toggle.trigger('click')
      expect(toggle.text()).toBe('Expand')
      expect(toggle.attributes('aria-expanded')).toBe('false')
      expect(content.isVisible()).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      expect(tasksStoreMock.updateTaskDescription.mock.calls).toEqual([['task-1', 'my draft', { baseDescription: 'original' }]])

      await toggle.trigger('click')
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(input.isVisible()).toBe(true)
      expect(input.element.value).toBe('my draft')
    } finally {
      wrapper.unmount()
      doc.destroy()
      vi.useRealTimers()
    }
  })

  it('retains a conflicting draft until its author reviews the saved version', async () => {
    vi.useFakeTimers()
    const wrapper = mountTaskCard()
    try {
      tasksStoreMock.updateTaskDescription.mockRejectedValueOnce(
        new TasksApiConflictError('The saved description changed', 409, { latest_description: 'saved externally' }),
      )
      await wrapper.get('[data-testid="description-stub"]').setValue('my version')
      await vi.advanceTimersByTimeAsync(11_000)
      const alert = wrapper.get('[role="alert"]')
      expect(alert.text()).toContain('saved externally')
      expect(tasksStoreMock.updateTaskDescription).toHaveBeenCalledTimes(1)
      await alert.get('button').trigger('click')
      expect(tasksStoreMock.updateTaskDescription).toHaveBeenLastCalledWith('task-1', 'my version', { baseDescription: 'saved externally' })
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('retries a failed local edit and stops after acknowledgment', async () => {
    vi.useFakeTimers()
    const wrapper = mountTaskCard()
    try {
      tasksStoreMock.updateTaskDescription.mockRejectedValueOnce(new Error('Disconnected'))
      await wrapper.get('[data-testid="description-stub"]').setValue('edited here')
      await vi.advanceTimersByTimeAsync(800)
      expect(wrapper.text()).toContain('Disconnected. Retrying...')
      await vi.advanceTimersByTimeAsync(12_000)
      expect(tasksStoreMock.updateTaskDescription.mock.calls).toEqual([
        ['task-1', 'edited here', { baseDescription: selectedTask.description }],
        ['task-1', 'edited here', { baseDescription: selectedTask.description }],
      ])
      expect(wrapper.text()).not.toContain('Retrying...')
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('displays snapshots and edits from a departing peer without saving them', async () => {
    const wrapper = mountTaskCard()
    const editor = wrapper.getComponent({ name: 'TaskDescriptionEditor' })
    for (const revision of ['cached revision', 'newer shared revision']) {
      editor.vm.$emit('update:modelValue', revision)
      await flushPromises()
      editor.vm.$emit('blur')
    }
    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
    editor.vm.$emit('update:modelValue', 'live edit from a departing peer')
    await flushPromises()
    wrapper.unmount()
    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
  })

  it('retains an unsaved draft when a reconnect replaces the room and avoids saving over it', async () => {
    const wrapper = mountTaskCard()
    const editor = wrapper.get('[data-testid="description-stub"]')
    await editor.setValue('my pending draft')
    onRoomReplaced('new shared revision')
    await flushPromises()
    expect((editor.element as HTMLTextAreaElement).value).toBe('new shared revision')
    expect((wrapper.get('textarea[readonly]').element as HTMLTextAreaElement).value).toBe('my pending draft')
    await editor.trigger('blur')
    wrapper.unmount()
    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
  })

  it('counts viewers once, puts me first and updates when a session leaves', async () => {
    const wrapper = mountTaskCard()
    sessionUserIds.value = ['u-2', 'u-1', 'u-1']
    await flushPromises()
    const roster = () => wrapper.get('[data-testid="task-active-collaborators"]').text()
    expect(roster()).toBe('active collaborators (2): me (2 sessions), Updater User')
    sessionUserIds.value = ['u-2', 'u-1']
    await flushPromises()
    expect(roster()).toBe('active collaborators (2): me, Updater User')
    sessionUserIds.value = ['u-1']
    await flushPromises()
    expect(roster()).toBe('active collaborators (1): me')
    wrapper.unmount()
  })

  beforeEach(() => {
    liveDoc = undefined
    liveSynced.value = false
    sessionUserIds.value = null
    analyticsMock.enabled = false
    storage.clear()
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboardWriteText },
      configurable: true,
    })
    const platform = {
      files: {
        saveBlob: vi.fn(async () => ({ saved: true })),
      },
    }
    platformMocks.getPlatformOrNull.mockReturnValue(platform)
    platformMocks.initPlatform.mockResolvedValue(platform)
    platformMocks.exportTaskToPdfBlob.mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }))
    tasksStoreMock.activeTemplates = [...baseTemplates]
    tasksStoreMock.activeStatuses = [...baseStatuses]
    tasksStoreMock.createSubtask.mockImplementation(async () => ({}))
    tasksStoreMock.selectedTask = {
      ...selectedTask,
      description: '**old** description',
      subtasks: [],
    }
  })

  it('mounts Analytic and Coder only after enabled capabilities are known', async () => {
    const wrapper = mountTaskCard()
    expect(wrapper.find('task-analytic-stub').exists()).toBe(false)
    expect(wrapper.find('task-coder-stub').exists()).toBe(false)
    analyticsMock.enabled = true
    await flushPromises()
    expect(wrapper.get('task-analytic-stub').attributes('taskid')).toBe('task-1')
    expect(wrapper.get('task-coder-stub').attributes('taskid')).toBe('task-1')
    analyticsMock.enabled = false
    await flushPromises()
    expect(wrapper.find('task-analytic-stub').exists()).toBe(false)
    expect(wrapper.find('task-coder-stub').exists()).toBe(false)
  })

  it('opens the description expanded when switching tasks', async () => {
    const wrapper = mountTaskCard()
    await wrapper.get('[data-testid="task-description-toggle"]').trigger('click')
    tasksStoreMock.selectedTask = { ...selectedTask, id: 'task-2', description: 'second task' }
    await flushPromises()

    expect(wrapper.get('[data-testid="task-description-toggle"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="description-stub"]').element.value).toBe('second task')
    wrapper.unmount()
  })

  it('shows rendered/markdown tabs in always-on description editor', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: {
            template: '<div>Rendered Markdown</div>',
          },
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Rendered')
    expect(wrapper.text()).toContain('Markdown')
    expect(wrapper.text()).not.toContain('Edit')
  })

  it('uses theme text token for the task status select', async () => {
    const wrapper = mountTaskCard()
    await flushPromises()

    expect(wrapper.get('select.field-select').classes()).toContain('text-app-text')
  })

  it('autosaves trimmed markdown description without edit mode', async () => {
    vi.useFakeTimers()
    const wrapper = mountTaskCard()
    await flushPromises()

    await wrapper.get('[data-testid="description-stub"]').setValue('  ## Edited\\n\\nBody  ')
    vi.advanceTimersByTime(900)
    await flushPromises()

    expect(tasksStoreMock.updateTaskDescription).toHaveBeenCalledWith('task-1', '## Edited\\n\\nBody', { baseDescription: selectedTask.description })
    vi.useRealTimers()
  })

  it('sends null description when markdown is empty', async () => {
    vi.useFakeTimers()
    const wrapper = mountTaskCard()
    await flushPromises()

    await wrapper.get('[data-testid="description-stub"]').setValue('   ')
    vi.advanceTimersByTime(900)
    await flushPromises()

    expect(tasksStoreMock.updateTaskDescription).toHaveBeenCalledWith('task-1', null, { baseDescription: selectedTask.description })
    vi.useRealTimers()
  })

  it('does not save unchanged description on blur', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: {
            props: ['modelValue'],
            emits: ['update:modelValue', 'blur'],
            template: '<textarea data-testid="description-stub" :value="modelValue" @blur="$emit(\'blur\')" />',
          },
        },
      },
    })
    await flushPromises()

    await wrapper.get('[data-testid="description-stub"]').trigger('blur')
    await flushPromises()

    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
  })

  it('does not save unchanged description when switching tasks', async () => {
    mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template: '<textarea data-testid="description-stub" :value="modelValue" />',
          },
        },
      },
    })
    await flushPromises()

    tasksStoreMock.selectedTask = {
      ...selectedTask,
      id: 'task-2',
      public_id: 'TASK-2',
      description: 'second task',
      subtasks: [],
    }
    await flushPromises()

    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
  })

  it('does not save unchanged description on unmount', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template: '<textarea data-testid="description-stub" :value="modelValue" />',
          },
        },
      },
    })
    await flushPromises()

    wrapper.unmount()
    await flushPromises()

    expect(tasksStoreMock.updateTaskDescription).not.toHaveBeenCalled()
  })

  it('creates subtask with trimmed markdown description', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template: '<textarea data-testid="description-stub" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
        },
      },
    })
    await flushPromises()

    const addSubtaskButton = wrapper.findAll('button').find(button => button.text() === '+ Add subtask')
    expect(addSubtaskButton).toBeTruthy()
    await addSubtaskButton!.trigger('click')
    await flushPromises()

    await wrapper.get('input[placeholder="Subtask title"]').setValue('Subtask A')
    await wrapper.get('[data-testid="description-stub"]').setValue('  - one\\n- two  ')
    const createButton = wrapper.findAll('button').find(button => button.text() === 'Create subtask')
    expect(createButton).toBeTruthy()
    await createButton!.trigger('click')
    await flushPromises()

    expect(tasksStoreMock.createSubtask).toHaveBeenCalledWith('task-1', expect.objectContaining({
      template_id: 'tpl-1',
      status_id: 'st-1',
      description: '- one\\n- two',
    }))
  })

  it('restores saved subtask title and description on reopen without restoring template or status', async () => {
    saveSubtaskCreateDraft({
      title: 'Recovered subtask',
      description: 'Recovered subtask description',
    })
    const wrapper = mountTaskCard()
    await flushPromises()

    const addSubtaskButton = wrapper.findAll('button').find(button => button.text() === '+ Add subtask')
    expect(addSubtaskButton).toBeTruthy()
    await addSubtaskButton!.trigger('click')
    await flushPromises()

    expect((wrapper.get('input[placeholder="Subtask title"]').element as HTMLInputElement).value).toBe('Recovered subtask')
    expect((wrapper.get('[data-testid="description-stub"]').element as HTMLTextAreaElement).value).toBe('Recovered subtask description')
    expect((wrapper.findAll('select')[1].element as HTMLSelectElement).value).toBe('st-1')

    const templateButton = wrapper.findAll('button').find(button => button.text() === 'TASK')
    const secondTemplateButton = wrapper.findAll('button').find(button => button.text() === 'BUG')
    expect(templateButton?.classes()).toContain('bg-accent')
    expect(secondTemplateButton?.classes()).not.toContain('bg-accent')
  })

  it('saves subtask draft when title and description change', async () => {
    const wrapper = mountTaskCard()
    await flushPromises()

    const addSubtaskButton = wrapper.findAll('button').find(button => button.text() === '+ Add subtask')
    expect(addSubtaskButton).toBeTruthy()
    await addSubtaskButton!.trigger('click')
    await flushPromises()

    await wrapper.get('input[placeholder="Subtask title"]').setValue('Draft subtask')
    await wrapper.get('[data-testid="description-stub"]').setValue('Draft subtask description')
    await flushPromises()

    expect(loadSubtaskCreateDraft()).toEqual({
      title: 'Draft subtask',
      description: 'Draft subtask description',
      stagedAttachments: [],
    })
  })

  it('clears the subtask draft on create', async () => {
    saveSubtaskCreateDraft({
      title: 'Old subtask',
      description: 'Old subtask description',
    })
    const wrapper = mountTaskCard()
    await flushPromises()

    const addSubtaskButton = wrapper.findAll('button').find(button => button.text() === '+ Add subtask')
    expect(addSubtaskButton).toBeTruthy()
    await addSubtaskButton!.trigger('click')
    await flushPromises()

    const createButton = wrapper.findAll('button').find(button => button.text() === 'Create subtask')
    expect(createButton).toBeTruthy()
    await createButton!.trigger('click')
    await flushPromises()

    expect(loadSubtaskCreateDraft()).toEqual({
      title: '',
      description: '',
      stagedAttachments: [],
    })
  })

  it('clears the subtask draft on cancel', async () => {
    const wrapper = mountTaskCard()
    await flushPromises()

    const addSubtaskButton = wrapper.findAll('button').find(button => button.text() === '+ Add subtask')
    expect(addSubtaskButton).toBeTruthy()
    await addSubtaskButton!.trigger('click')
    await flushPromises()

    await wrapper.get('input[placeholder="Subtask title"]').setValue('Cancel subtask')
    await wrapper.get('[data-testid="description-stub"]').setValue('Cancel subtask description')
    await flushPromises()

    const cancelButton = wrapper.findAll('button').find(button => button.text() === 'Cancel')
    expect(cancelButton).toBeTruthy()
    await cancelButton!.trigger('click')
    await flushPromises()

    expect(loadSubtaskCreateDraft()).toEqual({
      title: '',
      description: '',
      stagedAttachments: [],
    })
  })

  it('keeps the subtask draft when create fails', async () => {
    tasksStoreMock.createSubtask.mockRejectedValueOnce(new Error('boom'))
    const wrapper = mountTaskCard()
    await flushPromises()

    const addSubtaskButton = wrapper.findAll('button').find(button => button.text() === '+ Add subtask')
    expect(addSubtaskButton).toBeTruthy()
    await addSubtaskButton!.trigger('click')
    await flushPromises()

    await wrapper.get('input[placeholder="Subtask title"]').setValue('Retry subtask')
    await wrapper.get('[data-testid="description-stub"]').setValue('Retry subtask description')
    const createButton = wrapper.findAll('button').find(button => button.text() === 'Create subtask')
    expect(createButton).toBeTruthy()
    await createButton!.trigger('click')
    await flushPromises()

    expect(loadSubtaskCreateDraft()).toEqual({
      title: 'Retry subtask',
      description: 'Retry subtask description',
      stagedAttachments: [],
    })
  })

  it('renders a single subtask assignee avatar and username in the right-side assignee list', async () => {
    tasksStoreMock.selectedTask = {
      ...selectedTask,
      subtasks: [
        {
          id: 'sub-1',
          public_id: 'TASK-2',
          template_id: 'tpl-1',
          template_snapshot_prefix: 'TASK',
          sequence_number: 2,
          title: 'Assigned child',
          description: null,
          status_id: 'st-1',
          parent_task_id: 'task-1',
          created_by: 'u-1',
          updated_by: 'u-1',
          created_at: '2026-03-10T12:05:00Z',
          updated_at: '2026-03-10T12:05:00Z',
          assignees: [
            {
              id: 'u-2',
              display_name: 'Updater User',
              email: 'updater@example.com',
              avatar_url: '/api/public/avatars/avatars/u-2/updater.png',
            },
          ],
        },
      ],
    }

    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: true,
          UserAvatar: {
            props: ['userId', 'displayName', 'avatarUrl', 'size'],
            template: '<div class="user-avatar-stub" :data-user-id="userId" :data-display-name="displayName" :data-avatar-url="avatarUrl" :data-size="size" />',
          },
        },
      },
    })
    await flushPromises()

    const assigneeBlock = wrapper.get('[data-testid="subtask-assignee-sub-1"]')
    const avatars = assigneeBlock.findAll('.user-avatar-stub')
    expect(avatars).toHaveLength(1)
    expect(avatars[0].attributes('data-user-id')).toBe('u-2')
    expect(avatars[0].attributes('data-display-name')).toBe('Updater User')
    expect(avatars[0].attributes('data-avatar-url')).toBe('/api/public/avatars/avatars/u-2/updater.png')
    expect(avatars[0].attributes('data-size')).toBe('xs')
    expect(assigneeBlock.text()).toContain('Updater User')
  })

  it('falls back to assignee email for avatar label and username when display name is empty', async () => {
    tasksStoreMock.selectedTask = {
      ...selectedTask,
      subtasks: [
        {
          id: 'sub-2',
          public_id: 'TASK-3',
          template_id: 'tpl-1',
          template_snapshot_prefix: 'TASK',
          sequence_number: 3,
          title: 'Assigned child',
          description: null,
          status_id: 'st-1',
          parent_task_id: 'task-1',
          created_by: 'u-1',
          updated_by: 'u-1',
          created_at: '2026-03-10T12:06:00Z',
          updated_at: '2026-03-10T12:06:00Z',
          assignees: [
            {
              id: 'u-3',
              display_name: '',
              email: 'fallback@example.com',
              avatar_url: '',
            },
          ],
        },
      ],
    }

    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: true,
          UserAvatar: {
            props: ['userId', 'displayName', 'avatarUrl', 'size'],
            template: '<div class="user-avatar-stub" :data-display-name="displayName" />',
          },
        },
      },
    })
    await flushPromises()

    const assigneeBlock = wrapper.get('[data-testid="subtask-assignee-sub-2"]')
    expect(assigneeBlock.text()).toContain('fallback@example.com')
    expect(assigneeBlock.get('.user-avatar-stub').attributes('data-display-name')).toBe('fallback@example.com')
  })

  it('renders multiple assignee avatar-and-username pairs with comma separators and overflow marker', async () => {
    tasksStoreMock.selectedTask = {
      ...selectedTask,
      subtasks: [
        {
          id: 'sub-3',
          public_id: 'TASK-4',
          template_id: 'tpl-1',
          template_snapshot_prefix: 'TASK',
          sequence_number: 4,
          title: 'Multi-assigned child',
          description: null,
          status_id: 'st-1',
          parent_task_id: 'task-1',
          created_by: 'u-1',
          updated_by: 'u-1',
          created_at: '2026-03-10T12:07:00Z',
          updated_at: '2026-03-10T12:07:00Z',
          assignees: [
            { id: 'u-1', display_name: 'Creator User', email: 'creator@example.com', avatar_url: '' },
            { id: 'u-2', display_name: 'Updater User', email: 'updater@example.com', avatar_url: '' },
            { id: 'u-3', display_name: '', email: 'third@example.com', avatar_url: '' },
            { id: 'u-4', display_name: 'Fourth User', email: 'fourth@example.com', avatar_url: '' },
          ],
        },
      ],
    }

    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: true,
          UserAvatar: {
            props: ['userId', 'displayName'],
            template: '<div class="user-avatar-stub" :data-user-id="userId" :data-display-name="displayName" />',
          },
        },
      },
    })
    await flushPromises()

    const assigneeBlock = wrapper.get('[data-testid="subtask-assignee-sub-3"]')
    const avatars = assigneeBlock.findAll('.user-avatar-stub')
    expect(avatars).toHaveLength(3)
    expect(avatars[0].attributes('data-user-id')).toBe('u-1')
    expect(avatars[1].attributes('data-user-id')).toBe('u-2')
    expect(avatars[2].attributes('data-user-id')).toBe('u-3')
    expect(wrapper.get('[data-testid="subtask-assignee-overflow-sub-3"]').text()).toBe('...')
    expect(assigneeBlock.text()).toContain('Creator User')
    expect(assigneeBlock.text()).toContain('Updater User')
    expect(assigneeBlock.text()).toContain('third@example.com')
    expect(assigneeBlock.text()).toContain(',')
    expect(assigneeBlock.text()).toContain('...')
  })

  it('hides the subtask assignee block when no assignee is attached', async () => {
    tasksStoreMock.selectedTask = {
      ...selectedTask,
      subtasks: [
        {
          id: 'sub-4',
          public_id: 'TASK-5',
          template_id: 'tpl-1',
          template_snapshot_prefix: 'TASK',
          sequence_number: 5,
          title: 'Unassigned child',
          description: null,
          status_id: 'st-1',
          parent_task_id: 'task-1',
          created_by: 'u-1',
          updated_by: 'u-1',
          created_at: '2026-03-10T12:08:00Z',
          updated_at: '2026-03-10T12:08:00Z',
          assignees: [],
        },
      ],
    }

    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: true,
          UserAvatar: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="subtask-assignee-sub-4"]').exists()).toBe(false)
  })

  it('renders creator and updater metadata in the footer', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: true,
          UserAvatar: {
            props: ['userId', 'displayName', 'avatarUrl', 'size'],
            template: '<div class="user-avatar-stub" :data-user-id="userId" :data-display-name="displayName" :data-avatar-url="avatarUrl" :data-size="size" />',
          },
        },
      },
    })
    await flushPromises()

    const footer = wrapper.findAll('.user-avatar-stub')
    expect(footer).toHaveLength(2)
    expect(footer[0].attributes('data-user-id')).toBe('u-1')
    expect(footer[0].attributes('data-display-name')).toBe('Creator User')
    expect(footer[0].attributes('data-avatar-url')).toBe('/api/public/avatars/avatars/u-1/creator.png')
    expect(wrapper.text()).toContain('Creator User')
    expect(wrapper.text()).toContain('Updater User')
    expect(wrapper.text()).toMatch(/3\/10\/2026|2026-03-10/)
  })

  it('removes the legacy description history modal control', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="task-description-history-toggle"]').exists()).toBe(false)
    expect(document.body.querySelector('[data-testid="task-description-restore-modal"]')).toBeNull()
  })

  it('exports the current task to PDF and saves it through the platform adapter', async () => {
    const wrapper = mount(TaskCard, {
      props: { templateFilter: null },
      global: {
        stubs: {
          TaskFieldInput: true,
          UserAvatar: true,
          TaskAttachments: true,
          TaskComments: true,
        TaskAnalytic: true,
          TaskDescriptionEditor: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template: '<textarea data-testid="description-stub" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
        },
      },
    })
    await flushPromises()

    await wrapper.get('[data-testid="description-stub"]').setValue('## Exported body')
    await wrapper.get('[data-testid="task-export-pdf"]').trigger('click')
    await flushPromises()

    expect(platformMocks.exportTaskToPdfBlob).toHaveBeenCalledWith({
      public_id: 'TASK-1',
      title: 'Initial title',
      description: '## Exported body',
    })
    const platform = platformMocks.getPlatformOrNull.mock.results[0]?.value
    expect(platform.files.saveBlob).toHaveBeenCalledWith(expect.objectContaining({
      suggestedName: 'TASK-1.pdf',
      mimeType: 'application/pdf',
    }))
  })

  it('copies the canonical task URL using the current browser host', async () => {
    const wrapper = mountTaskCard()
    await flushPromises()

    await wrapper.get('[data-testid="task-copy-url"]').trigger('click')

    expect(clipboardWriteText).toHaveBeenCalledWith(
      `${window.location.protocol}//${window.location.host}/tasks/task-1`,
    )
    expect(chatStoreMock.showToast).toHaveBeenCalledWith('Task URL copied.')
  })
})
