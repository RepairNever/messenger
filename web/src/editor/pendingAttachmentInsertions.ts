import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap'
import { createAbsolutePositionFromRelativePosition, createRelativePositionFromTypeIndex, type RelativePosition } from 'yjs'

export interface AttachmentInsertion {
  upload: (files: File[]) => Promise<void>
  cancel: () => void
}

interface InsertionPoint {
  position: number
  relative: RelativePosition | null
}

type Operation = { type: 'add'; id: string; point: InsertionPoint } | { type: 'remove'; id: string }
const insertionKey = new PluginKey<Map<string, InsertionPoint>>('pendingAttachmentInsertions')

export function createPendingAttachmentInsertionsPlugin() {
  return new Plugin<Map<string, InsertionPoint>>({
    key: insertionKey,
    state: {
      init: () => new Map(),
      apply(transaction, points) {
        const next = new Map<string, InsertionPoint>()
        for (const [id, point] of points) {
          next.set(id, { ...point, position: transaction.mapping.map(point.position, -1) })
        }
        const operation = transaction.getMeta(insertionKey) as Operation | undefined
        if (operation?.type === 'add') next.set(operation.id, operation.point)
        if (operation?.type === 'remove') next.delete(operation.id)
        return next
      },
    },
  })
}

export function registerAttachmentInsertion(view: EditorView, id: string, position: number) {
  const sync = ySyncPluginKey.getState(view.state)
  // Remote Yjs transactions replace the whole ProseMirror document. A relative
  // position retains the intended location through those replacements.
  let relative = sync?.binding
    ? absolutePositionToRelativePosition(position, sync.type, sync.binding.mapping)
    : null
  const absolute = relative ? createAbsolutePositionFromRelativePosition(relative, sync.doc) : null
  // Empty elements otherwise use a right-associated boundary, which would move
  // the file after text typed while its upload is pending.
  if (absolute) relative = createRelativePositionFromTypeIndex(absolute.type, absolute.index, -1)
  view.dispatch(view.state.tr.setMeta(insertionKey, {
    type: 'add', id, point: { position, relative },
  } satisfies Operation).setMeta('addToHistory', false))
}

export function attachmentInsertionPosition(state: EditorState, id: string): number | null {
  const point = insertionKey.getState(state)?.get(id)
  if (!point) return null
  if (point.relative) {
    const sync = ySyncPluginKey.getState(state)
    return sync?.binding
      ? relativePositionToAbsolutePosition(sync.doc, sync.type, point.relative, sync.binding.mapping)
      : null
  }
  return point.position
}

export function removeAttachmentInsertion(view: EditorView, id: string) {
  view.dispatch(view.state.tr.setMeta(insertionKey, { type: 'remove', id } satisfies Operation).setMeta('addToHistory', false))
}

export const PendingAttachmentInsertionsExtension = Extension.create({
  name: 'pendingAttachmentInsertions',
  addProseMirrorPlugins: () => [createPendingAttachmentInsertionsPlugin()],
})
