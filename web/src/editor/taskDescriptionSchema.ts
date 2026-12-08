import { getSchema, Node as TiptapNode, type AnyExtension } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Link from '@tiptap/extension-link'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableHeader from '@tiptap/extension-table-header'
import TableCell from '@tiptap/extension-table-cell'
import { CodeBlockHighlightExtension } from '@/editor/codeBlockHighlight'
import { FenceOnEnterExtension } from '@/editor/richTextShortcuts'
import { TASK_TABLE_CELL_MIN_WIDTH, TaskTableNodeViewExtension } from '@/editor/taskTableView'
import { DOMParser, type Schema } from '@tiptap/pm/model'
import { prosemirrorToYXmlFragment } from '@tiptap/y-tiptap'
import { Doc, encodeStateAsUpdate } from 'yjs'
import { digest } from 'lib0/hash/sha256'
import { renderTaskMarkdownToHtml } from '@/utils/taskMarkdown'
import { isSafeMessageUrl } from '@/utils/linkNavigation'

const AttachmentImage = TiptapNode.create({
  name: 'image',
  group: 'block',
  draggable: true,
  selectable: true,
  atom: true,
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: '' },
      title: { default: null },
    }
  },
  parseHTML() {
    return [{ tag: 'img[src]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['img', HTMLAttributes]
  },
})

export function taskDescriptionExtensions(collaborative: boolean, autoLinkUrls = false): AnyExtension[] {
  return [
    StarterKit.configure({
      undoRedo: collaborative ? false : {},
      link: false,
    }),
    FenceOnEnterExtension,
    CodeBlockHighlightExtension,
    Link.configure({
      openOnClick: false,
      autolink: autoLinkUrls,
      defaultProtocol: 'https',
      ...(autoLinkUrls ? {
        isAllowedUri: (url: string, { defaultValidate }: { defaultValidate: (url: string) => boolean }) =>
          isSafeMessageUrl(url) && (
            /^(?:msgnr-attachment|msgnr-staged-attachment|msgnr-mention):\/\//.test(url.trim()) || defaultValidate(url)
          ),
      } : {}),
    }),
    TaskList,
    TaskItem.configure({
      nested: true,
      HTMLAttributes: {
        'data-type': 'taskItem',
      },
    }),
    AttachmentImage,
    TaskTableNodeViewExtension,
    Table.configure({
      cellMinWidth: TASK_TABLE_CELL_MIN_WIDTH,
      resizable: false,
    }),
    TableRow,
    TableHeader,
    TableCell,
  ]
}

export function parseTaskDescriptionHtml(schema: Schema, html: string) {
  const wrapper = document.createElement('div')
  wrapper.innerHTML = html
  return DOMParser.fromSchema(schema).parse(wrapper)
}

let seedSchema: Schema | undefined

export function parseTaskDescriptionMarkdown(schema: Schema, markdown: string, html = renderTaskMarkdownToHtml(markdown)) {
  const content = parseTaskDescriptionHtml(schema, html)
  if (markdown.trim() && schema.topNodeType.createAndFill()?.eq(content)) {
    // A source-only description (e.g. link definitions) has no rendered nodes.
    return schema.node('doc', null, schema.node('paragraph', null, schema.text(markdown)))
  }
  return content
}

// Build outside the live room. Concurrent viewers must apply only the one
// snapshot selected by the server, never their own speculative copy.
export function createTaskDescriptionSnapshot(markdown: string): Uint8Array {
  const schema = seedSchema ??= getSchema(taskDescriptionExtensions(true))
  const content = parseTaskDescriptionMarkdown(schema, markdown)
  const seed = new Doc()
  try {
    // Rebuilding the same saved content after a room restart must preserve its
    // Yjs identities, including the targets of deletions in a returning tab.
    // Use a 48-bit digest above the 32-bit range used for live Yjs client IDs.
    const hash = digest(new TextEncoder().encode(JSON.stringify(content.toJSON())))
    const bytes = new DataView(hash.buffer, hash.byteOffset, hash.byteLength)
    seed.clientID = 2 ** 48 + bytes.getUint32(0) * 65536 + bytes.getUint16(4)
    prosemirrorToYXmlFragment(content, seed.getXmlFragment('task_description'))
    return encodeStateAsUpdate(seed)
  } finally {
    seed.destroy()
  }
}
