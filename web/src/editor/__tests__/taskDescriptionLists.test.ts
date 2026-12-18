import { Editor } from '@tiptap/core'
import { AllSelection, TextSelection } from '@tiptap/pm/state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { taskDescriptionExtensions } from '@/editor/taskDescriptionSchema'
import { toggleTaskDescriptionList, type TaskListKind } from '@/editor/taskDescriptionLists'
import { tiptapJsonToMarkdown } from '@/utils/tiptapMarkdown'

let editor: Editor
afterEach(() => editor?.destroy())

function select(html: string, anchor: number | string, head: number | string) {
  editor = new Editor({ extensions: taskDescriptionExtensions(false), content: html })
  const { doc, tr } = editor.state
  function position(value: number | string, end: boolean) {
    if (typeof value === 'number') return value
    let result = -1
    doc.descendants((node, pos) => {
      if (node.isText && node.text === value) result = pos + (end ? value.length : 0)
    })
    if (result < 0) throw new Error(`Missing text: ${value}`)
    return result
  }
  editor.view.dispatch(tr.setSelection(TextSelection.create(doc, position(anchor, false), position(head, true))))
}

function apply(kind: TaskListKind) {
  const { view } = editor
  expect(toggleTaskDescriptionList(kind)(view.state)).toBe(true)
  expect(toggleTaskDescriptionList(kind)(view.state, view.dispatch, view)).toBe(true)
  view.state.doc.check()
  return tiptapJsonToMarkdown(editor.getJSON())
}

describe('task description list formatting', () => {
  it('isolates explicit lines, preserves reversed selection and marks, and undoes each click', () => {
    select('<p>before<br>one<br><strong>two</strong><br>after</p>', 13, 9)
    const before = editor.getJSON()
    const edit = vi.fn()
    editor.on('update', edit)
    expect(apply('orderedList')).toBe('before\n\n1. one\n2. **two**\n\nafter')
    expect(editor.state.selection.anchor).toBeGreaterThan(editor.state.selection.head)
    expect(edit).toHaveBeenCalledTimes(1)
    expect(apply('bulletList')).toBe('before\n\n- one\n- **two**\n\nafter')
    expect(apply('bulletList')).toBe('before\n\none\n\n**two**\n\nafter')
    for (const tag of ['ul', 'ol']) {
      expect(editor.commands.undo()).toBe(true)
      expect(editor.getHTML()).toContain(`<${tag}>`)
    }
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getJSON()).toEqual(before)
  })

  it('preserves untouched hard breaks around mixed paragraphs and linked text', () => {
    select('<p>A<br>B<br>first</p><p><a href="https://example.org">link</a><br>third<br>C<br>D</p>', 'first', 'third')
    expect(apply('bulletList')).toBe('A  \nB\n\n- first\n- [link](https://example.org)\n- third\n\nC  \nD')
  })

  it.each([
    ['<p>one<br>two<br>three</p>', 9],
    ['<p>one</p><p>two</p><p>three</p>', 11],
  ] as const)('excludes the untouched line at the end of a selection in %s', (html, end) => {
    select(html, 1, end)
    expect(apply('orderedList')).toBe('1. one\n2. two\n\nthree')
    expect(apply('bulletList')).toBe('- one\n- two\n\nthree')
  })

  it('converts the entire touched line when just one word is selected', () => {
    select('<p>first<br>two words<br>last</p>', 8, 10)
    expect(apply('bulletList')).toBe('first\n\n- two words\n\nlast')
  })

  it('handles select all and preserves blank lines between items', () => {
    select('<p>one<br><br>three</p><p>four</p>', 1, 2)
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)))
    expect(apply('orderedList')).toBe('1. one\n2.\n3. three\n4. four')
    expect(apply('bulletList')).toBe('- one\n-\n- three\n- four')
  })

  it('changes just the selected items and preserves the numbering of their siblings', () => {
    select('<ol start="3"><li>one</li><li>two</li><li>three</li><li>four</li></ol>', 'two', 'three')
    expect(apply('bulletList')).toBe('3. one\n\n- two\n- three\n\n6. four')
    expect(apply('bulletList')).toBe('3. one\n\ntwo\n\nthree\n\n6. four')
  })

  it('removes the first numbered item without resetting the remaining list to one', () => {
    select('<ol><li>one</li><li>two</li><li>three</li></ol>', 'one', 'one')
    expect(apply('orderedList')).toBe('one\n\n2. two\n3. three')
  })

  it('splits explicit lines when changing the type of a multiline list item', () => {
    select('<ul><li><p>first<br>second<br>third</p></li></ul>', 'first', 'second')
    expect(apply('orderedList')).toBe('1. first\n2. second\n\n- third')
  })

  it('keeps the next number when an item becomes several lines', () => {
    select('<ol start="7"><li><p>one<br>two</p></li><li>next</li></ol>', 'one', 'two')
    expect(apply('bulletList')).toBe('- one\n- two\n\n8. next')
  })

  it('keeps a quote and the contents of a selected heading', () => {
    select('<blockquote><h2>Title</h2><p>body</p></blockquote>', 'Title', 'body')
    expect(apply('bulletList')).toBe('> - Title\n> - body')
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getHTML()).toContain('<h2>Title</h2>')
  })

  it('rechecks permission before applying a command', () => {
    select('<p>one</p><p>two</p>', 'one', 'two')
    const command = toggleTaskDescriptionList('orderedList')
    expect(command(editor.state)).toBe(true)
    editor.setEditable(false)
    const dispatch = vi.fn()
    expect(command(editor.state, dispatch, editor.view)).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it.each([
    ['<pre><code>code</code></pre>', 'code', 'code'],
    ['<p>before</p><pre><code>code</code></pre><p>after</p>', 'before', 'after'],
    ['<table><tr><td><p>cell</p></td></tr></table>', 'cell', 'cell'],
    ['<ul data-type="taskList"><li data-type="taskItem"><p>task</p></li></ul>', 'task', 'task'],
    ['<p>before</p><img src="image.png"><p>after</p>', 'before', 'after'],
    ['<p>caret</p>', 2, 2],
  ] as const)('rejects unsupported selections without dispatching for %s', (html, from, to) => {
    select(html, from, to)
    const dispatch = vi.fn()
    expect(toggleTaskDescriptionList('orderedList')(editor.state)).toBe(false)
    expect(toggleTaskDescriptionList('bulletList')(editor.state, dispatch, editor.view)).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })
})
