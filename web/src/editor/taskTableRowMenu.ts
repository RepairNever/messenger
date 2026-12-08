import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { clampTableControl, tableControlOverlayOrigin, visibleTableControlRect } from './taskTableControlsLayout'
import {
  activeTableRowTarget, canRemoveTableRows, closeTableRowMenu, deleteTaskTableForRow,
  deleteTaskTableRow, LAST_ROW_EXPLANATION, openTableRowMenu, resolveTableRowTarget,
  tableRowActionsKey, tableRowTargetAt, type TableRowTarget,
} from './taskTableRowActions'

interface TaskTableRowMenuOptions {
  view: EditorView
  wrapper: HTMLElement
  table: HTMLTableElement
  getTablePos: () => number | undefined
  beforeOpen: () => void
}

let nextRowMenuId = 0

export class TaskTableRowMenu {
  private readonly button: HTMLButtonElement
  private readonly menu: HTMLDivElement
  private readonly deleteRow: HTMLButtonElement
  private readonly deleteTable: HTMLButtonElement
  private readonly explanation: HTMLDivElement
  private hoverTarget: TableRowTarget | null = null
  private displayedTarget: TableRowTarget | null = null
  private lastDoc: ProseMirrorNode
  private destroyed = false
  private frame: number | null = null
  private readonly cleanup: Array<() => void> = []

