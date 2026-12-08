import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import { Plugin, PluginKey, Selection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { removeRow, TableMap } from '@tiptap/pm/tables'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { yUndoPluginKey } from '@tiptap/y-tiptap'

export interface TableRowTarget { tablePos: number; rowPos: number }
export interface ResolvedTableRow extends TableRowTarget {
  table: ProseMirrorNode
  row: ProseMirrorNode
  rowIndex: number
}

export const LAST_ROW_EXPLANATION = 'To remove the last row, delete the table.'
export const tableRowActionsKey = new PluginKey<TableRowTarget | null>('taskTableRowActions')

export function resolveTableRowTarget(doc: ProseMirrorNode, target: TableRowTarget): ResolvedTableRow | null {
  if (!Number.isInteger(target.tablePos) || target.tablePos < 0 || target.tablePos >= doc.content.size) return null
  const table = doc.nodeAt(target.tablePos)
  if (table?.type.spec.tableRole !== 'table') return null
  let position = target.tablePos + 1
  for (let rowIndex = 0; rowIndex < table.childCount; rowIndex += 1) {
    const row = table.child(rowIndex)
    if (position === target.rowPos && row.type.spec.tableRole === 'row') {
      return { ...target, table, row, rowIndex }
    }
    position += row.nodeSize
  }
  return null
}

export function tableRowTargetAt(doc: ProseMirrorNode, tablePos: number, rowIndex: number): TableRowTarget | null {
  if (!Number.isInteger(tablePos) || tablePos < 0 || tablePos >= doc.content.size) return null
  const table = doc.nodeAt(tablePos)
  if (table?.type.spec.tableRole !== 'table' || !Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= table.childCount) return null
  let rowPos = tablePos + 1
  for (let index = 0; index < rowIndex; index += 1) rowPos += table.child(index).nodeSize
  return { tablePos, rowPos }
}

export function activeTableRowTarget(state: EditorState): TableRowTarget | null {
  const position = state.selection.$from
  for (let depth = position.depth; depth > 1; depth -= 1) {
    if (position.node(depth).type.spec.tableRole === 'row' && position.node(depth - 1).type.spec.tableRole === 'table') {
      return { tablePos: position.before(depth - 1), rowPos: position.before(depth) }
    }
  }
  return null
}

export function canRemoveTableRows(rowCount: number, selectedRowCount = 1): boolean {
  return selectedRowCount > 0 && rowCount > selectedRowCount
}

export function openTableRowMenu(view: EditorView, target: TableRowTarget): boolean {
  if (!view.editable || !resolveTableRowTarget(view.state.doc, target)) return false
  view.dispatch(view.state.tr.setMeta(tableRowActionsKey, target).setMeta('addToHistory', false))
  return true
}

export function closeTableRowMenu(view: EditorView): void {
  if (view.isDestroyed || !tableRowActionsKey.getState(view.state)) return
  view.dispatch(view.state.tr.setMeta(tableRowActionsKey, null).setMeta('addToHistory', false))
}

export function createTaskTableRowActionsPlugin(onUpdate: (view: EditorView) => void): Plugin<TableRowTarget | null> {
  return new Plugin<TableRowTarget | null>({
    key: tableRowActionsKey,
    state: {
      init: () => null,
      apply(transaction, previous) {
        const explicit = transaction.getMeta(tableRowActionsKey) as TableRowTarget | null | undefined
        if (explicit !== undefined) return explicit && resolveTableRowTarget(transaction.doc, explicit) ? explicit : null
        if (!previous || !transaction.docChanged) return previous
        const table = transaction.mapping.mapResult(previous.tablePos, 1)
        const row = transaction.mapping.mapResult(previous.rowPos, 1)
        // Replacements (including remote Yjs snapshots) cannot establish row identity.
        if (table.deleted || row.deleted) return null
        const mapped = { tablePos: table.pos, rowPos: row.pos }
        return resolveTableRowTarget(transaction.doc, mapped) ? mapped : null
      },
    },
    props: {
      decorations(state) {
        const target = tableRowActionsKey.getState(state)
        const row = target && resolveTableRowTarget(state.doc, target)
        return row ? DecorationSet.create(state.doc, [
          Decoration.node(row.rowPos, row.rowPos + row.row.nodeSize, { class: 'task-table-row-target' }),
        ]) : null
      },
    },
    view: view => {
      queueMicrotask(() => { if (!view.isDestroyed) onUpdate(view) })
      return { update: current => onUpdate(current) }
    },
  })
}

function commitDeletion(view: EditorView, transaction: Transaction, position: number): boolean {
  const safePosition = Math.max(0, Math.min(position, transaction.doc.content.size))
  transaction.setSelection(Selection.near(transaction.doc.resolve(safePosition), 1))
  transaction.setMeta(tableRowActionsKey, null)
  const undoManager = yUndoPluginKey.getState(view.state)?.undoManager
  undoManager?.stopCapturing()
  view.dispatch(closeHistory(transaction).scrollIntoView())
  undoManager?.stopCapturing()
  view.focus()
  return true
}

export function deleteTaskTableRow(view: EditorView): boolean {
  const target = tableRowActionsKey.getState(view.state)
  const resolved = target && resolveTableRowTarget(view.state.doc, target)
  if (!view.editable || !resolved || !canRemoveTableRows(resolved.table.childCount)) return false
  const map = TableMap.get(resolved.table)
  const transaction = view.state.tr
  removeRow(transaction, {
    map, table: resolved.table, tableStart: resolved.tablePos + 1,
    left: 0, right: map.width, top: resolved.rowIndex, bottom: resolved.rowIndex + 1,
  }, resolved.rowIndex)
  const tablePos = transaction.mapping.map(resolved.tablePos, -1)
  const table = transaction.doc.nodeAt(tablePos)
  if (!table || table.type.spec.tableRole !== 'table') return false
  const nextRow = Math.min(resolved.rowIndex, table.childCount - 1)
  const nextMap = TableMap.get(table)
  return commitDeletion(view, transaction, tablePos + 1 + nextMap.map[nextRow * nextMap.width]! + 1)
}

export function deleteTaskTableForRow(view: EditorView): boolean {
  const target = tableRowActionsKey.getState(view.state)
  const resolved = target && resolveTableRowTarget(view.state.doc, target)
  if (!view.editable || !resolved) return false
  const transaction = view.state.tr.delete(resolved.tablePos, resolved.tablePos + resolved.table.nodeSize)
  return commitDeletion(view, transaction, resolved.tablePos)
}
