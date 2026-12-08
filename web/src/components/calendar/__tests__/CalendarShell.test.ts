import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { apiGetFeatures } from '@/services/http/analyticsApi'
import { calendarApi, type CalendarEvent, type UserCalendar } from '@/services/http/calendarApi'
import { getColorTheme, COLOR_THEME_IDS } from '@/services/theme/themes'
import { applyColorTheme } from '@/composables/useColorTheme'
import { hexToRgbTriplet } from '@/utils/color'
import CalendarShell from '../CalendarShell.vue'

vi.mock('@/services/http/calendarApi', async (original) => ({
  ...(await original<typeof import('@/services/http/calendarApi')>()),
  calendarApi: vi.fn(),
}))
vi.mock('@/services/http/analyticsApi', async (original) => ({
  ...(await original<typeof import('@/services/http/analyticsApi')>()),
  apiGetFeatures: vi.fn(),
}))

const personal: UserCalendar = {
  id: 'p1',
  author_id: 'owner',
  kind: 'personal',
  name: 'Personal',
  color: 'iris',
  participants: [],
}
const studio: UserCalendar = {
  id: 's1',
  author_id: 'owner',
  kind: 'user_created',
  name: 'Studio',
  color: 'fern',
  participants: ['guest'],
}
const privateEvent: CalendarEvent = {
  id: 'e1',
  revision: 1,
  calendar_id: personal.id,
  title: 'Private lunch',
  color: 'rose',
  notes: '',
  start_date: '2026-11-27',
  end_date: '2026-11-27',
}
const sharedEvent: CalendarEvent = {
  ...privateEvent,
  id: 'e2',
  calendar_id: studio.id,
  title: 'Studio review',
  notes: 'Friday review',
}
const flags = { openspec_analytics: false, analytics_api_version: 1 }
const client = {
  calendars: vi.fn(),
  events: vi.fn(),
  event: vi.fn(),
  people: vi.fn(),
  save: vi.fn(),
  participants: vi.fn(),
  createCalendar: vi.fn(),
  remove: vi.fn(),
}
let wrapper: VueWrapper
let pinia: ReturnType<typeof createPinia>

