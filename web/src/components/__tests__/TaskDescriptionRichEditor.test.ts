import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import { createPinia, setActivePinia } from 'pinia'
import type { Editor } from '@tiptap/core'
import TaskDescriptionRichEditor from '@/components/tasks/TaskDescriptionRichEditor.vue'
import { fetchOwnedAttachmentBlob, uploadOwnedAttachment } from '@/services/http/attachmentOwnersApi'
import { createOrOpenDm } from '@/services/http/chatApi'
import { tasksFetchStagedAttachmentBlob, tasksListTasks, tasksListUsers } from '@/services/http/tasksApi'
import MessageTagPicker from '@/components/MessageTagPicker.vue'
import { resetDescriptionMentionCacheForTests } from '@/utils/descriptionMentions'
import router from '@/router'
import { useChatStore } from '@/stores/chat'
import { deleteTaskTableRow, resolveTableRowTarget, tableRowActionsKey } from '@/editor/taskTableRowActions'

enableAutoUnmount(afterEach)
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

vi.mock('@/services/http/attachmentOwnersApi', () => ({
  uploadOwnedAttachment: vi.fn(),
  fetchOwnedAttachmentBlob: vi.fn(),
}))

vi.mock('@/services/http/chatApi', () => ({
  createOrOpenDm: vi.fn(),
  listSavedMessages: vi.fn(),
  saveMessage: vi.fn(),
  unsaveMessage: vi.fn(),
}))

vi.mock('@/services/http/tasksApi', () => ({
  tasksListUsers: vi.fn(),
  tasksListTasks: vi.fn(),
  tasksFetchStagedAttachmentBlob: vi.fn(),
}))

vi.mock('@/services/http/documentsApi', () => ({
  documentsSearchDocuments: vi.fn(),
}))

