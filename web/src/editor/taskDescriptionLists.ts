import { createChainableState } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { Fragment, NodeRange, Slice } from '@tiptap/pm/model'
import { liftListItem, wrapRangeInList } from '@tiptap/pm/schema-list'
import { AllSelection, Selection, TextSelection, type Command, type EditorState, type Transaction } from '@tiptap/pm/state'
import { yUndoPluginKey } from '@tiptap/y-tiptap'

export type TaskListKind = 'bulletList' | 'orderedList'

function selectedLines({ selection, doc }: EditorState): TextSelection | null {
  if (selection instanceof AllSelection) selection = TextSelection.between(selection.$from, selection.$to)
  if (!(selection instanceof TextSelection) || selection.empty) return null

  // Dragging down to column zero selects the preceding newline, not the next line.
  const { $to, from, to } = selection
  let end = to
  if ($to.parentOffset === 0) {
    end = Selection.findFrom(doc.resolve($to.before()), -1, true)?.to ?? to
  } else if ($to.nodeBefore?.type.name === 'hardBreak') {
    end--
  }
  if (end <= from) return null
  if (end === to) return selection
  return selection.anchor === from ? TextSelection.create(doc, from, end) : TextSelection.create(doc, end, from)
}

function splitSelectedLines(tr: Transaction, range: NodeRange, inList: boolean) {
  const { from, to } = tr.selection
  const breaks: number[] = []
  // Only split the nearest boundary on either side. Other unselected lines
  // in the same paragraphs keep their original hard breaks.
  tr.doc.nodesBetween(range.start, range.end, (node, pos) => {
    if (node.type.name !== 'hardBreak') return
    if (pos < from) breaks[0] = pos
    else if (!breaks.length || breaks[breaks.length - 1]! < to) breaks.push(pos)
  })
  if (!breaks.length) return
  // An open slice closes the line before the break and opens the next one,
  // without replacing text or invalidating positions inside either line.
  const { nodes } = tr.doc.type.schema
  const paragraph = nodes.paragraph!.create()
  const block = inList ? nodes.listItem!.create(null, paragraph) : paragraph
  const depth = inList ? 2 : 1
  const boundary = new Slice(Fragment.fromArray([block, block]), depth, depth)
  for (const pos of breaks.reverse()) tr.replace(pos, pos + 1, boundary)
}

function toggleItems(state: EditorState, tr: Transaction, list: NodeRange, kind: TaskListKind) {
  const { parent, depth } = list
  const { start, end, startIndex, endIndex, parent: splitList } = new NodeRange(tr.selection.$from, tr.selection.$to, depth)
  const remaining = splitList.childCount - endIndex
  if (parent.type.name === kind) {
    const current = createChainableState({ state, transaction: tr })
    if (!liftListItem(state.schema.nodes.listItem!)(current, () => {})) return false
  } else {
    // Switching the parent node directly would change every sibling as well.
    if (remaining) tr.split(end)
    if (startIndex > 0) tr.split(start)
    tr.setNodeMarkup(startIndex > 0 ? start + 1 : start - 1, state.schema.nodes[kind]!)
  }
  if (remaining && parent.type.name === 'orderedList') {
    // Count from the original end, as a single item can have several lines.
    tr.setNodeAttribute(tr.selection.$to.after(depth), 'start', parent.attrs.start + parent.childCount - remaining)
  }
  return true
}

// Toolbar state and execution must agree on the actual lines, especially
// for Select All, which can include Tiptap's trailing empty paragraph.
export function resolveTaskListSelection(state: EditorState) {
  const selection = selectedLines(state)
  if (!selection) return null
  const { $from, $to } = selection
  const list = $from.blockRange($to, node => node.type.name === 'bulletList' || node.type.name === 'orderedList')
  const range = list ?? $from.blockRange($to)
  if (!range) return null

  // Keep structured content such as tables, checklists and code intact.
  const containerDepth = list ? range.depth - 1 : range.depth
  for (let d = 1; d <= containerDepth; d++) {
    if ($from.node(d).type.name !== 'blockquote') return null
  }
  for (let i = range.startIndex; i < range.endIndex; i++) {
    const block = range.parent.child(i)
    if (list) {
      if (block.childCount !== 1 || block.firstChild?.type.name !== 'paragraph') return null
    } else if (block.type.name !== 'paragraph' && block.type.name !== 'heading') return null
  }
  return { selection, range, active: list?.parent.type.name }
}

export function toggleTaskDescriptionList(kind: TaskListKind): Command {
  return (state, dispatch, view) => {
    if (view && !view.editable) return false
    const target = resolveTaskListSelection(state)
    if (!target) return false
    if (!dispatch) return true

    const { selection, range, active } = target
    const tr = state.tr.setSelection(selection)
    splitSelectedLines(tr, range, !!active)
    if (active) {
      if (!toggleItems(state, tr, range, kind)) return false
    } else {
      tr.setBlockType(tr.selection.from, tr.selection.to, state.schema.nodes.paragraph!)
      const mapped = tr.selection.$from.blockRange(tr.selection.$to)
      if (!mapped || !wrapRangeInList(tr, mapped, state.schema.nodes[kind]!)) return false
    }

    const undo = yUndoPluginKey.getState(state)?.undoManager
    undo?.stopCapturing()
    dispatch(closeHistory(tr))
    undo?.stopCapturing()
    return true
  }
}
