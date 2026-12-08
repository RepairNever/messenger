export interface TableControlRect { left: number; top: number; right: number; bottom: number }

export function clampTableControl(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(value, Math.max(minimum, maximum)))
}

export function visibleTableControlRect(element: HTMLElement): TableControlRect | null {
  const bounds = element.getBoundingClientRect()
  const win = element.ownerDocument.defaultView!
  const result = {
    left: Math.max(0, bounds.left), top: Math.max(0, bounds.top),
    right: Math.min(win.innerWidth, bounds.right), bottom: Math.min(win.innerHeight, bounds.bottom),
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = win.getComputedStyle(parent)
    const clip = parent.getBoundingClientRect()
    if (/auto|scroll|hidden|clip|overlay/.test(style.overflowX)) {
      result.left = Math.max(result.left, clip.left)
      result.right = Math.min(result.right, clip.right)
    }
    if (/auto|scroll|hidden|clip|overlay/.test(style.overflowY)) {
      result.top = Math.max(result.top, clip.top)
      result.bottom = Math.min(result.bottom, clip.bottom)
    }
  }
  return result.right > result.left && result.bottom > result.top ? result : null
}

export function tableControlOverlayOrigin(element: HTMLElement): { left: number; top: number } {
  const doc = element.ownerDocument
  const win = doc.defaultView!
  for (let host = element.parentElement; host && host !== doc.documentElement; host = host.parentElement) {
    const style = win.getComputedStyle(host)
    const contained = (style.transform && style.transform !== 'none') ||
      (style.filter && style.filter !== 'none') ||
      (style.backdropFilter && style.backdropFilter !== 'none') ||
      /paint|layout|strict|content/.test(style.contain)
    if (contained) {
      const rect = host.getBoundingClientRect()
      return { left: rect.left + host.clientLeft - host.scrollLeft, top: rect.top + host.clientTop - host.scrollTop }
    }
  }
  return { left: 0, top: 0 }
}

export function trackTaskTableToolbar(root: HTMLElement, anchor: HTMLElement, toolbar: HTMLElement): () => void {
  let frame: number | null = null
  let disposed = false
  const doc = root.ownerDocument
  const win = doc.defaultView!
  const update = () => {
    frame = null
    if (disposed) return
    const visible = visibleTableControlRect(root)
    const hasFocus = root.contains(doc.activeElement) || toolbar.contains(doc.activeElement)
    toolbar.style.visibility = visible && hasFocus ? 'visible' : 'hidden'
    if (!visible || !hasFocus) return
    toolbar.style.position = 'fixed'
    toolbar.style.width = `${visible.right - visible.left}px`
    const height = toolbar.getBoundingClientRect().height
    anchor.style.height = `${height}px`
    const top = clampTableControl(anchor.getBoundingClientRect().top, visible.top + 4, visible.bottom - height - 4)
    const origin = tableControlOverlayOrigin(toolbar)
    toolbar.style.left = `${visible.left - origin.left}px`
    toolbar.style.top = `${top - origin.top}px`
  }
  const schedule = () => { if (!disposed && frame === null) frame = win.requestAnimationFrame(update) }
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
  observer?.observe(root)
  observer?.observe(toolbar)
  doc.addEventListener('scroll', schedule, true)
  doc.addEventListener('focusin', schedule, true)
  win.addEventListener('resize', schedule)
  schedule()
  return () => {
    disposed = true
    if (frame !== null) win.cancelAnimationFrame(frame)
    observer?.disconnect()
    doc.removeEventListener('scroll', schedule, true)
    doc.removeEventListener('focusin', schedule, true)
    win.removeEventListener('resize', schedule)
    anchor.style.height = ''
  }
}