async function openCalendar(sharing?: boolean, actor = 'owner') {
  vi.mocked(apiGetFeatures).mockResolvedValue({ ...flags, user_calendars: sharing })
  useAuthStore().user = { id: actor, displayName: actor, role: 'member', email: actor + '@example.test' }
  client.calendars.mockImplementation(async (enabled: boolean) =>
    enabled ? [{ ...personal, author_id: actor }, studio] : [{ ...personal, author_id: actor }],
  )
  client.events.mockImplementation(
    async (_from, _until, _timezone, id: string | undefined, enabled: boolean) =>
      [privateEvent, sharedEvent].filter(
        (e) => (e.calendar_id === personal.id || enabled) && (!id || e.calendar_id === id),
      ),
  )
  client.people.mockResolvedValue([{ id: 'guest', display_name: 'Guest', email: 'guest@example.test' }])
  vi.mocked(calendarApi).mockReturnValue(client)
  wrapper = mount(CalendarShell, {
    attachTo: document.body,
    props: { sidebarCollapsed: false, reconnecting: false },
    global: { plugins: [pinia] },
  })
  await flushPromises()
}
async function clickText(selector: string, text: string) {
  const button = wrapper.findAll(selector).find((b) => b.text().includes(text))
  expect(button).toBeDefined()
  await button!.trigger('click')
  await flushPromises()
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function focusPlanner() {
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
}
async function interruptDraft() {
  await wrapper.get('dialog textarea').setValue('Unpublished notes')
  client.calendars.mockRejectedValueOnce({ isAxiosError: true, response: { status: 503 } })
  await focusPlanner()
  expect(wrapper.find('dialog').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('Studio')
  expect(wrapper.get('[role=alert]').text()).toContain('draft is kept')
}
describe('Calendar workspace', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T12:00:00'))
    pinia = createPinia()
    setActivePinia(pinia)
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true
      },
    })
  })
  afterEach(() => {
    wrapper?.unmount()
    vi.useRealTimers()
  })
  it('opens on this week, navigates all three views, and keeps the view on Today', async () => {
    await openCalendar(false)
    expect(wrapper.findAll('.cal-day-heading')).toHaveLength(7)
    expect(client.events.mock.calls[0].slice(0, 2)).toEqual(['2026-11-23', '2026-11-30'])
    await wrapper.get('[aria-label="Next week"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.cal-mini [aria-pressed="true"]').attributes('aria-label')).toBe('2026-12-04')
    await clickText('.cal-toolbar button', 'Today')
    await clickText('.cal-segments button', 'day')
    expect(wrapper.findAll('.cal-day-heading')).toHaveLength(1)
    expect(wrapper.get('.cal-agenda').text()).toContain('Private lunch')
    await clickText('.cal-segments button', 'month')
    expect(wrapper.findAll('.cal-cell')).toHaveLength(42)
    await wrapper.get('[aria-label="Previous month"]').trigger('click')
    await clickText('.cal-toolbar button', 'Today')
    expect(wrapper.find('.cal-month').exists()).toBe(true)
    expect(wrapper.get('.cal-cell.selected .cal-date').attributes('aria-label')).toBe('2026-11-27')
    await wrapper.get('.cal-mini [aria-label="2026-11-25"]').trigger('click')
    expect(wrapper.get('.cal-cell.selected .cal-date').attributes('aria-label')).toBe('2026-11-25')
  })
  it.each([false, undefined])(
    'keeps the Personal editor available with a disabled or missing flag (%s)',
    async (flag) => {
      await openCalendar(flag)
      expect(wrapper.find('.cal-nav').exists()).toBe(false)
      expect(wrapper.find('.cal-compact').exists()).toBe(false)
      expect(client.people).not.toHaveBeenCalled()
      await wrapper.get('.cal-top button').trigger('click')
      const form = wrapper.get('dialog form')
      expect(form.text()).toContain('Only visible to you.')
      expect(form.find('select').exists()).toBe(false)
      await form.get('input[maxlength="120"]').setValue('Doctor')
      await form.get('input[type="checkbox"]').setValue(true)
      await form.trigger('submit')
      await flushPromises()
      expect(client.save).toHaveBeenCalledWith(
        expect.objectContaining({
          calendar_id: 'p1',
          title: 'Doctor',
          start_date: '2026-11-27',
          end_date: '2026-11-27',
        }),
        undefined,
      )
    },
  )
  it('defaults to Personal in All calendars and to the author’s calendar when selected', async () => {
    await openCalendar(true)
    await wrapper.get('.cal-top button').trigger('click')
    expect((wrapper.get('dialog select').element as HTMLSelectElement).value).toBe(personal.id)
    await wrapper.get('dialog select').setValue(studio.id)
    expect(wrapper.get('dialog').text()).toContain('Visible to everyone in Studio (2).')
    await wrapper.get('dialog [aria-label="Close"]').trigger('click')
    await clickText('.cal-nav button', 'Studio')
    await wrapper.get('.cal-top button').trigger('click')
    expect((wrapper.get('dialog select').element as HTMLSelectElement).value).toBe(studio.id)
    await wrapper.get('dialog [aria-label="Close"]').trigger('click')
    await clickText('.cal-summary button', 'Manage people')
    await wrapper.get('dialog input[type="checkbox"]').setValue(false)
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(client.participants).toHaveBeenCalledWith(studio.id, [], ['guest'])
  })
  it('invalidates an open membership draft after an external removal', async () => {
    await openCalendar(true)
    await clickText('.cal-nav button', 'Studio')
    await clickText('.cal-summary button', 'Manage people')
    client.calendars.mockResolvedValue([personal, { ...studio, participants: [] }])
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.get('[role=alert]').text()).toContain('Participants changed')
  })
  it('can remove an existing participant absent from the active directory', async () => {
    await openCalendar(true)
    client.people.mockResolvedValue([])
    await clickText('.cal-nav button', 'Studio')
    await clickText('.cal-summary button', 'Manage people')
    expect(wrapper.get('dialog').text()).toContain('Unavailable participant')
    await wrapper.get('dialog input[type=checkbox]').setValue(false)
    await wrapper.get('dialog form').trigger('submit')
    expect(client.participants).toHaveBeenCalledWith(studio.id, [], ['guest'])
  })
  it('preserves original timed boundaries when editing only the title', async () => {
    await openCalendar(false)
    const original = {
      id: 'timed',
      revision: 1,
      calendar_id: personal.id,
      title: 'Standup',
      notes: '',
      color: 'iris',
      starts_at: '2026-11-27T06:10:19.123456Z',
      ends_at: '2026-11-27T06:45:29.987654Z',
    }
    client.events.mockResolvedValue([original])
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    await clickText('.cal-block', 'Standup')
    await wrapper.get('dialog input[maxlength="120"]').setValue('Team standup')
    await wrapper.get('dialog form').trigger('submit')
    expect(client.save).toHaveBeenCalledWith(
      expect.objectContaining({ starts_at: original.starts_at, ends_at: original.ends_at }),
      original,
    )
  })
  it('preserves a draft, reviews the conflicting version, and saves onto its revision', async () => {
    await openCalendar(true)
    await clickText('.cal-bars button', 'Studio review')
    await wrapper.get('dialog input[maxlength="120"]').setValue('My edited title')
    const latest = { ...sharedEvent, revision: 2, notes: 'Changed in another tab', end_date: '2026-11-29' }
    client.save.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { current: latest } },
    })
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(client.save.mock.calls[0][1].revision).toBe(1)
    expect(wrapper.get('dialog').text()).toContain('Changed in another tab')
    expect((wrapper.get('dialog input[maxlength="120"]').element as HTMLInputElement).value).toBe(
      'My edited title',
    )

    // Focus can discover an even newer edit while the conflict is being reviewed.
    const newest = { ...latest, revision: 3, notes: 'Latest notes' }
    client.events.mockResolvedValue([newest])
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.get('dialog').text()).toContain('Latest notes')
    expect(wrapper.get('dialog button[type="submit"]').text()).toBe('Save merged changes')
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(client.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'My edited title', notes: 'Latest notes', end_date: '2026-11-29' }),
      newest,
    )
    expect(wrapper.find('dialog').exists()).toBe(false)
  })

  it('keeps an authored draft when removal from a different calendar changes the displayed range', async () => {
    await openCalendar(true)
    const other = { ...studio, id: 'other', name: 'Other', author_id: 'guest', participants: ['owner'] }
    client.calendars.mockResolvedValue([personal, studio, other])
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    await clickText('.cal-bars button', 'Studio review')
    await wrapper.get('dialog textarea').setValue('Still editing')
    client.calendars.mockResolvedValue([personal, studio])
    client.event.mockResolvedValue(sharedEvent)
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.get('.cal-nav [aria-pressed="true"]').text()).toBe('Personal')
    expect(client.event).toHaveBeenCalledWith(sharedEvent.id)
    expect((wrapper.get('dialog textarea').element as HTMLTextAreaElement).value).toBe('Still editing')
    await wrapper.get('dialog form').trigger('submit')
    expect(client.save).toHaveBeenCalledWith(
      expect.objectContaining({ calendar_id: studio.id, notes: 'Still editing' }),
      sharedEvent,
    )
  })

  it('requires a new delete confirmation after a conflict or a newer revision on focus', async () => {
    await openCalendar(true)
    await clickText('.cal-bars button', 'Studio review')
    await clickText('dialog button', 'Delete')
    const latest = { ...sharedEvent, revision: 2, notes: 'Rescheduled by another tab' }
    client.remove.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { current: latest } },
    })
    await clickText('dialog button', 'Delete event')
    expect(client.remove).toHaveBeenCalledWith(sharedEvent.id, 1)
    expect(wrapper.get('dialog').text()).toContain(latest.notes)
    expect(wrapper.get('dialog').text()).not.toContain('Delete this event?')

    await clickText('dialog button', 'Delete')
    client.events.mockResolvedValue([{ ...latest, revision: 3, notes: 'Second reschedule' }])
    await focusPlanner()
    expect(wrapper.get('dialog').text()).toContain('Second reschedule')
    expect(wrapper.get('dialog').text()).not.toContain('Delete this event?')
    expect(client.remove).toHaveBeenCalledTimes(1)
    await clickText('dialog button', 'Delete')
    await clickText('dialog button', 'Delete event')
    expect(client.remove).toHaveBeenLastCalledWith(sharedEvent.id, 3)
    expect(wrapper.find('dialog').exists()).toBe(false)
  })

  it('restores a hidden draft after both calendar and event access are confirmed', async () => {
    await openCalendar(true)
    await clickText('.cal-bars button', 'Studio review')
    await wrapper.get('dialog input[maxlength="120"]').setValue('My title')
    await interruptDraft()
    const checked = deferred<CalendarEvent>()
    client.event.mockReturnValueOnce(checked.promise)
    await clickText('[role=alert] button', 'Retry')
    expect(client.event).toHaveBeenCalledWith(sharedEvent.id)
    expect(wrapper.find('dialog').exists()).toBe(false)
    const latest = { ...sharedEvent, revision: 2, end_date: '2026-11-28' }
    checked.resolve(latest)
    await flushPromises()
    expect((wrapper.get('dialog textarea').element as HTMLTextAreaElement).value).toBe('Unpublished notes')
    await wrapper.get('dialog form').trigger('submit')
    expect(client.save).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_id: studio.id,
        title: 'My title',
        notes: 'Unpublished notes',
        end_date: latest.end_date,
      }),
      latest,
    )
  })

  it('preserves a new shared event while the author uses Personal during a temporary outage', async () => {
    await openCalendar(true)
    await clickText('.cal-top button', 'New event')
    await wrapper.get('dialog select').setValue(studio.id)
    await wrapper.get('dialog input[maxlength="120"]').setValue('New meeting')
    await interruptDraft()
    await clickText('.cal-top button', 'New event')
    await focusPlanner()
    expect((wrapper.get('dialog select').element as HTMLSelectElement).value).toBe(personal.id)
    expect((wrapper.get('dialog textarea').element as HTMLTextAreaElement).value).toBe('')
    await clickText('dialog button', 'Cancel')
    expect((wrapper.get('dialog select').element as HTMLSelectElement).value).toBe(studio.id)
    await wrapper.get('dialog form').trigger('submit')
    expect(client.save).toHaveBeenCalledWith(
      expect.objectContaining({ calendar_id: studio.id, title: 'New meeting', notes: 'Unpublished notes' }),
      undefined,
    )
  })

  it('ignores a late event check after sharing is disabled during draft recovery', async () => {
    await openCalendar(true)
    await clickText('.cal-bars button', 'Studio review')
    await interruptDraft()
    const checked = deferred<CalendarEvent>()
    client.event.mockReturnValueOnce(checked.promise)
    await focusPlanner()
    expect(client.event).toHaveBeenCalledWith(sharedEvent.id)
    vi.mocked(apiGetFeatures).mockResolvedValue({ ...flags, user_calendars: false })
    await focusPlanner()
    checked.resolve(sharedEvent)
    await flushPromises()
    vi.mocked(apiGetFeatures).mockResolvedValue({ ...flags, user_calendars: true })
    await focusPlanner()
    expect(wrapper.find('dialog').exists()).toBe(false)
  })

  it('keeps an authored draft hidden while the sharing flag is unconfirmed', async () => {
    await openCalendar(true)
    await clickText('.cal-bars button', 'Studio review')
    await wrapper.get('dialog textarea').setValue('Unpublished notes')
    vi.mocked(apiGetFeatures).mockRejectedValueOnce(new Error('offline'))
    await focusPlanner()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('.cal-nav').exists()).toBe(false)
    expect(wrapper.text()).toContain('Private lunch')
    expect(client.event).not.toHaveBeenCalled()
    client.event.mockResolvedValue(sharedEvent)
    await clickText('[role=alert] button', 'Retry')
    expect((wrapper.get('dialog textarea').element as HTMLTextAreaElement).value).toBe('Unpublished notes')
  })

  it.each(['membership', 'disable', 'account', 'deleted event'])(
    'discards a paused draft on %s loss',
    async (loss) => {
      await openCalendar(true)
      await clickText('.cal-bars button', 'Studio review')
      await interruptDraft()
      if (loss === 'membership') client.calendars.mockResolvedValueOnce([personal])
      if (loss === 'disable')
        vi.mocked(apiGetFeatures).mockResolvedValueOnce({ ...flags, user_calendars: false })
      if (loss === 'account') useAuthStore().user = null
      if (loss === 'deleted event')
        client.event.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } })
      await focusPlanner()
      expect(wrapper.find('dialog').exists()).toBe(false)
      useAuthStore().user = { id: 'owner', displayName: 'Owner', role: 'member', email: 'owner@example.test' }
      client.event.mockResolvedValue(sharedEvent)
      await focusPlanner()
      expect(wrapper.find('dialog').exists()).toBe(false)
      await clickText('.cal-nav button', 'Studio')
      await clickText('.cal-bars button', 'Studio review')
      expect((wrapper.get('dialog textarea').element as HTMLTextAreaElement).value).toBe(sharedEvent.notes)
    },
  )

  it('isolates directory failures and retries within the membership dialog', async () => {
    await openCalendar(true)
    client.people.mockRejectedValueOnce(new Error('Directory offline'))
    await clickText('.cal-nav button', 'Studio')
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(client.people).not.toHaveBeenCalled()
    await clickText('.cal-summary button', 'Manage people')
    expect(wrapper.get('dialog [role="alert"]').text()).toContain('Could not load people')
    expect(wrapper.get('.cal-bars').text()).toContain('Studio review')
    expect(wrapper.get('.cal-nav [aria-pressed="true"]').text()).toContain('Studio')
    expect(wrapper.get('dialog button[type="submit"]').attributes('disabled')).toBeDefined()
    await clickText('dialog button', 'Retry')
    expect(wrapper.get('dialog').text()).toContain('Guest')
    expect(client.people).toHaveBeenCalledTimes(2)
  })
  it('uses compact labels for half-hour events in Week and Day', async () => {
    await openCalendar(true)
    const at = (time: string) => new Date('2026-11-27T' + time).toISOString()
    const standup: CalendarEvent = {
      id: 'standup',
      revision: 1,
      calendar_id: studio.id,
      title: 'Standup',
      notes: '',
      color: 'fern',
      starts_at: at('09:00'),
      ends_at: at('09:30'),
    }
    const review = {
      ...standup,
      id: 'review',
      title: 'Review',
      starts_at: standup.ends_at,
      ends_at: at('10:30'),
    }
    client.events.mockResolvedValue([standup, review])
    await focusPlanner()

    for (const view of ['week', 'day']) {
      await clickText('.cal-segments button', view)
      const [short, full] = wrapper.findAll('.cal-block')
      expect(short.classes()).toContain('cal-block-compact')
      expect(short.get('strong').text()).toBe('Standup')
      expect(short.get('small').text()).toBe('09:00 – 09:30')
      expect(short.attributes('title')).toBe('Standup · 09:00 – 09:30 · Studio')
      expect((short.element as HTMLElement).style.height).toBe('28px')
      expect(full.classes()).not.toContain('cal-block-compact')
      expect((full.element as HTMLElement).style.height).toBe('58px')
    }
  })
  it('uses the repeated hour in Week and Day views and creates into the clicked occurrence', async () => {
    vi.stubEnv('TZ', 'America/New_York')
    try {
      vi.setSystemTime(new Date('2026-11-01T12:00:00'))
      await openCalendar(false)
      const timed = {
        id: 'fold',
        revision: 1,
        calendar_id: personal.id,
        title: 'Clock change',
        notes: '',
        color: 'iris',
        starts_at: '2026-11-01T05:45:00Z',
        ends_at: '2026-11-01T06:15:00Z',
      }
      client.events.mockResolvedValue([timed])
      window.dispatchEvent(new Event('focus'))
      await flushPromises()
      expect(wrapper.get('.cal-local-hours').text()).toContain('01:00 UTC-05:00')
      expect(wrapper.get('.cal-block').text()).toContain('01:45 UTC-04:00 – 01:15 UTC-05:00')
      expect((wrapper.get('.cal-block').element as HTMLElement).style.height).toBe('28px')
      await clickText('.cal-segments button', 'day')
      expect(wrapper.get('.cal-hours').text()).toContain('01:00 UTC-04:00')
      const column = wrapper.get('.cal-column')
      expect((column.element as HTMLElement).style.height).toBe('1500px')
      vi.spyOn(column.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 1500))
      await column.trigger('click', { clientY: 150 })
      const form = wrapper.get('dialog form')
      expect(form.text()).toContain('Start time UTC-05:00')
      await form.get('input[maxlength="120"]').setValue('Second occurrence')
      await form.get('input[type=time]').setValue('01:40')
      await form.trigger('submit')
      expect(client.save).toHaveBeenCalledWith(
        expect.objectContaining({
          starts_at: '2026-11-01T06:40:00.000Z',
          ends_at: '2026-11-01T07:30:00.000Z',
        }),
        undefined,
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('closes the shared editor on disable and discards a late event response', async () => {
    await openCalendar(true)
    await clickText('.cal-nav button', 'Studio')
    await clickText('.cal-bars button', 'Studio review')
    expect(wrapper.get('dialog').text()).toContain('Edit event')
    const late = deferred<CalendarEvent[]>()
    client.events.mockReturnValueOnce(late.promise)
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    vi.mocked(apiGetFeatures).mockResolvedValue({ ...flags, user_calendars: false })
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('.cal-nav').exists()).toBe(false)
    expect(wrapper.text()).toContain('Private lunch')
    late.resolve([sharedEvent])
    await flushPromises()
    expect(wrapper.text()).not.toContain('Studio')
    expect(wrapper.text()).toContain('Private lunch')
  })
  it('shows read-only details to participants and falls back to Personal after removal on reconnect', async () => {
    await openCalendar(true, 'guest')
    await clickText('.cal-nav button', 'Studio')
    expect(wrapper.get('.cal-top button').attributes('disabled')).toBeDefined()
    await clickText('.cal-bars button', 'Studio review')
    expect(wrapper.get('dialog').text()).toContain('Friday review')
    expect(wrapper.find('dialog button[type="submit"]').exists()).toBe(false)
    client.calendars.mockResolvedValue([{ ...personal, author_id: 'guest' }])
    await wrapper.setProps({ reconnecting: true })
    await wrapper.setProps({ reconnecting: false })
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.get('.cal-nav [aria-pressed="true"]').text()).toBe('Personal')
    expect(wrapper.text()).not.toContain('Studio')
  })
  it('falls back to Personal when an event open in All calendars becomes inaccessible', async () => {
    await openCalendar(true, 'guest')
    await clickText('.cal-bars button', 'Studio review')
    client.calendars.mockResolvedValue([{ ...personal, author_id: 'guest' }])
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.get('.cal-nav [aria-pressed="true"]').text()).toBe('Personal')
    expect(wrapper.text()).not.toContain('Studio')
  })
  it('drops named data on feature lookup failure and ignores an older flag response', async () => {
    await openCalendar(true)
    const late = deferred<typeof flags & { user_calendars: boolean }>()
    vi.mocked(apiGetFeatures).mockReturnValueOnce(late.promise)
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    vi.mocked(apiGetFeatures).mockRejectedValueOnce(new Error('offline'))
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.find('.cal-nav').exists()).toBe(false)
    late.resolve({ ...flags, user_calendars: true })
    await flushPromises()
    expect(wrapper.text()).not.toContain('Studio')
    expect(wrapper.text()).toContain('Private lunch')
  })
  it.each(COLOR_THEME_IDS)('renders the planner under the active %s theme', async (id) => {
    const theme = getColorTheme(id)
    applyColorTheme(theme)
    await openCalendar(false)
    const root = wrapper.element.closest('html')!
    expect(root.dataset.colorTheme).toBe(id)
    expect(root.style.getPropertyValue('--color-bg-primary')).toBe(hexToRgbTriplet(theme.tokens.bgPrimary))
    expect(root.style.getPropertyValue('--color-accent')).toBe(hexToRgbTriplet(theme.tokens.accent))
    expect(wrapper.get('.cal-bars button').classes()).toContain('tone-rose')
  })
})
