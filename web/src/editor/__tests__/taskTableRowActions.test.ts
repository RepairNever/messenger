import { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it } from 'vitest'
import { taskDescriptionExtensions } from '@/editor/taskDescriptionSchema'
import {
  canRemoveTableRows, closeTableRowMenu, createTaskTableRowActionsPlugin,
  deleteTaskTableForRow, deleteTaskTableRow, openTableRowMenu,
  resolveTableRowTarget, tableRowActionsKey, tableRowTargetAt,
} from '@/editor/taskTableRowActions'

const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))

function makeEditor() {
  const editor = new Editor({
    extensions: taskDescriptionExtensions(false).filter(extension => extension.name !== 'taskTableNodeView'),
    content: '<table><tr><th>Header</th></tr><tr><td>First</td></tr><tr><td>Target</td></tr></table><p>After</p>',
  })
  editor.registerPlugin(createTaskTableRowActionsPlugin(() => {}))
  editors.push(editor)
  return editor
}

describe('task table row actions', () => {
  it('keeps the original row when another row is inserted before it', () => {
    const editor = makeEditor()
    expect(openTableRowMenu(editor.view, tableRowTargetAt(editor.state.doc, 0, 2)!)).toBe(true)
    const first = tableRowTargetAt(editor.state.doc, 0, 1)!
    editor.view.dispatch(editor.state.tr.insert(first.rowPos, editor.state.doc.nodeAt(first.rowPos)!))
    const mapped = tableRowActionsKey.getState(editor.state)!
    expect(resolveTableRowTarget(editor.state.doc, mapped)?.row.textContent).toBe('Target')
    expect(deleteTaskTableRow(editor.view)).toBe(true)
    expect(editor.state.doc.firstChild?.textContent).toBe('HeaderFirstFirst')
  })

  it.each(['row', 'table', 'replacement'] as const)('invalidates a removed %s instead of substituting a neighbor', change => {
    const editor = makeEditor()
    const target = tableRowTargetAt(editor.state.doc, 0, 1)!
    openTableRowMenu(editor.view, target)
    if (change === 'row') editor.view.dispatch(editor.state.tr.delete(target.rowPos, target.rowPos + editor.state.doc.nodeAt(target.rowPos)!.nodeSize))
    if (change === 'table') editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.firstChild!.nodeSize))
    if (change === 'replacement') editor.commands.setContent(editor.getJSON())
    const before = editor.getJSON()
    expect(tableRowActionsKey.getState(editor.state)).toBeNull()
    expect(deleteTaskTableRow(editor.view)).toBe(false)
    expect(editor.getJSON()).toEqual(before)
  })

  it.each([0, 1, 2])('deletes row %i and restores its exact content with undo', rowIndex => {
    const editor = makeEditor()
    const before = editor.getJSON()
    openTableRowMenu(editor.view, tableRowTargetAt(editor.state.doc, 0, rowIndex)!)
    expect(deleteTaskTableRow(editor.view)).toBe(true)
    expect(editor.state.doc.firstChild?.childCount).toBe(2)
    expect(editor.state.selection.$from.parent.isTextblock).toBe(true)
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getJSON()).toEqual(before)
  })

  it('requires Delete table for the sole remaining row', () => {
    const editor = makeEditor()
    editor.commands.setContent('<table><tr><th>Only</th></tr></table><p>After</p>')
    openTableRowMenu(editor.view, tableRowTargetAt(editor.state.doc, 0, 0)!)
    expect(deleteTaskTableRow(editor.view)).toBe(false)
    expect(deleteTaskTableForRow(editor.view)).toBe(true)
    expect(editor.getText()).toContain('After')
    expect(editor.state.selection.$from.parent.isTextblock).toBe(true)
  })

  it('rechecks editability when the action executes', () => {
    const editor = makeEditor()
    openTableRowMenu(editor.view, tableRowTargetAt(editor.state.doc, 0, 1)!)
    const before = editor.getJSON()
    editor.setEditable(false)
    expect(deleteTaskTableRow(editor.view)).toBe(false)
    expect(deleteTaskTableForRow(editor.view)).toBe(false)
    expect(editor.getJSON()).toEqual(before)
  })

  it('opens and closes without a content update or history entry', () => {
    const editor = makeEditor()
    const before = editor.getJSON()
    let edits = 0
    editor.on('update', () => { edits += 1 })
    openTableRowMenu(editor.view, tableRowTargetAt(editor.state.doc, 0, 1)!)
    closeTableRowMenu(editor.view)
    expect(editor.getJSON()).toEqual(before)
    expect(edits).toBe(0)
    expect(editor.commands.undo()).toBe(false)
  })

  it('protects the final row for single and multi-row deletion', () => {
    expect(canRemoveTableRows(1)).toBe(false)
    expect(canRemoveTableRows(3, 3)).toBe(false)
    expect(canRemoveTableRows(3, 2)).toBe(true)
  })
})