  constructor(private readonly options: TaskTableRowMenuOptions) {
    const doc = options.wrapper.ownerDocument
    this.lastDoc = options.view.state.doc
    this.button = doc.createElement('button')
    this.menu = doc.createElement('div')
    this.deleteRow = doc.createElement('button')
    this.deleteTable = doc.createElement('button')
    this.explanation = doc.createElement('div')
    for (const button of [this.button, this.deleteRow, this.deleteTable]) button.type = 'button'
    const menuId = `task-table-row-menu-${++nextRowMenuId}`
    this.button.className = 'task-table-row-actions'
    this.button.dataset.testid = 'task-description-table-row-actions'
    this.button.textContent = '⋯'
    this.button.setAttribute('contenteditable', 'false')
    this.button.setAttribute('aria-label', 'Row actions')
    this.button.setAttribute('aria-haspopup', 'menu')
    this.button.setAttribute('aria-expanded', 'false')
    this.button.setAttribute('aria-controls', menuId)
    this.button.hidden = true
    this.menu.id = menuId
    this.menu.className = 'task-table-row-menu'
    this.menu.dataset.testid = 'task-description-table-row-menu'
    this.menu.setAttribute('contenteditable', 'false')
    this.menu.setAttribute('role', 'menu')
    this.menu.setAttribute('aria-label', 'Row actions')
    this.menu.hidden = true
    this.deleteRow.textContent = 'Delete row'
    this.deleteRow.dataset.testid = 'task-description-table-delete-row-action'
    this.deleteTable.textContent = 'Delete table'
    this.deleteTable.dataset.testid = 'task-description-table-delete-table-row-action'
    for (const item of [this.deleteRow, this.deleteTable]) {
      item.setAttribute('role', 'menuitem')
      item.tabIndex = -1
      item.className = 'task-table-row-menu-item'
    }
    this.explanation.id = `${menuId}-explanation`
    this.explanation.textContent = LAST_ROW_EXPLANATION
    this.explanation.className = 'task-table-row-menu-explanation'
    this.deleteRow.setAttribute('aria-describedby', this.explanation.id)
    this.menu.append(this.deleteRow, this.explanation, this.deleteTable)
    options.wrapper.append(this.button)
    ;(options.wrapper.closest('.dlg-overlay') ?? doc.body).append(this.menu)

    for (const name of ['pointermove', 'pointerdown']) {
      this.listen(options.wrapper, name, event => {
        if (tableRowActionsKey.getState(options.view.state)) return
        const target = this.targetFromEvent(event)
        if (target) { this.hoverTarget = target; this.sync() }
      }, true)
    }
    this.listen(options.wrapper, 'pointerleave', () => { this.hoverTarget = null; this.sync() })
    this.listen(this.button, 'click', event => {
      event.preventDefault()
      event.stopPropagation()
      if (tableRowActionsKey.getState(options.view.state)) this.close(true)
      else if (this.displayedTarget) this.open(this.displayedTarget)
    })
    this.listen(this.deleteRow, 'click', () => { deleteTaskTableRow(options.view) })
    this.listen(this.deleteTable, 'click', () => { deleteTaskTableForRow(options.view) })
    this.listen(this.menu, 'keydown', event => this.handleMenuKey(event as KeyboardEvent))
    this.listen(this.button, 'keydown', event => {
      const key = event as KeyboardEvent
      if (key.key === 'ArrowDown' && this.displayedTarget) {
        key.preventDefault()
        this.open(this.displayedTarget)
      }
    })
    this.listen(doc, 'pointerdown', event => {
      const target = event.target as Node | null
      if (target && !this.menu.contains(target) && !this.button.contains(target)) this.close(false)
    }, true)
    this.listen(doc, 'focusin', event => {
      const target = event.target as Node | null
      if (target && !this.menu.contains(target) && !this.button.contains(target)) this.close(false)
      this.sync()
    }, true)
    this.listen(doc, 'scroll', () => this.schedulePosition(), true)
    this.listen(doc.defaultView!, 'resize', () => this.schedulePosition())
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => this.schedulePosition())
      observer.observe(options.wrapper)
      observer.observe(options.table)
      this.cleanup.push(() => observer.disconnect())
    }
  }

  private listen(target: EventTarget, name: string, listener: EventListener, capture = false): void {
    target.addEventListener(name, listener, capture)
    this.cleanup.push(() => target.removeEventListener(name, listener, capture))
  }

  private targetFromEvent(event: Event): TableRowTarget | null {
    const element = event.target instanceof Element ? event.target : null
    const row = element?.closest('tr')
    const tablePos = this.options.getTablePos()
    if (!row || row.closest('table') !== this.options.table || typeof tablePos !== 'number') return null
    return tableRowTargetAt(this.options.view.state.doc, tablePos, Array.from(this.options.table.rows).indexOf(row))
  }

  open(target: TableRowTarget): boolean {
    if (this.destroyed || target.tablePos !== this.options.getTablePos()) return false
    this.options.beforeOpen()
    if (!openTableRowMenu(this.options.view, target)) return false
    this.sync()
    this.position()
    if (this.menu.hidden) return false
    ;[this.deleteRow, this.deleteTable].find(item => !item.disabled)?.focus()
    return true
  }

  private close(restoreFocus: boolean): void {
    const { view } = this.options
    if (this.destroyed || view.isDestroyed) return
    const open = tableRowActionsKey.getState(view.state)
    if (!open || open.tablePos !== this.options.getTablePos()) return
    if (restoreFocus) this.hoverTarget = open
    closeTableRowMenu(view)
    this.sync()
    if (restoreFocus) {
      if (!this.button.hidden && !this.button.disabled) this.button.focus()
      else view.focus()
    }
  }

  private handleMenuKey(event: KeyboardEvent): void {
    const items = [this.deleteRow, this.deleteTable].filter(item => !item.disabled)
    const current = items.indexOf(this.menu.ownerDocument.activeElement as HTMLButtonElement)
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      this.close(event.key === 'Escape')
      if (event.key === 'Tab') this.options.view.focus()
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
      items[index]?.focus()
    }
  }

  sync(): void {
    const { view, wrapper, getTablePos } = this.options
    if (this.destroyed || view.isDestroyed) return
    if (view.state.doc !== this.lastDoc) {
      this.hoverTarget = null
      this.lastDoc = view.state.doc
    }
    const open = tableRowActionsKey.getState(view.state)
    const candidate = open ?? this.hoverTarget ?? activeTableRowTarget(view.state)
    const target = candidate && candidate.tablePos === getTablePos()
      ? resolveTableRowTarget(view.state.doc, candidate) : null
    const wasFocused = this.menu.contains(wrapper.ownerDocument.activeElement)
    this.displayedTarget = view.editable && target ? target : null
    this.button.hidden = !this.displayedTarget
    this.button.disabled = !view.editable
    this.menu.hidden = !(view.editable && open && target)
    this.button.setAttribute('aria-expanded', String(!this.menu.hidden))
    if (target) {
      this.deleteRow.disabled = !canRemoveTableRows(target.table.childCount)
      this.explanation.hidden = !this.deleteRow.disabled
      if (this.deleteRow.disabled) this.menu.setAttribute('aria-describedby', this.explanation.id)
      else this.menu.removeAttribute('aria-describedby')
    }
    if (this.menu.hidden && wasFocused) queueMicrotask(() => {
      if (!view.isDestroyed && this.menu.contains(wrapper.ownerDocument.activeElement)) view.focus()
    })
    if (!view.editable && open) queueMicrotask(() => {
      if (!this.destroyed && !view.isDestroyed && !view.editable) closeTableRowMenu(view)
    })
    this.schedulePosition()
  }

  private schedulePosition(): void {
    if (this.destroyed || this.frame !== null) return
    this.frame = this.options.wrapper.ownerDocument.defaultView!.requestAnimationFrame(() => {
      this.frame = null
      if (!this.destroyed) this.position()
    })
  }

  private position(): void {
    const { wrapper, table, view } = this.options
    const target = this.displayedTarget && resolveTableRowTarget(view.state.doc, this.displayedTarget)
    const row = target && table.rows.item(target.rowIndex)
    const visible = visibleTableControlRect(wrapper)
    const rowBox = row?.getBoundingClientRect()
    if (!row || !visible || !rowBox || rowBox.bottom <= visible.top || rowBox.top >= visible.bottom) {
      this.button.hidden = true
      const targetToClose = tableRowActionsKey.getState(view.state)
      if (targetToClose && targetToClose.tablePos === this.options.getTablePos()) queueMicrotask(() => {
        if (!this.destroyed && tableRowActionsKey.getState(view.state) === targetToClose) this.close(false)
      })
      return
    }
    this.button.hidden = !view.editable
    const size = this.button.getBoundingClientRect().width || 32
    const wrapperBox = wrapper.getBoundingClientRect()
    const top = clampTableControl(
      (rowBox.top + rowBox.bottom - size) / 2,
      Math.max(visible.top, rowBox.top),
      Math.min(visible.bottom, rowBox.bottom) - size,
    )
    this.button.style.left = '0px'
    this.button.style.top = `${Math.round(top - wrapperBox.top)}px`
    if (this.menu.hidden) return
    const buttonBox = this.button.getBoundingClientRect()
    const win = wrapper.ownerDocument.defaultView!
    this.menu.style.maxWidth = `${Math.max(0, win.innerWidth - 16)}px`
    this.menu.style.maxHeight = `${Math.max(0, win.innerHeight - 16)}px`
    const menuBox = this.menu.getBoundingClientRect()
    const origin = tableControlOverlayOrigin(this.menu)
    this.menu.style.left = `${clampTableControl(buttonBox.right + 4, 8, win.innerWidth - menuBox.width - 8) - origin.left}px`
    this.menu.style.top = `${clampTableControl(buttonBox.top, 8, win.innerHeight - menuBox.height - 8) - origin.top}px`
  }

  destroy(): void {
    if (this.destroyed) return
    const { wrapper, view } = this.options
    const hadFocus = this.menu.contains(wrapper.ownerDocument.activeElement)
    this.destroyed = true
    if (this.frame !== null) wrapper.ownerDocument.defaultView!.cancelAnimationFrame(this.frame)
    for (const cleanup of this.cleanup.splice(0)) cleanup()
    this.button.remove()
    this.menu.remove()
    if (hadFocus) queueMicrotask(() => { if (!view.isDestroyed) view.focus() })
  }
}
