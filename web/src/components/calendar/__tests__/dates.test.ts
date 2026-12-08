import { describe, expect, it, vi } from 'vitest'
import type { CalendarEvent } from '@/services/http/calendarApi'
import { onDay, eventTime, timedBlocks, visibleDays, shift, hourTicks, dayBounds } from '../dates'

const base = { id: '1', revision: 1, calendar_id: 'mine', title: 'Event', notes: '', color: 'fern' } as const
function timed(id: string, from: string, until: string): CalendarEvent {
  return { ...base, id, starts_at: new Date(from).toISOString(), ends_at: new Date(until).toISOString() }
}
describe('Calendar boundaries', () => {
  it('ranges across years and clamps month navigation to the last valid day', () => {
    expect(visibleDays('2027-01-01', 'week')).toEqual([
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
      '2027-01-03',
    ])
    expect(shift('2028-01-31', 'month', 1)).toBe('2028-02-29')
  })
  it('preserves every covered civil date of a multi-day all-day event', () => {
    const event: CalendarEvent = { ...base, start_date: '2026-11-22', end_date: '2026-11-24' }
    for (const day of ['2026-11-22', '2026-11-23', '2026-11-24']) expect(onDay([event], day)).toEqual([event])
    expect(onDay([event], '2026-11-25')).toEqual([])
    expect(eventTime(event, '2026-11-23')).toBe('All day')
  })
  it('clips overnight events to each local day and excludes an exact midnight end', () => {
    const overnight = timed('1', '2026-11-22T23:30', '2026-11-23T01:00')
    const midnight = timed('2', '2026-11-22T23:00', '2026-11-23T00:00')
    expect(onDay([overnight, midnight], '2026-11-23')).toEqual([overnight])
    expect(eventTime(overnight, '2026-11-22')).toBe('23:30 – 24:00')
    expect(timedBlocks([overnight], '2026-11-23')[0]).toMatchObject({ from: 0, until: 60 })
  })
  it('distinguishes repeated hours and draws timed events by elapsed minutes', () => {
    vi.stubEnv('TZ', 'America/New_York')
    try {
      const day = '2026-11-01'
      const crossing = timed('fold', '2026-11-01T05:45:00Z', '2026-11-01T06:15:00Z')
      expect(dayBounds(day).minutes).toBe(1500)
      expect(
        hourTicks(day)
          .map((tick) => tick.label)
          .slice(0, 4),
      ).toEqual(['00:00', '01:00 UTC-04:00', '01:00 UTC-05:00', '02:00'])
      expect(eventTime(crossing, day)).toBe('01:45 UTC-04:00 – 01:15 UTC-05:00')
      expect(timedBlocks([crossing], day)[0]).toMatchObject({ from: 105, until: 135 })
      const later = timed('later', '2026-11-01T06:45:00Z', '2026-11-01T07:15:00Z')
      expect(timedBlocks([crossing, later], day).map((b) => b.total)).toEqual([1, 1])
      expect(dayBounds('2026-03-08').minutes).toBe(1380)
      expect(
        hourTicks('2026-03-08')
          .slice(0, 3)
          .map((t) => t.label),
      ).toEqual(['00:00', '01:00', '03:00'])
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('allocates overlapping events separate columns and reuses space after they end', () => {
    const items = [
      timed('1', '2026-11-27T09:00', '2026-11-27T11:00'),
      timed('2', '2026-11-27T10:00', '2026-11-27T11:00'),
      timed('3', '2026-11-27T11:00', '2026-11-27T12:00'),
    ]
    expect(timedBlocks(items, '2026-11-27').map(({ lane, total }) => [lane, total])).toEqual([
      [0, 2],
      [1, 2],
      [0, 1],
    ])
  })
})
