import { Schema } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'
import { EditorView } from '@tiptap/pm/view'
import { describe, expect, it } from 'vitest'
import { attachmentInsertionPosition, createPendingAttachmentInsertionsPlugin, registerAttachmentInsertion, removeAttachmentInsertion } from '@/editor/pendingAttachmentInsertions'

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
})

function makeView(text = '') {
  return new EditorView(null, { state: EditorState.create({
    schema,
    doc: schema.node('doc', null, [schema.node('paragraph', null, text ? schema.text(text) : undefined)]),
    plugins: [createPendingAttachmentInsertionsPlugin()],
  }) })
}

describe('pending attachment insertions', () => {
  it('tracks a zero-width point in an empty document without adding content', () => {
    const view = makeView()
    const original = view.state.doc.toJSON()
    registerAttachmentInsertion(view, 'file', 1)
    expect(view.state.doc.toJSON()).toEqual(original)
    view.dispatch(view.state.tr.insertText('Typed later', 1))
    expect(attachmentInsertionPosition(view.state, 'file')).toBe(1)
    view.destroy()
  })

  it('maps edits before an insertion and keeps independent points separate', () => {
    const view = makeView('Before after')
    registerAttachmentInsertion(view, 'first', 7)
    registerAttachmentInsertion(view, 'second', 13)
    view.dispatch(view.state.tr.insertText('New ', 1))
    expect(attachmentInsertionPosition(view.state, 'first')).toBe(11)
    expect(attachmentInsertionPosition(view.state, 'second')).toBe(17)
    removeAttachmentInsertion(view, 'first')
    expect(attachmentInsertionPosition(view.state, 'first')).toBeNull()
    expect(attachmentInsertionPosition(view.state, 'second')).toBe(17)
    view.destroy()
  })

  it('moves a point inside deleted text to the start of the deletion', () => {
    const view = makeView('Before after')
    registerAttachmentInsertion(view, 'file', 7)
    view.dispatch(view.state.tr.delete(3, 10))
    expect(attachmentInsertionPosition(view.state, 'file')).toBe(3)
    view.destroy()
  })
})