describe('TaskDescriptionRichEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    setActivePinia(createPinia())
    resetDescriptionMentionCacheForTests()
    Object.defineProperty(globalThis.Node.prototype, 'getClientRects', {
      configurable: true,
      value: () => [],
    })
    Object.defineProperty(globalThis.Node.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
      }),
    })
    Object.defineProperty(globalThis.HTMLElement.prototype, 'getClientRects', {
      configurable: true,
      value: () => [],
    })
    Object.defineProperty(globalThis.HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
      }),
    })
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const defaultRect = HTMLElement.prototype.getBoundingClientRect
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', { configurable: true, value: function (this: HTMLElement) {
      if (this.matches('.task-table-wrapper')) return new DOMRect(100, 100, 600, 300)
      if (this.matches('.task-table-scroll, .task-table-scroll > table')) return new DOMRect(132, 100, 548, 300)
      if (this.matches('.task-table-scroll tr')) {
        const index = Array.from(this.closest('table')!.rows).indexOf(this as HTMLTableRowElement)
        return new DOMRect(132, 100 + index * 80, 548, 80)
      }
      if (this.matches('.task-table-row-actions')) return new DOMRect(100, 100, 32, 32)
      if (this.matches('.task-table-row-menu')) return new DOMRect(136, 100, 220, 100)
      return defaultRect.call(this)
    } })
    if (typeof globalThis.Range !== 'undefined') {
      Object.defineProperty(globalThis.Range.prototype, 'getClientRects', {
        configurable: true,
        value: () => [],
      })
      Object.defineProperty(globalThis.Range.prototype, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
        }),
      })
    }
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:editor')
    globalThis.URL.revokeObjectURL = vi.fn()
    vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
    window.open = vi.fn(() => ({
      location: {
        replace: vi.fn(),
      },
      focus: vi.fn(),
      close: vi.fn(),
    } as unknown as Window))
    vi.mocked(fetchOwnedAttachmentBlob).mockResolvedValue(new Blob(['img'], { type: 'image/png' }))
    vi.mocked(tasksFetchStagedAttachmentBlob).mockResolvedValue(new Blob(['img'], { type: 'image/png' }))
    vi.mocked(createOrOpenDm).mockResolvedValue({
      conversation_id: 'dm-1',
      user_id: 'user-1',
      display_name: 'Alice Example',
      email: 'alice@example.com',
      avatar_url: 'https://example.com/alice.png',
      kind: 'dm',
      visibility: 'dm',
    })
    vi.mocked(tasksListUsers).mockResolvedValue([])
    vi.mocked(tasksListTasks).mockResolvedValue({ groups: [], grand_total: 0 })
  })

  async function waitForRichEditor(wrapper: ReturnType<typeof mount>) {
    for (let i = 0; i < 10; i += 1) {
      await flushPromises()
      await nextTick()
      if (wrapper.find('[data-testid="task-description-editor-content"] .ProseMirror').exists()) {
        return
      }
    }
    throw new Error('rich editor did not mount')
  }

  async function waitForEditorText(wrapper: ReturnType<typeof mount>, expected: string) {
    for (let i = 0; i < 10; i += 1) {
      await flushPromises()
      await nextTick()
      const editorContent = wrapper.find('[data-testid="task-description-editor-content"] .ProseMirror')
      if (editorContent.exists() && editorContent.text().includes(expected)) {
        return
      }
    }
    throw new Error(`editor text did not include ${JSON.stringify(expected)}`)
  }

  async function waitForLatestMarkdownUpdate(wrapper: ReturnType<typeof mount>, expected: string) {
    for (let i = 0; i < 10; i += 1) {
      await flushPromises()
      await nextTick()
      const updates = wrapper.emitted('update:modelValue') ?? []
      const latest = updates[updates.length - 1]?.[0]
      if (latest === expected) {
        return
      }
    }
    throw new Error(`latest markdown update did not equal ${JSON.stringify(expected)}`)
  }

  function getEditor(wrapper: ReturnType<typeof mount>) {
    const editor = wrapper.getComponent({ name: 'EditorContent' }).props('editor') as Editor | undefined
    if (!editor) {
      throw new Error('editor did not initialize')
    }
    return editor
  }

  function latestMarkdown(wrapper: ReturnType<typeof mount>): string {
    const updates = wrapper.emitted('update:modelValue') ?? []
    return String(updates[updates.length - 1]?.[0] ?? '')
  }

  const uploadedDocumentFile = [{ id: 'pdf-1', file_name: 'Spec.pdf', mime_type: 'application/pdf' }]
  const documentFile = new File(['pdf'], 'Spec.pdf', { type: 'application/pdf' })

  it('keeps a rendered upload at its original position while typing and moving the caret', async () => {
    let resolve!: (files: typeof uploadedDocumentFile) => void
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'Before after', ownerKind: 'document', ownerId: 'doc-1', autoLinkUrls: true,
        uploadAttachments: () => new Promise(done => { resolve = done }) },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    editor.commands.setTextSelection(7)
    const insertion = wrapper.vm.captureAttachmentInsertion()!
    const upload = insertion.upload([documentFile])
    editor.view.dispatch(editor.state.tr.insertText('New ', 1))
    editor.commands.setTextSelection(1)
    resolve(uploadedDocumentFile)
    await upload
    expect(editor.getText()).toMatch(/^New Before\s+Spec.pdf\s+ after$/)
    expect(latestMarkdown(wrapper)).toContain('[Spec.pdf](msgnr-attachment://document/doc-1/pdf-1)')
    wrapper.unmount()
  })

  it.each(['owner', 'restore', 'unmount'] as const)('discards a delayed upload after %s changes', async (change) => {
    let resolve!: (files: typeof uploadedDocumentFile) => void
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'Original', ownerKind: 'document', ownerId: 'doc-1',
        uploadAttachments: () => new Promise(done => { resolve = done }) },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const upload = wrapper.vm.captureAttachmentInsertion()!.upload([documentFile])
    if (change === 'owner') await wrapper.setProps({ ownerId: 'doc-2', modelValue: 'Another document' })
    if (change === 'restore') await wrapper.setProps({ forceLocalSyncToken: 1, modelValue: 'Restored content' })
    if (change === 'unmount') wrapper.unmount()
    resolve(uploadedDocumentFile)
    await upload
    expect((wrapper.emitted('update:modelValue') ?? []).flat().join('')).not.toContain('msgnr-attachment')
    if (change !== 'unmount') wrapper.unmount()
  })

  it('inserts dropped document files at the drop position', async () => {
    const uploadAttachments = vi.fn(async () => uploadedDocumentFile)
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'Before after', ownerKind: 'document', ownerId: 'doc-1', autoLinkUrls: true, uploadAttachments },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    vi.spyOn(getEditor(wrapper).view, 'posAtCoords').mockReturnValue({ pos: 7, inside: 0 })
    await wrapper.get('.ProseMirror').trigger('drop', { dataTransfer: { files: [documentFile], getData: () => '' }, clientX: 10, clientY: 10 })
    await flushPromises()
    expect(uploadAttachments).toHaveBeenCalledWith([documentFile])
    expect(getEditor(wrapper).getText()).toMatch(/^Before\s+Spec.pdf\s+ after$/)
    wrapper.unmount()
  })

  it('keeps a document upload anchored across a peer edit and shares its file link and URL', async () => {
    let resolve!: (files: typeof uploadedDocumentFile) => void
    const firstDoc = new Y.Doc()
    const secondDoc = new Y.Doc()
    const first = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'Before after', ownerKind: 'document', ownerId: 'doc-1', autoLinkUrls: true,
        collabDoc: firstDoc, collabField: 'document_content', uploadAttachments: () => new Promise(done => { resolve = done }) },
      attachTo: document.body,
    })
    const second = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', ownerKind: 'document', ownerId: 'doc-1', autoLinkUrls: true,
        collabDoc: secondDoc, collabField: 'document_content', allowLocalDraftSeed: false, uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    try {
      await waitForEditorText(first, 'Before after')
      await waitForRichEditor(second)
      Y.applyUpdate(secondDoc, Y.encodeStateAsUpdate(firstDoc))
      await waitForEditorText(second, 'Before after')
      firstDoc.on('update', (update, origin) => { if (origin !== 'peer') Y.applyUpdate(secondDoc, update, 'peer') })
      secondDoc.on('update', (update, origin) => { if (origin !== 'peer') Y.applyUpdate(firstDoc, update, 'peer') })
      getEditor(first).commands.setTextSelection(7)
      const upload = first.vm.captureAttachmentInsertion()!.upload([documentFile])
      const peer = getEditor(second)
      peer.view.dispatch(peer.state.tr.insertText('Peer ', 1))
      peer.view.dispatch(peer.state.tr.insertText(' https://example.com ', peer.state.doc.content.size - 1))
      resolve(uploadedDocumentFile)
      await upload
      await flushPromises()
      expect(getEditor(first).getText()).toMatch(/^Peer Before\s+Spec.pdf\s+ after https:\/\/example.com /)
      expect(getEditor(first).getJSON()).toEqual(peer.getJSON())
      expect(second.get('a[href="msgnr-attachment://document/doc-1/pdf-1"]').text()).toBe('Spec.pdf')
      expect(second.get('a[href="https://example.com"]').text()).toBe('https://example.com')
    } finally {
      first.unmount()
      second.unmount()
      firstDoc.destroy()
      secondDoc.destroy()
    }
  })

  it('keeps an upload before text typed into an initially empty collaborative paragraph', async () => {
    let resolve!: (files: typeof uploadedDocumentFile) => void
    const collabDoc = new Y.Doc()
    collabDoc.getXmlFragment('document_content').insert(0, [new Y.XmlElement('paragraph')])
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', ownerKind: 'document', ownerId: 'doc-1', autoLinkUrls: true, allowLocalDraftSeed: false, hasSyncedContent: true,
        collabDoc, collabField: 'document_content', uploadAttachments: () => new Promise(done => { resolve = done }) },
      attachTo: document.body,
    })
    try {
      await waitForRichEditor(wrapper)
      const editor = getEditor(wrapper)
      const upload = wrapper.vm.captureAttachmentInsertion()!.upload([documentFile])
      editor.view.dispatch(editor.state.tr.insertText('Typed later', 1))
      resolve(uploadedDocumentFile)
      await upload
      expect(editor.getText()).toMatch(/^Spec.pdf\s+Typed later$/)
    } finally {
      wrapper.unmount()
      collabDoc.destroy()
    }
  })

  it.each(['space', 'enter'] as const)('automatically links typed document URLs completed with %s', async (completion) => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', autoLinkUrls: true, uploadAttachments: vi.fn() }, attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    editor.view.dispatch(editor.state.tr.insertText('https://example.com'))
    if (completion === 'space') editor.view.dispatch(editor.state.tr.insertText(' '))
    else editor.commands.splitBlock()
    await flushPromises()
    expect(wrapper.get('.ProseMirror a').attributes('href')).toBe('https://example.com')
    expect(latestMarkdown(wrapper)).toContain('[https://example.com](https://example.com)')
    wrapper.unmount()
  })

  it.each(['https://example.com', 'Read https://example.com for details'])('links pasted document URLs immediately: %s', async (text) => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', autoLinkUrls: true, uploadAttachments: vi.fn() }, attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    getEditor(wrapper).view.pasteText(text, new Event('paste') as ClipboardEvent)
    await flushPromises()
    expect(wrapper.get('.ProseMirror a').attributes('href')).toBe('https://example.com')
    wrapper.unmount()
  })

  it('keeps code URLs literal and does not create unsafe links', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', autoLinkUrls: true, uploadAttachments: vi.fn() }, attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    editor.commands.toggleCode()
    editor.view.dispatch(editor.state.tr.insertText('https://example.com '))
    expect(editor.getHTML()).not.toContain('<a ')
    editor.commands.setContent('<pre><code></code></pre>')
    editor.view.pasteText('https://example.com', new Event('paste') as ClipboardEvent)
    editor.view.dispatch(editor.state.tr.insertText(' '))
    expect(editor.getHTML()).not.toContain('<a ')
    editor.commands.setContent('<p>Unsafe</p>')
    editor.commands.selectAll()
    for (const href of ['javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,test']) {
      expect(editor.commands.setLink({ href })).toBe(false)
      editor.commands.setContent(`<p><a href="${href}">Unsafe</a></p>`)
      expect(editor.getHTML()).not.toContain('<a ')
    }
    expect(editor.getHTML()).not.toContain('<a ')
    wrapper.unmount()
  })

  it('keeps automatic typing links disabled for existing callers', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', uploadAttachments: vi.fn() }, attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    editor.view.dispatch(editor.state.tr.insertText('https://example.com '))
    expect(editor.getHTML()).not.toContain('<a ')
    wrapper.unmount()
  })

  function rect(top: number, bottom: number): DOMRect {
    return {
      x: 0,
      y: top,
      width: 100,
      height: bottom - top,
      top,
      right: 100,
      bottom,
      left: 0,
      toJSON: () => ({}),
    } as DOMRect
  }

  function mountScrollHost() {
    const host = document.createElement('div')
    host.style.overflowY = 'auto'
    Object.defineProperty(host, 'clientHeight', {
      configurable: true,
      value: 300,
    })
    Object.defineProperty(host, 'scrollHeight', {
      configurable: true,
      value: 900,
    })
    Object.defineProperty(host, 'getBoundingClientRect', {
      configurable: true,
      value: () => rect(100, 400),
    })
    document.body.appendChild(host)
    return host
  }

  function scrollToSelectionHandled(editor: Editor): boolean {
    const handler = editor.view.someProp('handleScrollToSelection')
    if (!handler) {
      throw new Error('handleScrollToSelection prop missing')
    }
    return handler(editor.view)
  }

  function selectTextInEditor(editor: Editor, text: string) {
    let targetPos: number | null = null
    editor.state.doc.descendants((node, pos) => {
      if (targetPos !== null) return false
      if (node.isText && node.text === text) {
        targetPos = pos + 1
        return false
      }
      return true
    })
    if (targetPos === null) {
      throw new Error(`editor text node ${JSON.stringify(text)} not found`)
    }
    editor.commands.setTextSelection(targetPos)
  }

  function selectTextRangeInEditor(editor: Editor, fromText: string, toText: string) {
    let from: number | null = null
    let to: number | null = null
    editor.state.doc.descendants((node, pos) => {
      if (!node.isText || !node.text) return true
      if (from === null) {
        const startIndex = node.text.indexOf(fromText)
        if (startIndex !== -1) {
          from = pos + startIndex
        }
      }
      const endIndex = node.text.indexOf(toText)
      if (endIndex !== -1) {
        to = pos + endIndex + toText.length
      }
      return from === null || to === null
    })
    if (from === null || to === null) {
      throw new Error(`editor text range ${JSON.stringify(fromText)}..${JSON.stringify(toText)} not found`)
    }
    editor.commands.setTextSelection({ from, to })
  }

  function tableToolbar(wrapper: ReturnType<typeof mount>): DOMWrapper<HTMLElement> {
    const anchor = wrapper.get('[data-testid="task-description-table-toolbar-anchor"]')
    const element = document.getElementById(anchor.attributes('aria-controls')!)
    if (!element) throw new Error('table toolbar did not mount')
    return new DOMWrapper(element)
  }

  async function waitForTableToolbar(wrapper: ReturnType<typeof mount>) {
    for (let i = 0; i < 10; i += 1) {
      await flushPromises()
      await nextTick()
      if (wrapper.find('[data-testid="task-description-table-toolbar-anchor"]').exists()) {
        return
      }
    }
    throw new Error('table toolbar did not appear')
  }

  async function mountTableEditor() {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: [
          '| H1 | H2 | H3 |',
          '| --- | --- | --- |',
          '| A1 | B1 | C1 |',
          '| A2 | B2 | C2 |',
        ].join('\n'),
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    selectTextInEditor(editor, 'B1')
    await waitForTableToolbar(wrapper)
    return { wrapper, editor }
  }

  async function clickToolbarButton(wrapper: ReturnType<typeof mount>, testId: string) {
    const local = wrapper.find(`[data-testid="${testId}"]`)
    const button = local.exists() ? local : tableToolbar(wrapper).get(`[data-testid="${testId}"]`)
    await button.trigger('mousedown')
    await button.trigger('click')
    await flushPromises()
    await nextTick()
  }

  function rowMenu(wrapper: ReturnType<typeof mount>): HTMLElement {
    const id = wrapper.get('[data-testid="task-description-table-row-actions"]').attributes('aria-controls')
    const menu = document.getElementById(id!)
    if (!menu) throw new Error('row menu did not mount')
    return menu
  }

  it('labels row deletion and disables it for the last row', async () => {
    const { wrapper, editor } = await mountTableEditor()
    try {
      editor.commands.setContent('<table><tr><th>Only</th></tr></table><p>After</p>')
      selectTextInEditor(editor, 'Only')
      await nextTick()
      const button = tableToolbar(wrapper).get('[data-testid="task-description-table-delete-row"]')
      expect(button.text()).toBe('Delete row')
      expect(button.attributes('disabled')).toBeDefined()
      expect(button.attributes('title')).toBe('To remove the last row, delete the table.')
      editor.view.focus()
      await wrapper.get('.ProseMirror').trigger('keydown', { key: 'ContextMenu' })
      const menu = rowMenu(wrapper)
      expect(menu.querySelector<HTMLButtonElement>('[data-testid="task-description-table-delete-row-action"]')!.disabled).toBe(true)
      expect(menu.textContent).toContain('To remove the last row, delete the table.')
      menu.querySelector<HTMLButtonElement>('[data-testid="task-description-table-delete-table-row-action"]')!.click()
      await nextTick()
      expect(editor.getText()).toContain('After')
      expect(wrapper.find('table').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('deletes the hovered row while the caret remains in another row', async () => {
    const { wrapper, editor } = await mountTableEditor()
    const before = editor.getJSON()
    const edits = wrapper.emitted('localEdit')?.length ?? 0
    await wrapper.findAll('tbody tr')[2]!.trigger('pointermove', { pointerType: 'mouse' })
    await wrapper.get('[data-testid="task-description-table-row-actions"]').trigger('click')
    const menu = rowMenu(wrapper)
    expect(editor.getJSON()).toEqual(before)
    expect(wrapper.emitted('localEdit')?.length ?? 0).toBe(edits)
    expect(wrapper.findAll('tr.task-table-row-target')).toHaveLength(1)
    menu.querySelector<HTMLButtonElement>('[data-testid="task-description-table-delete-row-action"]')!.click()
    await flushPromises()
    expect(editor.getText()).toContain('B1')
    expect(editor.getText()).not.toContain('B2')
    expect(latestMarkdown(wrapper)).toContain('| A1 | B1 | C1 |')
    expect(editor.view.hasFocus()).toBe(true)
  })

  it('opens from the active cell and supports arrows and Escape', async () => {
    const { wrapper, editor } = await mountTableEditor()
    editor.view.focus()
    await wrapper.get('.ProseMirror').trigger('keydown', { key: 'F10', shiftKey: true })
    const menu = rowMenu(wrapper)
    const items = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    expect(menu.hidden).toBe(false)
    expect(document.activeElement).toBe(items[0])
    items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(items[1])
    items[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(menu.hidden).toBe(true)
    expect(document.activeElement).toBe(wrapper.get('[data-testid="task-description-table-row-actions"]').element)
  })

  it('does not route row-button keyboard activation to the text editor', async () => {
    const { wrapper, editor } = await mountTableEditor()
    const before = editor.getJSON()
    const button = wrapper.get('[data-testid="task-description-table-row-actions"]')
    ;(button.element as HTMLButtonElement).focus()
    await button.trigger('keydown', { key: 'Enter' })
    expect(editor.getJSON()).toEqual(before)
    await button.trigger('keydown', { key: ' ' })
    expect(editor.getJSON()).toEqual(before)
  })

  it.each(['touch', 'hover', 'focus', 'context', 'shift-f10'] as const)('opens row actions using %s without editing', async entry => {
    const { wrapper, editor } = await mountTableEditor()
    const before = editor.getJSON()
    const edits = wrapper.emitted('localEdit')?.length ?? 0
    if (entry === 'touch') await wrapper.findAll('tbody tr')[1]!.trigger('pointerdown', { pointerType: 'touch' })
    if (entry === 'hover') await wrapper.findAll('tbody tr')[1]!.trigger('pointermove', { pointerType: 'mouse' })
    if (entry === 'focus' || entry === 'context' || entry === 'shift-f10') editor.view.focus()
    if (entry === 'context') await wrapper.get('.ProseMirror').trigger('keydown', { key: 'ContextMenu' })
    else if (entry === 'shift-f10') await wrapper.get('.ProseMirror').trigger('keydown', { key: 'F10', shiftKey: true })
    else await wrapper.get('[data-testid="task-description-table-row-actions"]').trigger('click')
    const menu = rowMenu(wrapper)
    expect(menu.hidden).toBe(false)
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(menu.hidden).toBe(true)
    expect(editor.getJSON()).toEqual(before)
    expect(wrapper.emitted('localEdit')?.length ?? 0).toBe(edits)
  })

  it('hides row controls on permission loss and removes its portal on unmount', async () => {
    const { wrapper, editor } = await mountTableEditor()
    editor.view.focus()
    await wrapper.get('.ProseMirror').trigger('keydown', { key: 'ContextMenu' })
    const menu = rowMenu(wrapper)
    const before = editor.getJSON()
    await wrapper.setProps({ editable: false })
    await flushPromises()
    expect(menu.hidden).toBe(true)
    expect(editor.getJSON()).toEqual(before)
    wrapper.unmount()
    expect(menu.isConnected).toBe(false)
  })

  it('emits one local edit for deletion and preserves it when Markdown is reopened', async () => {
    const { wrapper, editor } = await mountTableEditor()
    let reopened: ReturnType<typeof mount> | undefined
    try {
      const before = wrapper.emitted('localEdit')?.length ?? 0
      editor.view.focus()
      await wrapper.get('.ProseMirror').trigger('keydown', { key: 'ContextMenu' })
      rowMenu(wrapper).querySelector<HTMLButtonElement>('[data-testid="task-description-table-delete-row-action"]')!.click()
      await flushPromises()
      expect((wrapper.emitted('localEdit')?.length ?? 0) - before).toBe(1)
      const markdown = latestMarkdown(wrapper)
      expect(markdown).not.toContain('| A1 | B1 | C1 |')
      expect(markdown).toContain('| A2 | B2 | C2 |')
      reopened = mount(TaskDescriptionRichEditor, { props: { modelValue: markdown, uploadAttachments: vi.fn() }, attachTo: document.body })
      await waitForRichEditor(reopened)
      expect(getEditor(reopened).getJSON()).toEqual(editor.getJSON())
      expect(editor.commands.undo()).toBe(true)
      await nextTick()
      expect(editor.getText()).toContain('B1')
    } finally { reopened?.unmount(); wrapper.unmount() }
  })

  it('deletes from the intended table when the caret is in another table', async () => {
    const { wrapper, editor } = await mountTableEditor()
    try {
      editor.commands.insertContentAt(editor.state.doc.content.size, '<p>Between</p><table><tr><th>Other</th></tr></table>')
      selectTextInEditor(editor, 'Other')
      await nextTick()
      await wrapper.findAll('table')[0]!.findAll('tr')[2]!.trigger('pointermove', { pointerType: 'mouse' })
      await wrapper.findAll('[data-testid="task-description-table-row-actions"]')[0]!.trigger('click')
      rowMenu(wrapper).querySelector<HTMLButtonElement>('[data-testid="task-description-table-delete-row-action"]')!.click()
      await nextTick()
      expect(wrapper.findAll('table')[0]!.text()).toContain('B1')
      expect(wrapper.findAll('table')[0]!.text()).not.toContain('B2')
      expect(wrapper.findAll('table')[1]!.text()).toBe('Other')
    } finally { wrapper.unmount() }
  })

  type SharedEditorTest = (first: ReturnType<typeof mount>, second: ReturnType<typeof mount>) => Promise<void>

  function withSharedTableEditors(run: SharedEditorTest) {
    return withSharedEditors('| H1 | H2 | H3 |\n| --- | --- | --- |\n| A1 | B1 | C1 |\n| A2 | B2 | C2 |', 'B2', run)
  }

  async function withSharedEditors(markdown: string, readyText: string, run: SharedEditorTest) {
    const firstDoc = new Y.Doc()
    const secondDoc = new Y.Doc()
    const first = mount(TaskDescriptionRichEditor, {
      props: { modelValue: markdown, ownerKind: 'task',
        collabDoc: firstDoc, collabField: 'task_description', uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    const second = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', ownerKind: 'task', collabDoc: secondDoc, collabField: 'task_description',
        allowLocalDraftSeed: false, uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    const sendToSecond = (update: Uint8Array, origin: unknown) => {
      if (origin !== 'peer') Y.applyUpdate(secondDoc, update, 'peer')
    }
    const sendToFirst = (update: Uint8Array, origin: unknown) => {
      if (origin !== 'peer') Y.applyUpdate(firstDoc, update, 'peer')
    }
    try {
      await waitForEditorText(first, readyText)
      await waitForRichEditor(second)
      Y.applyUpdate(secondDoc, Y.encodeStateAsUpdate(firstDoc), 'peer')
      await waitForEditorText(second, readyText)
      firstDoc.on('update', sendToSecond)
      secondDoc.on('update', sendToFirst)
      await run(first, second)
    } finally {
      firstDoc.off('update', sendToSecond)
      secondDoc.off('update', sendToFirst)
      first.unmount()
      second.unmount()
      firstDoc.destroy()
      secondDoc.destroy()
    }
  }

  it.each(['insert-before', 'delete-target', 'delete-table'] as const)('preserves target safety across peer %s', async operation => {
    await withSharedTableEditors(async (first, second) => {
      const current = getEditor(first)
      selectTextInEditor(current, 'B2')
      current.view.focus()
      await first.get('.ProseMirror').trigger('keydown', { key: 'ContextMenu' })
      const peer = getEditor(second)
      selectTextInEditor(peer, operation === 'insert-before' ? 'B1' : 'B2')
      if (operation === 'insert-before') peer.commands.addRowBefore()
      if (operation === 'delete-target') peer.commands.deleteRow()
      if (operation === 'delete-table') peer.commands.deleteTable()
      await flushPromises()
      const target = tableRowActionsKey.getState(current.state)
      if (operation === 'insert-before' && target) {
        expect(resolveTableRowTarget(current.state.doc, target)?.row.textContent).toContain('B2')
        expect(deleteTaskTableRow(current.view)).toBe(true)
      } else {
        expect(target).toBeNull()
        const before = current.getJSON()
        expect(deleteTaskTableRow(current.view)).toBe(false)
        expect(current.getJSON()).toEqual(before)
      }
      await flushPromises()
      expect(current.getJSON()).toEqual(peer.getJSON())
    })
  })

  it('shares local row deletion and its undo with the peer', async () => {
    await withSharedTableEditors(async (first, second) => {
      const editor = getEditor(first)
      const before = editor.getJSON()
      selectTextInEditor(editor, 'B1')
      editor.view.focus()
      await first.get('.ProseMirror').trigger('keydown', { key: 'ContextMenu' })
      rowMenu(first).querySelector<HTMLButtonElement>('[data-testid="task-description-table-delete-row-action"]')!.click()
      await flushPromises()
      expect(editor.getText()).not.toContain('B1')
      expect(getEditor(second).getJSON()).toEqual(editor.getJSON())
      expect(editor.commands.undo()).toBe(true)
      await flushPromises()
      expect(editor.getJSON()).toEqual(before)
      expect(getEditor(second).getJSON()).toEqual(before)
    })
  })

  it('renders markdown task items as checkboxes and toggles them back to markdown', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '- [ ] Text',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const checkbox = wrapper.get('[data-testid="task-description-editor-content"] input[type="checkbox"]')
    const checkboxEl = checkbox.element as HTMLInputElement
    expect(checkboxEl.checked).toBe(false)

    checkboxEl.checked = true
    await checkbox.trigger('change')
    await flushPromises()
    await nextTick()

    const updates = wrapper.emitted('update:modelValue') ?? []
    const latest = updates[updates.length - 1]?.[0] as string
    expect(latest).toContain('- [x] Text')
  })

  it('adds task-item markup so checkbox text stays inline', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '- [x] text\n- [ ] two',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const items = wrapper.findAll('[data-testid="task-description-editor-content"] li[data-type="taskItem"]')

    expect(items).toHaveLength(2)
    expect(items[0].attributes('data-type')).toBe('taskItem')
    expect(items[0].find('label').exists()).toBe(true)
    expect(items[0].find('div').exists()).toBe(true)
    expect(items[0].text()).toContain('text')
  })

  it('shows table structure controls only when the selection is inside a table', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Plain text',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    expect(wrapper.find('[data-testid="task-description-table-toolbar-anchor"]').exists()).toBe(false)

    const editor = getEditor(wrapper)
    editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    await waitForTableToolbar(wrapper)

    expect(tableToolbar(wrapper).find('[data-testid="task-description-table-add-row"]').exists()).toBe(true)
    expect(tableToolbar(wrapper).find('[data-testid="task-description-table-delete-row"]').exists()).toBe(true)
    expect(tableToolbar(wrapper).find('[data-testid="task-description-table-add-column"]').exists()).toBe(true)
    expect(tableToolbar(wrapper).find('[data-testid="task-description-table-delete-column"]').exists()).toBe(true)
    expect(tableToolbar(wrapper).find('[data-testid="task-description-table-delete-table"]').exists()).toBe(true)
  })

  it('renders accessible edge controls for editable tables', async () => {
    const { wrapper } = await mountTableEditor()

    const addColumn = wrapper.get('[data-testid="task-description-table-edge-add-column"]')
    const addRow = wrapper.get('[data-testid="task-description-table-edge-add-row"]')
    expect(addColumn.attributes('aria-label')).toBe('Add table column')
    expect(addRow.attributes('aria-label')).toBe('Add table row')
    expect(addColumn.attributes('contenteditable')).toBe('false')
    expect(addRow.attributes('contenteditable')).toBe('false')
    expect(addColumn.attributes('disabled')).toBeUndefined()
    expect(addRow.attributes('disabled')).toBeUndefined()
  })

  it('keeps table controls outside the internal horizontal scroll viewport', async () => {
    const { wrapper } = await mountTableEditor()

    const tableWrapper = wrapper.get('.task-table-wrapper')
    const scrollViewport = wrapper.get('[data-testid="task-description-table-scroll"]')
    const table = wrapper.get('[data-testid="task-description-table-scroll"] > table')
    const addColumn = wrapper.get('[data-testid="task-description-table-edge-add-column"]')
    const addRow = wrapper.get('[data-testid="task-description-table-edge-add-row"]')

    expect(scrollViewport.element.contains(table.element)).toBe(true)
    expect(scrollViewport.element.contains(addColumn.element)).toBe(false)
    expect(scrollViewport.element.contains(addRow.element)).toBe(false)
    expect(tableWrapper.element.contains(addColumn.element)).toBe(true)
    expect(tableWrapper.element.contains(addRow.element)).toBe(true)
  })

  it('appends a column from the table edge control', async () => {
    const { wrapper } = await mountTableEditor()

    await clickToolbarButton(wrapper, 'task-description-table-edge-add-column')

    expect(latestMarkdown(wrapper)).toContain('| H1 | H2 | H3 |  |')
    expect(latestMarkdown(wrapper)).toContain('| A1 | B1 | C1 |  |')
  })

  it('appends a row from the table edge control', async () => {
    const { wrapper } = await mountTableEditor()

    await clickToolbarButton(wrapper, 'task-description-table-edge-add-row')

    const rows = latestMarkdown(wrapper).split('\n')
    expect(rows[rows.length - 1]).toBe('|  |  |  |')
  })

  it('deletes a hovered column from its header actions menu', async () => {
    const { wrapper } = await mountTableEditor()
    const header = wrapper.get('[data-testid="task-description-table-scroll"] th:nth-child(2)')

    await header.trigger('mousemove', { clientX: 0 })
    await nextTick()

    const actions = wrapper.get('[data-testid="task-description-table-column-actions"]')
    expect(actions.attributes('aria-label')).toBe('Column actions')
    await actions.trigger('mousedown')
    await actions.trigger('click')
    await flushPromises()
    await nextTick()

    const deleteAction = wrapper.get('[data-testid="task-description-table-delete-column-action"]')
    expect(deleteAction.text()).toBe('Delete column')
    await deleteAction.trigger('mousedown')
    await deleteAction.trigger('click')
    await flushPromises()
    await nextTick()

    expect(latestMarkdown(wrapper)).toContain('| H1 | H3 |')
    expect(latestMarkdown(wrapper)).toContain('| A1 | C1 |')
    expect(latestMarkdown(wrapper)).not.toContain('B1')
  })

  it('resizes an adjacent column pair without changing the table width', async () => {
    const { wrapper, editor } = await mountTableEditor()
    const cells = wrapper.findAll('[data-testid="task-description-table-scroll"] tr:first-child > *')
    const widths = [120, 120, 120]
    cells.forEach((cell, index) => {
      const left = widths.slice(0, index).reduce((sum, width) => sum + width, 0)
      const width = widths[index] ?? 0
      vi.spyOn(cell.element, 'getBoundingClientRect').mockReturnValue({
        x: left,
        y: 0,
        top: 0,
        right: left + width,
        bottom: 32,
        left,
        width,
        height: 32,
        toJSON: () => ({}),
      })
    })

    const firstHeader = cells[0]!
    firstHeader.element.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      button: 0,
      clientX: 120,
      clientY: 12,
    }))
    document.dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true,
      button: 0,
      clientX: 160,
      clientY: 12,
    }))
    document.dispatchEvent(new MouseEvent('mouseup', {
      bubbles: true,
      button: 0,
      clientX: 160,
      clientY: 12,
    }))
    await flushPromises()
    await nextTick()

    const table = editor.getJSON().content?.find(node => node.type === 'table') as {
      content?: Array<{ content?: Array<{ attrs?: { colwidth?: number[] } }> }>
    } | undefined
    const firstRow = table?.content?.[0]?.content ?? []
    expect(firstRow[0]?.attrs?.colwidth).toEqual([160])
    expect(firstRow[1]?.attrs?.colwidth).toEqual([80])
    expect(firstRow[2]?.attrs?.colwidth).toEqual([120])
    expect(document.body.classList.contains('task-table-is-resizing')).toBe(false)
  })

  it('disables table structure controls when TipTap reports commands cannot run', async () => {
    const { wrapper, editor } = await mountTableEditor()
    vi.spyOn(editor, 'can').mockReturnValue({
      chain: () => ({
        focus: () => ({
          addRowAfter: () => ({ run: () => false }),
          deleteRow: () => ({ run: () => false }),
          addColumnAfter: () => ({ run: () => false }),
          deleteColumn: () => ({ run: () => false }),
          deleteTable: () => ({ run: () => false }),
        }),
      }),
    } as never)
    wrapper.vm.$forceUpdate()
    await nextTick()

    expect(tableToolbar(wrapper).get('[data-testid="task-description-table-add-row"]').attributes('disabled')).toBeDefined()
    expect(tableToolbar(wrapper).get('[data-testid="task-description-table-delete-row"]').attributes('disabled')).toBeDefined()
    expect(tableToolbar(wrapper).get('[data-testid="task-description-table-add-column"]').attributes('disabled')).toBeDefined()
    expect(tableToolbar(wrapper).get('[data-testid="task-description-table-delete-column"]').attributes('disabled')).toBeDefined()
    expect(tableToolbar(wrapper).get('[data-testid="task-description-table-delete-table"]').attributes('disabled')).toBeDefined()
  })

  it('adds and deletes table columns from the contextual table toolbar', async () => {
    const { wrapper } = await mountTableEditor()

    await clickToolbarButton(wrapper, 'task-description-table-add-column')
    expect(latestMarkdown(wrapper)).toContain('| H1 | H2 |  | H3 |')
    expect(latestMarkdown(wrapper)).toContain('| A1 | B1 |  | C1 |')

    await clickToolbarButton(wrapper, 'task-description-table-delete-column')
    expect(latestMarkdown(wrapper)).toContain('| H1 |  | H3 |')
    expect(latestMarkdown(wrapper)).toContain('| A1 |  | C1 |')
    expect(latestMarkdown(wrapper)).not.toContain('B1')
  })

  it('adds and deletes table rows from the contextual table toolbar', async () => {
    const { wrapper } = await mountTableEditor()

    await clickToolbarButton(wrapper, 'task-description-table-add-row')
    expect(latestMarkdown(wrapper)).toContain('| A1 | B1 | C1 |')
    expect(latestMarkdown(wrapper)).toContain('|  |  |  |')
    expect(latestMarkdown(wrapper)).toContain('| A2 | B2 | C2 |')

    await clickToolbarButton(wrapper, 'task-description-table-delete-row')
    expect(latestMarkdown(wrapper)).not.toContain('| A1 | B1 | C1 |')
    expect(latestMarkdown(wrapper)).toContain('|  |  |  |')
    expect(latestMarkdown(wrapper)).toContain('| A2 | B2 | C2 |')
  })

  it('deletes the current table from the contextual table toolbar', async () => {
    const { wrapper } = await mountTableEditor()

    await clickToolbarButton(wrapper, 'task-description-table-delete-table')

    expect(latestMarkdown(wrapper)).toBe('')
    expect(wrapper.find('[data-testid="task-description-table-toolbar-anchor"]').exists()).toBe(false)
  })

  it('falls back to rendered markdown when collab doc stays empty', async () => {
    const collabDoc = new Y.Doc()
    collabDoc.getXmlFragment('task_description')

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '**Bold** text',
        collabDoc,
        allowLocalDraftSeed: false,
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    expect(wrapper.get('[data-testid="task-description-editor-fallback"] .markdown-body strong').text()).toBe('Bold')
  })

  it('lets a second viewer edit Rendered after the shared description arrives', async () => {
    const firstDoc = new Y.Doc()
    const secondDoc = new Y.Doc()
    const firstPresence = new Awareness(firstDoc)
    const secondPresence = new Awareness(secondDoc)
    const first = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'Shared text', collabDoc: firstDoc, collabProvider: { awareness: firstPresence }, uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    const second = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Saved preview', collabDoc: secondDoc, collabProvider: { awareness: secondPresence, snapshotContent: true },
        allowLocalDraftSeed: false, collabHasRemotePeers: true, uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    try {
      await waitForRichEditor(first)
      await waitForEditorText(first, 'Shared text')
      await waitForRichEditor(second)
      expect(second.get('[data-testid="task-description-editor-fallback"]').text()).toContain('Syncing')
      Y.applyUpdate(secondDoc, Y.encodeStateAsUpdate(firstDoc), 'remote')
      await second.setProps({ hasSyncedContent: true })
      await waitForEditorText(second, 'Shared text')
      expect(second.emitted('hydrateContent')).toContainEqual(['Shared text'])
      expect(second.find('[data-testid="task-description-editor-fallback"]').exists()).toBe(false)
      expect(second.get('[contenteditable="true"]').isVisible()).toBe(true)
      getEditor(second).commands.insertContent('Second viewer edit ')
      expect(second.emitted('hydrateContent')?.flat().join(' ')).not.toContain('Second viewer edit')
      Y.applyUpdate(firstDoc, Y.encodeStateAsUpdate(secondDoc), 'remote')
      await waitForEditorText(first, 'Second viewer edit')
      expect(first.emitted('hydrateContent')?.flat().join(' ') ?? '').not.toContain('Second viewer edit')
      expect(getEditor(first).getText()).toBe(getEditor(second).getText())
    } finally {
      first.unmount()
      second.unmount()
      firstDoc.destroy()
      secondDoc.destroy()
    }
  })

  it('keeps selection formatting available when Rendered finishes syncing', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'select me', editable: false, uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    try {
      await waitForRichEditor(wrapper)
      await wrapper.setProps({ editable: true })
      const editor = getEditor(wrapper)
      editor.view.focus()
      editor.commands.setTextSelection({ from: 1, to: 10 })
      const menu = '[data-testid="task-description-bubble-menu"]'
      await vi.waitFor(() => expect(wrapper.find(menu).exists()).toBe(true))
      const bold = wrapper.get(menu).findAll('button').find(button => button.text() === 'Bold')!
      await bold.trigger('click')
      expect(editor.getHTML()).toContain('<strong>select me</strong>')
    } finally {
      wrapper.unmount()
    }
  })

  const numbered = '[data-testid="task-description-bubble-ordered-list"]'
  const bulleted = '[data-testid="task-description-bubble-bullet-list"]'

  async function clickListButton(wrapper: ReturnType<typeof mount>, selector: string) {
    const button = wrapper.get(selector)
    // A cancelled pointerdown suppresses the browser's compatibility mousedown.
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true })
    if (button.element.dispatchEvent(down)) await button.trigger('mousedown')
    await button.trigger('click')
    await flushPromises()
  }

  async function selectForList(wrapper: ReturnType<typeof mount>, first: string, last: string) {
    const editor = getEditor(wrapper)
    editor.view.focus()
    selectTextRangeInEditor(editor, first, last)
    await vi.waitFor(() => expect(wrapper.find('[data-testid="task-description-bubble-menu"]').exists()).toBe(true))
    return editor
  }

  it('formats selected lines with list icons after sync and preserves the result in Markdown', async () => {
    const source = 'Before\n\nfirst\n**second**\n\n[third](https://example.org)\n\nAfter'
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: source, ownerKind: 'task', editable: false, uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await wrapper.setProps({ editable: true })
    const editor = await selectForList(wrapper, 'first', 'third')
    for (const [selector, label] of [[numbered, 'Numbered list'], [bulleted, 'Bulleted list']] as const) {
      const button = wrapper.get(selector)
      expect(button.attributes('title')).toBe(label)
      expect(button.attributes('aria-label')).toBe(label)
      expect(button.get('svg').attributes('aria-hidden')).toBe('true')
      expect(button.attributes('aria-pressed')).toBe('false')
    }
    await clickListButton(wrapper, numbered)
    expect(editor.view.hasFocus()).toBe(true)
    expect(editor.state.selection.empty).toBe(false)
    expect(wrapper.get(numbered).attributes('aria-pressed')).toBe('true')
    const markdown = 'Before\n\n1. first\n2. **second**\n3. [third](https://example.org)\n\nAfter'
    expect(wrapper.emitted('localEdit')).toEqual([[markdown]])
    expect(latestMarkdown(wrapper)).toBe(markdown)
    const reopened = mount(TaskDescriptionRichEditor, {
      props: { modelValue: markdown, ownerKind: 'task', uploadAttachments: vi.fn() },
    })
    await waitForRichEditor(reopened)
    expect(reopened.findAll('ol > li')).toHaveLength(3)
    expect(reopened.get('ol strong').text()).toBe('second')
    expect(reopened.get('ol a').attributes('href')).toBe('https://example.org')
    await clickListButton(wrapper, bulleted)
    expect(wrapper.get(bulleted).attributes('aria-pressed')).toBe('true')
    expect(wrapper.get(numbered).attributes('aria-pressed')).toBe('false')
    expect(wrapper.findAll('.ProseMirror ul > li')).toHaveLength(3)
    await clickListButton(wrapper, bulleted)
    expect(wrapper.find('.ProseMirror li').exists()).toBe(false)
    expect(editor.commands.undo()).toBe(true)
    expect(wrapper.findAll('.ProseMirror ul > li')).toHaveLength(3)
    await wrapper.setProps({ editable: false })
    expect(wrapper.find(numbered).exists()).toBe(false)
  })

  it('shares a list edit and its undo without creating a local edit on the peer', async () => {
    await withSharedEditors('one\ntwo\n\nend', 'end', async (first, second) => {
      const editor = await selectForList(first, 'one', 'two')
      const before = editor.getJSON()
      await clickListButton(first, bulleted)
      expect(first.emitted('localEdit')).toEqual([['- one\n- two\n\nend']])
      expect(getEditor(second).getJSON()).toEqual(editor.getJSON())
      expect(second.emitted('localEdit')).toBeUndefined()
      editor.view.dom.blur()
      await nextTick()
      expect(first.find(bulleted).exists()).toBe(false)
      expect(editor.commands.undo()).toBe(true)
      await flushPromises()
      expect(latestMarkdown(first)).toBe('one\ntwo\n\nend')
      expect(editor.getJSON()).toEqual(before)
      expect(getEditor(second).getJSON()).toEqual(before)
    })
  })

  it('disables both list actions inside code blocks', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '```\ncode\n```', uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await selectForList(wrapper, 'code', 'code')
    for (const selector of [numbered, bulleted]) expect(wrapper.get(selector).attributes('disabled')).toBeDefined()
    expect(wrapper.emitted('localEdit')).toBeUndefined()
  })

  it('highlights a list selected with Select All despite the trailing empty paragraph', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '1. Alpha\n2. Beta', ownerKind: 'task', uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    editor.view.focus()
    editor.commands.selectAll()
    await vi.waitFor(() => expect(wrapper.find(numbered).exists()).toBe(true))
    expect(wrapper.get(numbered).attributes('aria-pressed')).toBe('true')
    await clickListButton(wrapper, numbered)
    expect(latestMarkdown(wrapper)).toBe('Alpha\n\nBeta')
  })

  it('keeps the document selection menu unchanged', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: 'one\ntwo', ownerKind: 'document', uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await selectForList(wrapper, 'one', 'two')
    expect(wrapper.find(numbered).exists()).toBe(false)
    expect(wrapper.find(bulleted).exists()).toBe(false)
  })

  it('offers the same list icons on an empty task description line', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: { modelValue: '', attachmentUploadMode: 'task-staged', uploadAttachments: vi.fn() },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    editor.view.focus()
    const menu = '[data-testid="task-description-floating-menu"]'
    await vi.waitFor(() => expect(wrapper.find(menu).exists()).toBe(true))
    expect(wrapper.get(menu).findAll('button svg')).toHaveLength(2)
    await wrapper.get(`${menu} [aria-label="Numbered list"]`).trigger('click')
    expect(editor.isActive('orderedList')).toBe(true)
  })

  it('opens a synchronized empty description for editing when saved Markdown is stale', async () => {
    const collabDoc = new Y.Doc()
    const fragment = collabDoc.getXmlFragment('task_description')
    fragment.insert(0, [new Y.XmlElement('paragraph')])
    fragment.delete(0, 1)
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Removed text', collabDoc, hasSyncedContent: true,
        allowLocalDraftSeed: false, collabHasRemotePeers: true, uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await waitForLatestMarkdownUpdate(wrapper, '')
    expect(wrapper.find('[data-testid="task-description-editor-fallback"]').exists()).toBe(false)
    expect(wrapper.get('[contenteditable="true"]').isVisible()).toBe(true)
    wrapper.unmount()
    collabDoc.destroy()
  })

  it('highlights fenced code in the rendered markdown fallback', async () => {
    const collabDoc = new Y.Doc()
    collabDoc.getXmlFragment('task_description')

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '```python\ndef hello(name):\n    return name\n```',
        collabDoc,
        allowLocalDraftSeed: false,
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const code = wrapper.get('[data-testid="task-description-editor-fallback"] .markdown-body pre code')
    expect(code.classes()).toContain('hljs')
    expect(code.classes()).toContain('language-python')
    expect(wrapper.html()).toContain('<span class="hljs-keyword">def</span>')
  })

  it('highlights fenced code in the editable rendered description', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '```go\npackage main\nfunc main() {}\n```',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await flushPromises()

    const pre = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror pre')
    expect(pre.classes()).toContain('language-go')
    expect(pre.attributes('data-language')).toBe('Go')
    expect(wrapper.find('[data-testid="task-description-editor-content"] .ProseMirror pre .hljs-keyword').exists()).toBe(true)
  })

  it('autodetects unlabeled code blocks in the editable rendered description', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '```\nSELECT id FROM users WHERE active = true;\n```',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await flushPromises()

    const pre = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror pre')
    expect(pre.classes()).toContain('language-sql')
    expect(pre.attributes('data-language')).toBe('SQL')
    expect(wrapper.find('[data-testid="task-description-editor-content"] .ProseMirror pre .hljs-keyword').exists()).toBe(true)
  })

  it('autodetects command and JSON output blocks in the editable rendered description', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: [
          '```',
          'curl --request POST \\',
          "     --url 'https://uat.com/oauth/token?form=2' \\",
          "     --header 'Content-Type: application/x-www-form-urlencoded' \\",
          "     --header 'accept: application/json' \\",
          '     --data grant_type=client_credentials',
          '```',
          '',
          '```',
          '{"error":"invalid_scope","error_description":"The requested scope is invalid, unknown, or malformed."}%',
          '```',
        ].join('\n'),
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await flushPromises()

    const codeBlocks = wrapper.findAll('[data-testid="task-description-editor-content"] .ProseMirror pre')
    expect(codeBlocks).toHaveLength(2)
    expect(codeBlocks[0]!.classes()).toContain('language-shell')
    expect(codeBlocks[0]!.attributes('data-language')).toBe('Shell')
    expect(codeBlocks[1]!.classes()).toContain('language-json')
    expect(codeBlocks[1]!.attributes('data-language')).toBe('JSON')
    expect(wrapper.find('[data-testid="task-description-editor-content"] .ProseMirror pre.language-json .hljs-attr').exists()).toBe(true)
  })

  it('converts selected multiline text to a fenced code block', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Before\n\nline one\nline two\n\nAfter',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const editor = getEditor(wrapper)
    editor.commands.focus()
    selectTextRangeInEditor(editor, 'line one', 'line two')
    await flushPromises()
    await nextTick()
    wrapper.vm.convertSelectionToCodeBlock()
    await flushPromises()

    const codeBlocks = wrapper.findAll('[data-testid="task-description-editor-content"] .ProseMirror pre')
    expect(codeBlocks).toHaveLength(1)
    expect(codeBlocks[0]!.text()).toContain('line one')
    expect(codeBlocks[0]!.text()).toContain('line two')
    expect(latestMarkdown(wrapper)).toContain('```\nline one\nline two\n```')
  })

  it('keeps rendered mode editable after local collab content is cleared', async () => {
    const collabDoc = new Y.Doc()
    const collabFragment = collabDoc.getXmlFragment('task_description')

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '**Bold** text',
        collabDoc,
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await waitForEditorText(wrapper, 'Bold')

    const editor = getEditor(wrapper)
    expect(editor.isEditable).toBe(true)

    collabDoc.transact(() => {
      collabFragment.delete(0, collabFragment.length)
    }, 'local-clear')
    await waitForLatestMarkdownUpdate(wrapper, '')

    expect(wrapper.find('[data-testid="task-description-editor-fallback"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror').text()).toBe('')
    expect(editor.isEditable).toBe(true)
  })

  it('applies remote collab clears without showing stale rendered fallback', async () => {
    const collabDoc = new Y.Doc()
    collabDoc.getXmlFragment('task_description')

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '**Bold** text',
        collabDoc,
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await waitForEditorText(wrapper, 'Bold')

    const remoteDoc = new Y.Doc()
    const remoteFragment = remoteDoc.getXmlFragment('task_description')
    Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(collabDoc), 'initial-sync')

    let remoteClearUpdate: Uint8Array | null = null
    remoteDoc.on('update', (update, origin) => {
      if (origin === 'remote-clear') {
        remoteClearUpdate = update
      }
    })
    remoteDoc.transact(() => {
      remoteFragment.delete(0, remoteFragment.length)
    }, 'remote-clear')

    expect(remoteClearUpdate).not.toBeNull()
    Y.applyUpdate(collabDoc, remoteClearUpdate!, 'remote')
    await waitForLatestMarkdownUpdate(wrapper, '')

    expect(wrapper.find('[data-testid="task-description-editor-fallback"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror').text()).toBe('')
    expect(getEditor(wrapper).isEditable).toBe(true)
  })

  it('forces markdown draft into the collab doc only when the editor content differs', async () => {
    const collabDoc = new Y.Doc()
    collabDoc.getXmlFragment('task_description')

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '**Old** text',
        collabDoc,
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await waitForEditorText(wrapper, 'Old')

    let updateCount = 0
    collabDoc.on('update', () => {
      updateCount += 1
    })

    await wrapper.setProps({
      modelValue: '## New\n\nBody',
      forceLocalSyncToken: 1,
    })
    await flushPromises()

    expect(updateCount).toBeGreaterThan(0)
    expect(collabDoc.getXmlFragment('task_description').length).toBeGreaterThan(0)
    await waitForEditorText(wrapper, 'New')
    await waitForEditorText(wrapper, 'Body')

    updateCount = 0
    await wrapper.setProps({
      forceLocalSyncToken: 2,
    })
    await flushPromises()

    expect(updateCount).toBe(0)
  })

  it('does not force a whole-document markdown replacement while remote collaborators are active', async () => {
    const collabDoc = new Y.Doc()
    const collabFragment = collabDoc.getXmlFragment('task_description')

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '**Old** text',
        collabDoc,
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await waitForEditorText(wrapper, 'Old')

    let updateCount = 0
    collabDoc.on('update', () => {
      updateCount += 1
    })

    await wrapper.setProps({
      modelValue: '## New\n\nBody',
      forceLocalSyncToken: 1,
      collabHasRemotePeers: true,
    })
    await flushPromises()

    expect(updateCount).toBe(0)
    expect(String(collabFragment)).not.toContain('New')
    expect(String(collabFragment)).toContain('Old')
  })

  it('handles scroll-to-selection when the caret is already visible in the task body', async () => {
    const host = mountScrollHost()
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Visible caret',
        uploadAttachments: vi.fn(),
      },
      attachTo: host,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue(rect(180, 198))

    expect(scrollToSelectionHandled(editor)).toBe(true)
  })

  it('allows default scroll-to-selection when the caret is outside the task body viewport', async () => {
    const host = mountScrollHost()
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Hidden caret',
        uploadAttachments: vi.fn(),
      },
      attachTo: host,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue(rect(430, 448))

    expect(scrollToSelectionHandled(editor)).toBe(false)
  })

  it('falls back to default scroll-to-selection when caret layout cannot be read', async () => {
    const host = mountScrollHost()
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Missing layout',
        uploadAttachments: vi.fn(),
      },
      attachTo: host,
    })
    await waitForRichEditor(wrapper)
    const editor = getEditor(wrapper)
    vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(() => {
      throw new Error('layout unavailable')
    })

    expect(scrollToSelectionHandled(editor)).toBe(false)
  })

  it('uploads image files from the rendered editor and serializes them back to markdown tokens', async () => {
    vi.mocked(uploadOwnedAttachment).mockResolvedValue({
      id: 'att-image',
      file_name: 'Photo.png',
      mime_type: 'image/png',
    })

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '',
        ownerKind: 'task',
        ownerId: 'task-1',
        uploadAttachments: async (files: File[]) => Promise.all(files.map(file => uploadOwnedAttachment('task', 'task-1', file))),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const editorEl = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror')
    await editorEl.trigger('paste', {
      clipboardData: {
        files: [new File(['img'], 'Photo.png', { type: 'image/png' })],
        getData: () => '',
      },
    })
    await flushPromises()

    const updates = wrapper.emitted('update:modelValue') ?? []
    const latest = updates[updates.length - 1]?.[0] as string
    expect(latest).toContain('![Photo.png](msgnr-attachment://task/task-1/att-image)')
    expect(uploadOwnedAttachment).toHaveBeenCalledWith('task', 'task-1', expect.any(File))
    expect(fetchOwnedAttachmentBlob).toHaveBeenCalledWith('task', 'task-1', 'att-image')
  })

  it('uploads create-task staged images from the rendered editor', async () => {
    const uploadStaged = vi.fn(async () => [{
      id: 'staged-1',
      file_name: 'Photo.png',
      mime_type: 'image/png',
    }])

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '',
        attachmentUploadMode: 'task-staged',
        uploadAttachments: uploadStaged,
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const editorEl = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror')
    await editorEl.trigger('paste', {
      clipboardData: {
        files: [new File(['img'], 'Photo.png', { type: 'image/png' })],
        getData: () => '',
      },
    })
    await flushPromises()

    const updates = wrapper.emitted('update:modelValue') ?? []
    const latest = updates[updates.length - 1]?.[0] as string
    expect(uploadStaged).toHaveBeenCalledWith([expect.any(File)])
    expect(latest).toContain('![Photo.png](msgnr-staged-attachment://task/staged-1)')
    expect(tasksFetchStagedAttachmentBlob).toHaveBeenCalledWith('staged-1')
    expect(fetchOwnedAttachmentBlob).not.toHaveBeenCalled()
  })

  it('opens inline attachment images in a lightbox and closes it with every supported action', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '![Photo.png](msgnr-attachment://task/task-1/att-image)',
        ownerKind: 'task',
        ownerId: 'task-1',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)
    await flushPromises()

    const image = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror img')
    expect(image.attributes('src')).toBe('blob:editor')

    async function openLightbox() {
      await image.trigger('click')
      await flushPromises()
      return document.body.querySelector<HTMLElement>('[data-testid="task-description-image-lightbox"]')
    }

    let lightbox = await openLightbox()
    expect(lightbox).not.toBeNull()
    expect(lightbox?.querySelector('img')?.getAttribute('src')).toBe('blob:editor')
    expect(lightbox?.querySelector('img')?.getAttribute('alt')).toBe('Photo.png')
    expect(fetchOwnedAttachmentBlob).toHaveBeenCalledTimes(1)

    const closeButton = lightbox?.querySelector<HTMLButtonElement>('[data-testid="task-description-image-lightbox-close"]')
    expect(closeButton).not.toBeNull()
    closeButton?.click()
    await flushPromises()
    expect(document.body.querySelector('[data-testid="task-description-image-lightbox"]')).toBeNull()

    lightbox = await openLightbox()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(lightbox).not.toBeNull()
    expect(document.body.querySelector('[data-testid="task-description-image-lightbox"]')).toBeNull()

    lightbox = await openLightbox()
    lightbox?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await flushPromises()
    expect(document.body.querySelector('[data-testid="task-description-image-lightbox"]')).toBeNull()
  })

  it('opens attachment links from the editor on first mouse press', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '[Spec.pdf](msgnr-attachment://document/doc-1/att-2)',
        ownerKind: 'document',
        ownerId: 'doc-1',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const link = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror a')
    link.element.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }))
    await flushPromises()

    expect(fetchOwnedAttachmentBlob).toHaveBeenCalledWith('document', 'doc-1', 'att-2')
    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank')
    const opened = vi.mocked(window.open).mock.results[0]?.value as { location: { replace: ReturnType<typeof vi.fn> } }
    expect(opened.location.replace).toHaveBeenCalledWith('blob:editor')
  })

  it('opens normal markdown links from the editor on first mouse press', async () => {
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '[OpenAI](https://openai.com)',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const link = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror a')
    link.element.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }))
    await flushPromises()

    expect(fetchOwnedAttachmentBlob).not.toHaveBeenCalled()
    expect(window.open).toHaveBeenCalledWith('https://openai.com/', '_blank')
    const opened = vi.mocked(window.open).mock.results[0]?.value as { focus: ReturnType<typeof vi.fn> }
    expect(opened.focus).toHaveBeenCalled()
  })

  it('opens task mention links from the editor on first mouse press', async () => {
    const pushSpy = vi.spyOn(router, 'push').mockResolvedValue(undefined as never)
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'See [@TASK-123 Fix search](/tasks/task-123)',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const link = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror a')
    link.element.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }))
    await flushPromises()

    expect(pushSpy).toHaveBeenCalledWith('/tasks/task-123')
    pushSpy.mockRestore()
  })

  it('opens a direct message when a user mention is pressed in the editor', async () => {
    const chatStore = useChatStore()
    const openDirectMessageSpy = vi.spyOn(chatStore, 'openDirectMessage').mockImplementation(() => {})
    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: 'Hello [@Alice Example](msgnr-mention://user/user-1)',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const link = wrapper.get('[data-testid="task-description-editor-content"] .ProseMirror a')
    link.element.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }))
    await flushPromises()

    expect(createOrOpenDm).toHaveBeenCalledWith('user-1')
    expect(openDirectMessageSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: 'dm-1',
      userId: 'user-1',
      displayName: 'Alice Example',
    }))
  })

  it('opens mention picker and inserts markdown-backed user mentions', async () => {
    vi.useFakeTimers()
    vi.mocked(tasksListUsers).mockResolvedValue([
      {
        id: 'user-1',
        display_name: 'Alice Example',
        email: 'alice@example.com',
        avatar_url: 'https://example.com/alice.png',
      },
    ])

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
      global: {
        stubs: {
          UserAvatar: true,
        },
      },
    })
    await waitForRichEditor(wrapper)

    const editor = getEditor(wrapper)
    editor.commands.focus('end')
    editor.commands.insertContent('@ali')
    await nextTick()
    vi.advanceTimersByTime(130)
    await flushPromises()

    expect(document.body.textContent).toContain('Tag search')
    wrapper.getComponent(MessageTagPicker).vm.$emit('select', {
      kind: 'user',
      id: 'user-1',
      label: '@Alice Example',
      subtitle: 'alice@example.com',
      href: 'msgnr-mention://user/user-1',
      icon: '@',
      flatIndex: 0,
    })
    await flushPromises()

    const updates = wrapper.emitted('update:modelValue') ?? []
    const latest = updates[updates.length - 1]?.[0] as string
    expect(latest).toContain('[@Alice Example](msgnr-mention://user/user-1)')
    vi.useRealTimers()
  })

  it('does not open mention picker inside code blocks', async () => {
    vi.useFakeTimers()
    vi.mocked(tasksListUsers).mockResolvedValue([
      {
        id: 'user-1',
        display_name: 'Alice Example',
        email: 'alice@example.com',
      },
    ])

    const wrapper = mount(TaskDescriptionRichEditor, {
      props: {
        modelValue: '',
        uploadAttachments: vi.fn(),
      },
      attachTo: document.body,
    })
    await waitForRichEditor(wrapper)

    const editor = getEditor(wrapper)
    editor.commands.focus('end')
    editor.commands.setCodeBlock()
    editor.commands.insertContent('@ali')
    await nextTick()
    vi.advanceTimersByTime(130)
    await flushPromises()

    expect(wrapper.getComponent(MessageTagPicker).props('open')).toBe(false)
    vi.useRealTimers()
  })
})
