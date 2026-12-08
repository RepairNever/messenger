import type { CalendarEvent } from '@/services/http/calendarApi'

export type View = 'day' | 'week' | 'month'
export const pad = (v: number) => String(v).padStart(2, '0')
export const dateKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
export const parseDay = (day: string) => new Date(day + 'T12:00:00')
export const localTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
export function addDays(key: string, n: number) {
  const d = parseDay(key)
  d.setDate(d.getDate() + n)
  return dateKey(d)
}
export function shift(key: string, mode: View, n: number) {
  if (mode !== 'month') return addDays(key, n * (mode === 'week' ? 7 : 1))
  const d = parseDay(key)
  const last = new Date(d.getFullYear(), d.getMonth() + n + 1, 0, 12)
  last.setDate(Math.min(d.getDate(), last.getDate()))
  return dateKey(last)
}
export const firstOfMonth = (key: string) => key.slice(0, 8) + '01'
export const monday = (key: string) => addDays(key, -((parseDay(key).getDay() + 6) % 7))
export function visibleDays(selected: string, view: View) {
  if (view === 'day') return [selected]
  const first = view === 'week' ? monday(selected) : monday(firstOfMonth(selected))
  const nextMonth = shift(firstOfMonth(selected), 'month', 1)
  const days: string[] = []
  for (
    let key = first;
    days.length < 7 || (view === 'month' && (key < nextMonth || days.length % 7 !== 0));
    key = addDays(key, 1)
  )
    days.push(key)
  return days
}
export const formatDay = (key: string, options: Intl.DateTimeFormatOptions) =>
  parseDay(key).toLocaleDateString(undefined, options)
export const weekdays = Array.from({ length: 7 }, (_, i) =>
  formatDay(addDays('2024-01-01', i), { weekday: 'short' }),
)
const minute = 60_000
export function dayBounds(day: string) {
  const start = +new Date(day + 'T00:00')
  const end = +new Date(addDays(day, 1) + 'T00:00')
  return { start, end, minutes: (end - start) / minute }
}

// During a clock rollback the same wall time names two distinct instants.
export function clockLabel(instant: Date) {
  const clock = localTime(instant)
  const { start, end } = dayBounds(dateKey(instant))
  const rollback = new Date(end).getTimezoneOffset() - new Date(start).getTimezoneOffset()
  if (rollback <= 0) return clock
  const other = new Date(
    +instant +
      (instant.getTimezoneOffset() === new Date(start).getTimezoneOffset() ? rollback : -rollback) * minute,
  )
  if (dateKey(other) !== dateKey(instant) || localTime(other) !== clock) return clock
  const offset = -instant.getTimezoneOffset()
  return (
    clock +
    ' UTC' +
    (offset < 0 ? '-' : '+') +
    pad(Math.floor(Math.abs(offset) / 60)) +
    ':' +
    pad(Math.abs(offset) % 60)
  )
}

export function hourTicks(day: string) {
  const { start, end } = dayBounds(day)
  const ticks = []
  for (let instant = start; instant < end; instant += 60 * minute) {
    ticks.push({ label: clockLabel(new Date(instant)), height: Math.min(60, (end - instant) / minute) })
  }
  return ticks
}

export function onDay(events: CalendarEvent[], day: string) {
  const { start, end } = dayBounds(day)
  return events.filter((e) =>
    e.start_date
      ? e.start_date <= day && e.end_date! >= day
      : Date.parse(e.starts_at!) < end && Date.parse(e.ends_at!) > start,
  )
}
export function eventTime(e: CalendarEvent, day: string) {
  if (e.start_date) return 'All day'
  const start = new Date(e.starts_at!),
    end = new Date(e.ends_at!)
  return (
    (dateKey(start) < day ? '00:00' : clockLabel(start)) +
    ' – ' +
    (dateKey(end) > day ? '24:00' : clockLabel(end))
  )
}
export function timedBlocks(events: CalendarEvent[], day: string) {
  const bounds = dayBounds(day)
  const blocks = onDay(events, day)
    .filter((e) => e.starts_at)
    .map((event) => {
      const from = (Math.max(bounds.start, Date.parse(event.starts_at!)) - bounds.start) / minute
      const until = (Math.min(bounds.end, Date.parse(event.ends_at!)) - bounds.start) / minute
      return { event, from, until, lane: 0, total: 1 }
    })
    .sort((a, b) => a.from - b.from || b.until - a.until)
  let group: typeof blocks = [],
    ends: number[] = []
  function finish() {
    group.forEach((b) => {
      b.total = ends.length
    })
    group = []
    ends = []
  }
  for (const block of blocks) {
    if (ends.every((end) => end <= block.from)) finish()
    const free = ends.findIndex((end) => end <= block.from)
    block.lane = free < 0 ? ends.length : free
    ends[block.lane] = block.until
    group.push(block)
  }
  finish()
  return blocks
}
