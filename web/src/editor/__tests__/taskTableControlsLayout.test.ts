import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clampTableControl, trackTaskTableToolbar, visibleTableControlRect } from '@/editor/taskTableControlsLayout'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('intersects a table with a nested vertical scroller', () => {
  const scroller = document.createElement('div')
  const table = document.createElement('div')
  scroller.style.overflowY = 'auto'
  scroller.append(table)
  document.body.append(scroller)
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 100, 300, 200))
  vi.spyOn(table, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 300, 600))
  try {
    expect(visibleTableControlRect(table)).toEqual({ left: 20, top: 100, right: 320, bottom: 300 })
    expect(clampTableControl(290, 100, 268)).toBe(268)
    expect(clampTableControl(0, 100, 90)).toBe(100)
  } finally { scroller.remove() }
})

beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }) })

it.each([false, true])('tracks the toolbar through scrolling; contained host: %s', contained => {
  const host = document.createElement('div')
  const scroller = document.createElement('div')
  const root = document.createElement('div')
  const anchor = document.createElement('div')
  const input = document.createElement('button')
  const toolbar = document.createElement('div')
  const outside = document.createElement('button')
  if (contained) host.style.transform = 'translate(10px, 20px)'
  scroller.style.overflowY = 'auto'
  root.append(anchor, input)
  scroller.append(root)
  host.append(scroller, toolbar)
  document.body.append(host, outside)
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 400))
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 100, 300, 200))
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 300, 600))
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 300, 40))
  vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 300, 40))
  let pending: FrameRequestCallback | undefined
  const schedule = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { pending = callback; return 1 })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { pending = undefined })
  const flushFrame = () => { const callback = pending; pending = undefined; callback?.(0) }
  input.focus()
  const stop = trackTaskTableToolbar(root, anchor, toolbar)
  try {
    flushFrame()
    expect(toolbar.style.left).toBe(contained ? '10px' : '20px')
    expect(toolbar.style.top).toBe(contained ? '84px' : '104px')
    expect(toolbar.style.width).toBe('300px')
    expect(anchor.style.height).toBe('40px')
    outside.focus()
    flushFrame()
    expect(toolbar.style.visibility).toBe('hidden')
    stop()
    schedule.mockClear()
    scroller.dispatchEvent(new Event('scroll'))
    expect(schedule).not.toHaveBeenCalled()
  } finally { stop(); host.remove(); outside.remove() }
})
