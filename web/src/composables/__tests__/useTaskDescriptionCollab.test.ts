import { defineComponent, nextTick, reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { Editor } from '@tiptap/core'
import { createPinia, setActivePinia } from 'pinia'
import TaskDescriptionEditor from '@/components/tasks/TaskDescriptionEditor.vue'
import TaskDescriptionRichEditor from '@/components/tasks/TaskDescriptionRichEditor.vue'
import * as taskSchema from '@/editor/taskDescriptionSchema'
import type { RichTextSeedProposal } from '@/composables/useRichTextCollab'
import { ErrorCode, TaskDescriptionCollabMessageKind, type TaskDescriptionCollabMessage, type TaskDescriptionCollabSubscribeResponse } from '@/shared/proto/packets_pb'
import type { ProtocolErrorHandler } from '@/stores/ws'
import { useTaskDescriptionCollab } from '@/composables/useTaskDescriptionCollab'

type SubscribeResponse = Pick<TaskDescriptionCollabSubscribeResponse, 'taskId' | 'persistedMarkdown' | 'subscriberCount' | 'canInitialize'> & { roomSnapshot?: Uint8Array; seedToken?: string }
type CollabMessage = Pick<TaskDescriptionCollabMessage, 'taskId' | 'kind' | 'payload'> & { sessionUserIds?: string[] }
const mockState = vi.hoisted(() => ({
  onSubscribeResponse: null as ((payload: SubscribeResponse) => void) | null,
  onMessage: null as ((payload: CollabMessage) => void) | null,
  onError: null as ProtocolErrorHandler | null,
}))

const mockWsStore = vi.hoisted(() => ({
  state: 'LIVE_SYNCED' as
    | 'DISCONNECTED'
    | 'CONNECTING'
    | 'WS_CONNECTED'
    | 'HELLO_SENT'
    | 'HELLO_COMPLETE'
    | 'AUTH_SENT'
    | 'AUTH_COMPLETE'
    | 'BOOTSTRAPPING'
    | 'LIVE_SYNCED'
    | 'RECOVERING_GAP'
    | 'STALE_REBOOTSTRAP',
  sendTaskDescriptionCollabSubscribe: vi.fn<(taskId: string, proposal?: RichTextSeedProposal) => string | null>(() => 'req-subscribe'),
  sendTaskDescriptionCollabUnsubscribe: vi.fn<(taskId: string) => string>(() => 'req-unsubscribe'),
  onProtocolError: (cb: ProtocolErrorHandler) => {
    mockState.onError = cb
    return () => { mockState.onError = null }
  },
  sendTaskDescriptionCollabMessage: vi.fn<(taskId: string, kind: TaskDescriptionCollabMessageKind, payload: Uint8Array) => string>(() => 'req-message'),
  onTaskDescriptionCollabSubscribeResponse: vi.fn<(cb: (payload: SubscribeResponse) => void) => void>((cb) => {
    mockState.onSubscribeResponse = cb
  }),
  onTaskDescriptionCollabMessage: vi.fn<(cb: (payload: CollabMessage) => void) => void>((cb) => {
    mockState.onMessage = cb
  }),
}))

vi.mock('@/stores/ws', () => ({
  useWsStore: () => reactive(mockWsStore),
}))

function mountHost(renderEditor = false, userId = 'user-1', onRoomReplaced?: (markdown: string) => void) {
  let collabState: ReturnType<typeof useTaskDescriptionCollab> | null = null
  const taskId = ref('task-1')
  const Host = defineComponent({
    components: { TaskDescriptionEditor },
    setup() {
      const user = ref({
        id: userId,
        name: userId,
        color: '#60a5fa',
      })
      collabState = useTaskDescriptionCollab({ taskId, user, onRoomReplaced })
      return { ...collabState, user, markdown: ref('**saved**') }
    },
    template: renderEditor
      ? `<TaskDescriptionEditor v-model="markdown" :collab-doc="doc" :collab-provider="provider" :collab-user="user"
            :waiting-for-initial-sync="waitingForInitialSync" :has-synced-content="hasSyncedContent"
            :collab-has-remote-peers="hasRemotePeers" :allow-local-draft-seed="allowLocalDraftSeed" />`
      : '<div />',
  })

  const wrapper = mount(Host, { attachTo: document.body, global: { stubs: { TaskDescriptionRichEditor } } })
  return {
    taskId,
    wrapper,
    reply: mockState.onSubscribeResponse!,
    message: mockState.onMessage!,
    getCollabState() {
      if (!collabState) throw new Error('collab state is not initialized')
      return collabState
    },
  }
}

describe('useTaskDescriptionCollab', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockState.onSubscribeResponse = null
    mockState.onMessage = null
    mockWsStore.state = 'LIVE_SYNCED'
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('seeds persisted markdown for the first subscriber and requests peer state', async () => {
    const { wrapper, getCollabState } = mountHost()
    await nextTick()

    mockState.onSubscribeResponse?.({
      taskId: 'task-1',
      persistedMarkdown: 'aabb',
      subscriberCount: 1,
      roomSnapshot: new Uint8Array(),
    })
    await vi.advanceTimersByTimeAsync(260)

    expect(getCollabState().serverMarkdown.value).toBe('aabb')
    const syncSends = mockWsStore.sendTaskDescriptionCollabMessage.mock.calls.filter(
      (call) => call[1] === TaskDescriptionCollabMessageKind.SYNC,
    )
    expect(syncSends.length).toBeGreaterThan(0)
    expect((syncSends[0][2] as Uint8Array)[3]).toBe(2)

    wrapper.unmount()
  })

  it('does not seed persisted markdown from an additional subscriber without a room snapshot', async () => {
    const { wrapper, getCollabState } = mountHost()
    await nextTick()

    mockState.onSubscribeResponse?.({
      taskId: 'task-1',
      persistedMarkdown: 'aabb',
      subscriberCount: 2,
      roomSnapshot: new Uint8Array(),
    })
    await vi.advanceTimersByTimeAsync(260)

    expect(getCollabState().serverMarkdown.value).toBeNull()
    expect(getCollabState().allowLocalDraftSeed.value).toBe(false)
    expect(getCollabState().hasRemotePeers.value).toBe(true)
    expect(getCollabState().subscriberCount.value).toBe(2)
    const syncSends = mockWsStore.sendTaskDescriptionCollabMessage.mock.calls.filter(
      (call) => call[1] === TaskDescriptionCollabMessageKind.SYNC,
    )
    expect(syncSends.length).toBeGreaterThan(0)
    expect((syncSends[0][2] as Uint8Array)[3]).toBe(2)

    wrapper.unmount()
  })

  it('uses the latest room membership for the lock and clears it on disconnect and navigation', async () => {
    const { wrapper, getCollabState, taskId } = mountHost()
    const state = getCollabState()
    const members = (ids: string[], task = 'task-1') => mockState.onMessage?.({
      taskId: task, kind: TaskDescriptionCollabMessageKind.MEMBERS, payload: new Uint8Array(), sessionUserIds: ids,
    })
    members(['user-1', 'user-1'])
    mockState.onSubscribeResponse?.({ taskId: 'task-1', persistedMarkdown: '', subscriberCount: 1 })
    state.provider.value!.awareness.setLocalStateField('cursor', null)
    expect(state.hasRemotePeers.value).toBe(true)
    expect(state.sessionUserIds.value).toEqual(['user-1', 'user-1'])
    members(['user-1'])
    expect(state.hasRemotePeers.value).toBe(false)
    reactive(mockWsStore).state = 'DISCONNECTED'
    await nextTick()
    expect(state.sessionUserIds.value).toBeNull()
    reactive(mockWsStore).state = 'LIVE_SYNCED'
    await nextTick()
    members(['user-1', 'user-2'])
    expect(state.sessionUserIds.value).toEqual(['user-1', 'user-2'])
    taskId.value = 'task-2'
    await nextTick()
    members(['old-viewer'])
    expect(state.sessionUserIds.value).toBeNull()
    members(['user-1'], 'task-2')
    expect(state.sessionUserIds.value).toEqual(['user-1'])
    wrapper.unmount()
  })

  it('retries a stalled sync and stops after receiving the shared document', async () => {
    const { wrapper, getCollabState } = mountHost()
    const reply = { taskId: 'task-1', persistedMarkdown: 'saved', subscriberCount: 2, canInitialize: false }
    mockState.onSubscribeResponse?.(reply)
    await vi.advanceTimersByTimeAsync(1500)
    expect(mockWsStore.sendTaskDescriptionCollabSubscribe).toHaveBeenCalledTimes(2)
    const peer = new Y.Doc()
    peer.getText('body').insert(0, 'newer edits')
    mockState.onSubscribeResponse?.({ ...reply, roomSnapshot: Y.encodeStateAsUpdate(peer) })
    expect(getCollabState().doc.value!.getText('body').toString()).toBe('newer edits')
    expect(getCollabState().hasSyncedContent.value).toBe(true)
    expect(getCollabState().allowLocalDraftSeed.value).toBe(false)
    await vi.advanceTimersByTimeAsync(16000)
    expect(mockWsStore.sendTaskDescriptionCollabSubscribe).toHaveBeenCalledTimes(2)
    peer.destroy()
    wrapper.unmount()
  })

  it('lets all four sessions edit one rendered copy when the first tab was parked', async () => {
    const users = ['mm', 'me', 'iz', 'mm']
    const tabs = users.map(user => mountHost(true, user))
    try {
      const initial = { taskId: 'task-1', persistedMarkdown: '**saved**', subscriberCount: 4, canInitialize: false, seedToken: 'empty-room' }
      for (const tab of tabs) {
        tab.message({ taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.MEMBERS, payload: new Uint8Array(), sessionUserIds: users })
      }
      // The first tab has joined the room but hasn't processed its response.
      for (const tab of tabs.slice(1)) tab.reply(initial)
      await vi.advanceTimersByTimeAsync(300)
      const proposals = mockWsStore.sendTaskDescriptionCollabSubscribe.mock.calls.flatMap(([, proposal]) => proposal ? [proposal] : [])
      expect(proposals).toHaveLength(3)
      for (const tab of tabs) {
        expect(tab.getCollabState().doc.value!.getXmlFragment('task_description').length).toBe(0)
        expect(tab.wrapper.find('[contenteditable="true"]').exists()).toBe(false)
      }

      const accepted = proposals[0].snapshot
      tabs[0].reply(initial)
      const sync = (payload: Uint8Array): CollabMessage => ({ taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.SYNC, payload })
      for (const tab of tabs) tab.message(sync(new Uint8Array([0x54, 0x44, 1, 3, ...accepted])))
      for (const tab of tabs.slice(1)) tab.reply({ ...initial, roomSnapshot: accepted, seedToken: '' })
      await vi.advanceTimersByTimeAsync(300)
      for (const tab of tabs) {
        expect(tab.wrapper.get('.ProseMirror[contenteditable="true"]').text()).toBe('saved')
        expect(tab.wrapper.get('[data-testid="task-description-tab-markdown"]').attributes('disabled')).toBeDefined()
        expect(tab.wrapper.find('[data-testid="task-description-editor-fallback"]').exists()).toBe(false)
      }
      const updates = () => mockWsStore.sendTaskDescriptionCollabMessage.mock.calls
        .filter(([, kind, bytes]) => kind === TaskDescriptionCollabMessageKind.SYNC && bytes[3] === 1)
      expect(updates()).toHaveLength(0)
      const editor = tabs[1].wrapper.getComponent({ name: 'EditorContent' }).props('editor') as Editor
      const view = editor.view
      const position = view.state.doc.content.size - 1
      view.dispatch(view.state.tr.insertText('!', position))
      await nextTick()
      expect(view.state.doc.textContent).toBe('saved!')
      const edits = updates()
      expect(edits.length).toBeGreaterThan(0)
      for (const tab of tabs.filter(tab => tab !== tabs[1])) {
        for (const [, , payload] of edits) tab.message(sync(payload))
      }
      await nextTick()
      for (const tab of tabs) expect(tab.wrapper.get('.ProseMirror').text()).toBe('saved!')
    } finally {
      for (const tab of tabs) tab.wrapper.unmount()
    }
  })

  it('offers the actual deletion received from a peer while preparing a saved description', async () => {
    const tab = mountHost()
    const peer = new Y.Doc()
    try {
      tab.reply({ taskId: 'task-1', persistedMarkdown: 'stale text', subscriberCount: 4, seedToken: 'token' })
      const fragment = peer.getXmlFragment('task_description')
      fragment.insert(0, [new Y.XmlElement('paragraph')])
      fragment.delete(0, 1)
      const deleted = Y.encodeStateAsUpdate(peer)
      tab.message({ taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.SYNC, payload: new Uint8Array([0x54, 0x44, 1, 3, ...deleted]) })
      await vi.advanceTimersByTimeAsync(300)
      expect(mockWsStore.sendTaskDescriptionCollabSubscribe).toHaveBeenCalledWith('task-1', { token: 'token', snapshot: deleted })
      expect(tab.getCollabState().doc.value!.getXmlFragment('task_description').length).toBe(0)
    } finally {
      peer.destroy()
      tab.wrapper.unmount()
    }
  })

  it('drops a pending proposal when switching tasks', async () => {
    const tab = mountHost()
    tab.reply({ taskId: 'task-1', persistedMarkdown: 'old task', subscriberCount: 2, seedToken: 'old-room' })
    tab.taskId.value = 'task-2'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    expect(mockWsStore.sendTaskDescriptionCollabSubscribe.mock.calls).toEqual([['task-1'], ['task-2']])
    tab.wrapper.unmount()
  })

  it('preserves and publishes a deletion when a late tab rejoins a recreated room', async () => {
    const tab = mountHost()
    const newViewer = new Y.Doc()
    try {
      const initial = { taskId: 'task-1', persistedMarkdown: 'saved', subscriberCount: 2, roomSnapshot: taskSchema.createTaskDescriptionSnapshot('saved') }
      tab.reply(initial)
      const field = tab.getCollabState().doc.value!.getXmlFragment('task_description')
      field.delete(0, field.length)
      reactive(mockWsStore).state = 'DISCONNECTED'
      await nextTick()
      const recreated = taskSchema.createTaskDescriptionSnapshot('saved')
      Y.applyUpdate(newViewer, recreated)
      await vi.advanceTimersByTimeAsync(2000)
      reactive(mockWsStore).state = 'LIVE_SYNCED'
      await nextTick()
      mockWsStore.sendTaskDescriptionCollabMessage.mockClear()
      tab.message({ taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.SYNC, payload: new Uint8Array([0x54, 0x44, 1, 2, 0]) })
      expect(mockWsStore.sendTaskDescriptionCollabMessage).not.toHaveBeenCalled()
      tab.reply({ ...initial, roomSnapshot: recreated })
      const delta = mockWsStore.sendTaskDescriptionCollabMessage.mock.calls.find(([, kind, payload]) => kind === TaskDescriptionCollabMessageKind.SYNC && payload[3] === 3)
      expect(delta).toBeDefined()
      Y.applyUpdate(newViewer, delta![2].subarray(4))
      expect(newViewer.getXmlFragment('task_description').length).toBe(0)
      expect(field.length).toBe(0)
    } finally {
      newViewer.destroy()
      tab.wrapper.unmount()
    }
  })

  it('rebinds to a different saved revision without merging the old description', async () => {
    const onReplaced = vi.fn()
    const tab = mountHost(true, 'me', onReplaced)
    try {
      const reply = (markdown: string) => tab.reply({ taskId: 'task-1', persistedMarkdown: markdown, subscriberCount: 3, roomSnapshot: taskSchema.createTaskDescriptionSnapshot(markdown) })
      reply('old')
      await vi.advanceTimersByTimeAsync(100)
      reactive(mockWsStore).state = 'DISCONNECTED'
      await nextTick()
      reactive(mockWsStore).state = 'LIVE_SYNCED'
      await nextTick()
      // We are first back. Another viewer saved a new revision and already left.
      tab.reply({ taskId: 'task-1', persistedMarkdown: 'new revision', subscriberCount: 1, seedToken: 'new-room' })
      await vi.advanceTimersByTimeAsync(100)
      const proposals = mockWsStore.sendTaskDescriptionCollabSubscribe.mock.calls
      const proposed = proposals[proposals.length - 1][1]
      expect(proposed?.snapshot).toEqual(taskSchema.createTaskDescriptionSnapshot('new revision'))
      reply('new revision')
      await vi.advanceTimersByTimeAsync(100)
      expect(onReplaced).toHaveBeenCalledWith('new revision')
      expect(tab.wrapper.get('.ProseMirror[contenteditable="true"]').text()).toBe('new revision')
    } finally {
      tab.wrapper.unmount()
    }
  })

  it('reports an oversized proposal and stops retrying it', async () => {
    const tab = mountHost()
    mockWsStore.sendTaskDescriptionCollabSubscribe.mockReturnValueOnce(null)
    tab.reply({ taskId: 'task-1', persistedMarkdown: 'saved', subscriberCount: 1, seedToken: 'room' })
    await vi.advanceTimersByTimeAsync(16000)
    expect(tab.getCollabState().subscribeError.value).toContain('size limit')
    expect(mockWsStore.sendTaskDescriptionCollabSubscribe).toHaveBeenCalledTimes(2)
    tab.wrapper.unmount()
  })

  it('recovers from an unsuccessful local conversion when another viewer supplies the snapshot', async () => {
    const tab = mountHost()
    const accepted = taskSchema.createTaskDescriptionSnapshot('shared')
    const convert = vi.spyOn(taskSchema, 'createTaskDescriptionSnapshot').mockImplementationOnce(() => { throw new Error('conversion failed') })
    try {
      tab.reply({ taskId: 'task-1', persistedMarkdown: 'saved', subscriberCount: 2, seedToken: 'token' })
      await vi.advanceTimersByTimeAsync(300)
      expect(tab.getCollabState().subscribeError.value).toContain('Could not load')
      tab.message({ taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.SYNC, payload: new Uint8Array([0x54, 0x44, 1, 3, ...accepted]) })
      expect(tab.getCollabState().subscribeError.value).toBeNull()
      expect(tab.getCollabState().waitingForInitialSync.value).toBe(false)
    } finally {
      convert.mockRestore()
      tab.wrapper.unmount()
    }
  })

  it.each(['', '[manual]: /reference'])('seeds editable content for saved source %j', (markdown) => {
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, taskSchema.createTaskDescriptionSnapshot(markdown))
      expect(doc.getXmlFragment('task_description').toString()).toBe(`<paragraph>${markdown}</paragraph>`)
    } finally {
      doc.destroy()
    }
  })

  it('can initialize after the first subscriber leaves while other viewers remain', async () => {
    const { wrapper, getCollabState } = mountHost()
    const reply = { taskId: 'task-1', persistedMarkdown: 'saved', subscriberCount: 3, canInitialize: false }
    mockState.onSubscribeResponse?.(reply)
    await vi.advanceTimersByTimeAsync(1500)
    mockState.onSubscribeResponse?.({ ...reply, subscriberCount: 2, canInitialize: true })
    await vi.advanceTimersByTimeAsync(260)
    expect(getCollabState().serverMarkdown.value).toBe('saved')
    expect(getCollabState().allowLocalDraftSeed.value).toBe(true)
    wrapper.unmount()
  })

  it('opens source editing after initial hydration and preserves the next keystroke', async () => {
    const { wrapper, getCollabState } = mountHost()
    const state = getCollabState()
    expect(state.waitingForInitialSync.value).toBe(true)
    mockState.onSubscribeResponse?.({ taskId: 'task-1', persistedMarkdown: 'saved', subscriberCount: 1, canInitialize: true })
    expect(state.serverMarkdown.value).toBe('saved')
    expect(state.waitingForInitialSync.value).toBe(false)
    state.serverMarkdown.value = null
    await vi.advanceTimersByTimeAsync(300)
    expect(state.serverMarkdown.value).toBeNull()
    wrapper.unmount()
  })

  it('stops retrying when the server rejects this task subscription', async () => {
    const { wrapper, getCollabState } = mountHost()
    mockState.onError?.({ requestId: 'other', code: ErrorCode.FORBIDDEN, message: 'unrelated', retryAfterMs: 0 })
    expect(getCollabState().subscribeError.value).toBeNull()
    mockState.onError?.({ requestId: 'req-subscribe', code: ErrorCode.FORBIDDEN, message: 'Task not found', retryAfterMs: 0 })
    expect(getCollabState().subscribeError.value).toBe('Task not found')
    await vi.advanceTimersByTimeAsync(16000)
    expect(mockWsStore.sendTaskDescriptionCollabSubscribe).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    expect(mockState.onError).toBeNull()
  })

  it('broadcasts initial awareness state after subscribing', async () => {
    const { wrapper } = mountHost()
    await nextTick()

    mockState.onSubscribeResponse?.({
      taskId: 'task-1',
      persistedMarkdown: '',
      subscriberCount: 1,
      roomSnapshot: new Uint8Array(),
    })
    await nextTick()

    expect(mockWsStore.sendTaskDescriptionCollabSubscribe).toHaveBeenCalledWith('task-1')
    const awarenessSends = mockWsStore.sendTaskDescriptionCollabMessage.mock.calls.filter(
      (_call) => _call[1] === TaskDescriptionCollabMessageKind.AWARENESS,
    )
    expect(awarenessSends.length).toBeGreaterThan(0)
    expect(awarenessSends[0][0]).toBe('task-1')
    expect((awarenessSends[0][2] as Uint8Array).length).toBeGreaterThan(0)

    wrapper.unmount()
  })

  it('applies an active room snapshot instead of seeding persisted markdown', async () => {
    const { wrapper, getCollabState } = mountHost()
    await nextTick()

    const snapshotDoc = new Y.Doc()
    snapshotDoc.getText('note').insert(0, 'hello')
    const roomSnapshot = Y.encodeStateAsUpdate(snapshotDoc)

    mockState.onSubscribeResponse?.({
      taskId: 'task-1',
      persistedMarkdown: 'stale persisted',
      subscriberCount: 2,
      roomSnapshot,
    })
    await vi.advanceTimersByTimeAsync(260)

    expect(getCollabState().serverMarkdown.value).toBeNull()
    expect(Y.encodeStateVector(getCollabState().doc.value!).length).toBeGreaterThan(1)

    const request = mockWsStore.sendTaskDescriptionCollabMessage.mock.calls.find(
      ([, kind, bytes]) => kind === TaskDescriptionCollabMessageKind.SYNC && bytes[3] === 2,
    )
    expect(request).toBeDefined()
    snapshotDoc.getText('note').insert(5, ' world')
    const delta = Y.encodeStateAsUpdate(snapshotDoc, request![2].subarray(4))
    mockState.onMessage?.({
      taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.SYNC,
      payload: new Uint8Array([0x54, 0x44, 1, 3, ...delta]),
    })
    expect(getCollabState().doc.value!.getText('note').toString()).toBe('hello world')
    expect(getCollabState().provider.value!.snapshotContent).toBe(true)
    const beforeEdit = Y.encodeStateVector(snapshotDoc)
    snapshotDoc.getText('note').insert(11, '!')
    mockState.onMessage?.({
      taskId: 'task-1', kind: TaskDescriptionCollabMessageKind.SYNC,
      payload: new Uint8Array([0x54, 0x44, 1, 1, ...Y.encodeStateAsUpdate(snapshotDoc, beforeEdit)]),
    })
    expect(getCollabState().doc.value!.getText('note').toString()).toBe('hello world!')
    expect(getCollabState().provider.value!.snapshotContent).toBe(false)
    snapshotDoc.destroy()
    wrapper.unmount()
  })

  it('resets local draft seeding while waiting for a new subscribe response', async () => {
    const { wrapper, getCollabState } = mountHost()
    await nextTick()

    mockState.onSubscribeResponse?.({
      taskId: 'task-1',
      persistedMarkdown: 'aabb',
      subscriberCount: 1,
      roomSnapshot: new Uint8Array(),
    })
    await nextTick()

    expect(getCollabState().allowLocalDraftSeed.value).toBe(true)

    getCollabState().restart()
    await nextTick()

    expect(getCollabState().allowLocalDraftSeed.value).toBe(false)

    wrapper.unmount()
  })
})
