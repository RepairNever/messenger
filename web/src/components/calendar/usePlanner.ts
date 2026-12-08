import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { isAxiosError } from 'axios'
import {
  calendarApi,
  type CalendarEvent,
  type UserCalendar,
  type EventInput,
  type CalendarColor,
} from '@/services/http/calendarApi'
import { resolveApiBaseUrl } from '@/services/runtime/backendEndpoint'
import { useFeaturesStore } from '@/stores/features'
import { addDays, dateKey, localTime, visibleDays, type View } from './dates'

export interface Editor {
  kind: 'event' | 'people' | 'calendar'
  calendarId: string
  startsAt: string
  endsAt: string
  event?: CalendarEvent
  latest?: CalendarEvent
  participants?: string[]
  fields: {
    title: string
    notes: string
    color: CalendarColor
    allDay: boolean
    dayStart: string
    dayEnd: string
    timeStart: string
    timeEnd: string
  }
}

export function usePlanner(actor: Ref<string>, reconnecting: Ref<boolean>) {
  const features = useFeaturesStore()
  const day = ref(dateKey(new Date()))
  const view = ref<View>('week')
  const scope = ref('all')
  const calendars = ref<UserCalendar[]>([])
  const events = ref<CalendarEvent[]>([])
  const editor = ref<Editor | null>(null)
  const loading = ref(false),
    saving = ref(false),
    error = ref(''),
    formError = ref('')
  const days = computed(() => visibleDays(day.value, view.value))
  const personal = computed(() => calendars.value.find((c) => c.kind === 'personal'))
  const current = computed(() => calendars.value.find((c) => c.id === scope.value))
  const confirmed = ref(false)
  const sharingFlag = computed(() => (confirmed.value ? features.userCalendarsEnabled : null))
  const shared = computed(() => sharingFlag.value === true)
  // A paused draft belongs to this session. It stays outside the rendered editor until access is verified.
  let pausedDraft: Editor | null = null
  let accessEpoch = 0
  let revision = 0
  let session = new AbortController()
  const api = () => calendarApi({ actor: actor.value, backend: resolveApiBaseUrl(), signal: session.signal })
  function privateOnly(temporary = false) {
    const draft = editor.value
    const destination = calendars.value.find((c) => c.id === draft?.calendarId)
    if (!temporary) pausedDraft = null
    if (draft && (draft.kind !== 'event' || destination?.kind !== 'personal')) {
      if (temporary && draft.kind === 'event' && destination?.author_id === actor.value) pausedDraft = draft
      editor.value = null
    }
    calendars.value = calendars.value.filter((c) => c.kind === 'personal')
    events.value = events.value.filter((e) => e.calendar_id === personal.value?.id)
    scope.value = personal.value?.id || 'personal'
  }
  watch(
    sharingFlag,
    (enabled) => {
      if (enabled !== true) {
        accessEpoch++
        privateOnly(enabled === null)
      }
    },
    { flush: 'sync' },
  )

  async function refresh(retryPersonal = true) {
    const request = ++revision
    if (!actor.value) return
    loading.value = true
    error.value = ''
    let membershipConfirmed = false
    try {
      await features.refresh()
      if (request !== revision) return
      await features.load()
      if (request !== revision) return
      confirmed.value = true
      const epoch = accessEpoch
      const sharing = shared.value
      const client = api()
      const list = await client.calendars(sharing)
      if (request !== revision) return
      if (epoch !== accessEpoch) {
        void refresh()
        return
      }
      const visible = list.filter((c) => c.kind === 'personal' || (sharing && shared.value))
      const ids = new Set(visible.map((c) => c.id))
      const lostCalendar = calendars.value.some((c) => c.kind === 'user_created' && !ids.has(c.id))
      calendars.value = visible
      membershipConfirmed = true
      if (lostCalendar && (scope.value === 'all' || !ids.has(scope.value))) {
        scope.value = personal.value?.id || 'personal'
      }
      events.value = events.value.filter((e) => ids.has(e.calendar_id))
      if (!sharing) {
        privateOnly(sharingFlag.value === null)
        if (pausedDraft) error.value = 'Could not verify calendar access. Your draft is kept in this tab.'
      }
      if (
        sharing &&
        pausedDraft &&
        !visible.some((c) => c.id === pausedDraft?.calendarId && c.author_id === actor.value)
      )
        pausedDraft = null
      if (scope.value !== 'all' && !ids.has(scope.value)) scope.value = personal.value?.id || 'personal'
      if (editor.value?.calendarId && !ids.has(editor.value.calendarId)) editor.value = null
      const draft = editor.value
      if (draft?.kind === 'people' && draft.participants) {
        const members = visible.find((c) => c.id === draft.calendarId)?.participants || []
        if (
          members.length !== draft.participants.length ||
          members.some((id) => !draft.participants!.includes(id))
        ) {
          editor.value = null
          error.value = 'Participants changed. Reopen Manage people to see the current list.'
        }
      }
      const items = await client.events(
        days.value[0],
        addDays(days.value[days.value.length - 1], 1),
        Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        current.value?.id,
        sharing,
      )
      if (request !== revision) return
      if (epoch !== accessEpoch) {
        void refresh()
        return
      }
      events.value = items.filter((e) => ids.has(e.calendar_id))

      const candidate = editor.value || (sharing ? pausedDraft : null)
      const stillOpen = () =>
        request === revision &&
        epoch === accessEpoch &&
        (editor.value === candidate || (!editor.value && pausedDraft === candidate))
      if (candidate?.event) {
        const original = candidate.event
        let latest = events.value.find((e) => e.id === original.id)
        // The range or selected calendar can change while the draft remains open.
        if (!latest) {
          try {
            latest = await client.event(original.id)
          } catch (cause) {
            if (!stillOpen()) return
            if (isAxiosError(cause) && [401, 403, 404].includes(cause.response?.status || 0)) {
              if (pausedDraft === candidate) pausedDraft = null
              editor.value = null
              if (retryPersonal) await refresh(false)
            } else if (pausedDraft === candidate)
              error.value = 'Could not check the event. Your draft is kept in this tab.'
            else formError.value = 'Could not check the saved event. Your draft is still open.'
            return
          }
        }
        if (!stillOpen()) return
        if (latest.revision > (candidate.latest || original).revision) {
          if (visible.find((c) => c.id === original.calendar_id)?.author_id === actor.value)
            candidate.latest = latest
          else candidate.event = latest
        }
      }
      if (candidate && candidate === pausedDraft && !editor.value) {
        editor.value = candidate
        pausedDraft = null
      }
    } catch (cause) {
      if (request !== revision) return
      const status = isAxiosError(cause) ? cause.response?.status : undefined
      const lostAccess = status === 401 || status === 403 || status === 404
      if (!membershipConfirmed || lostAccess) privateOnly(!lostAccess)
      if (lostAccess && retryPersonal) {
        await refresh(false)
        return
      }
      events.value = []
      error.value = pausedDraft
        ? 'Calendar could not be loaded. Your draft is kept in this tab.'
        : 'Calendar could not be loaded.'
    } finally {
      if (request === revision) loading.value = false
    }
  }
  function navigate(nextDay = day.value, nextView = view.value, nextScope = scope.value) {
    day.value = nextDay
    view.value = nextView
    scope.value = nextScope
    events.value = []
    editor.value = null
    void refresh()
  }
  function open(
    kind: Editor['kind'],
    event?: CalendarEvent,
    eventDay = day.value,
    startsAt = new Date(eventDay + 'T09:00').toISOString(),
  ) {
    const dest = event?.calendar_id || current.value?.id || personal.value?.id || ''
    if (!dest || (kind !== 'event' && !shared.value)) return
    if (kind === 'event' && !event && calendars.value.find((c) => c.id === dest)?.author_id !== actor.value)
      return
    formError.value = ''
    const start = event?.starts_at || startsAt
    const end = event?.ends_at || new Date(Date.parse(start) + 3_600_000).toISOString()
    editor.value = {
      kind,
      calendarId: dest,
      startsAt: start,
      endsAt: end,
      event,
      participants: kind === 'people' ? [...(current.value?.participants || [])] : undefined,
      fields: {
        title: event?.title || '',
        notes: event?.notes || '',
        color: event?.color || 'iris',
        allDay: Boolean(event?.start_date),
        dayStart: event?.start_date || dateKey(new Date(start)),
        dayEnd: event?.end_date || dateKey(new Date(end)),
        timeStart: localTime(new Date(start)),
        timeEnd: localTime(new Date(end)),
      },
    }
  }
  async function mutate(
    action: (client: ReturnType<typeof api>) => Promise<void | UserCalendar>,
    target?: string,
  ) {
    const original = editor.value
    if (!original || saving.value) return
    saving.value = true
    formError.value = ''
    const lifetime = session
    try {
      const calendar = await action(api())
      if (lifetime.signal.aborted) return
      if (pausedDraft === original) pausedDraft = null
      if (editor.value === original) {
        editor.value = null
        if (calendar) scope.value = calendar.id
        else if (target && scope.value !== 'all') scope.value = target
      }
      await refresh()
    } catch (e) {
      if (lifetime.signal.aborted) return
      if (pausedDraft === original && isAxiosError(e) && [401, 403, 404].includes(e.response?.status || 0)) {
        pausedDraft = null
        await refresh()
      }
      if (editor.value !== original) return
      if (isAxiosError(e) && e.response?.status === 409 && original.event) {
        const current: CalendarEvent | undefined = e.response.data?.current
        if (
          current?.id === original.event.id &&
          current.revision > (original.latest || original.event).revision
        ) {
          original.latest = current
        }
        if (!original.latest) {
          formError.value = 'This event changed. Checking the saved version…'
          await refresh()
        }
        return
      }
      if (isAxiosError(e) && [403, 404, 409].includes(e.response?.status || 0)) {
        editor.value = null
        await refresh()
        if (!lifetime.signal.aborted)
          error.value =
            e.response?.status === 409
              ? 'Participants changed. Reopen Manage people to see the current list.'
              : 'Access to this calendar or event has changed.'
      } else formError.value = 'Could not save your changes. Check the details and try again.'
    } finally {
      if (!lifetime.signal.aborted) saving.value = false
    }
  }
  function saveEvent(input: EventInput, base?: CalendarEvent) {
    return mutate((client) => client.save(input, base), input.calendar_id)
  }
  function savePeople(name: string, color: CalendarColor, ids: string[]) {
    const draft = editor.value!
    return mutate((client) =>
      draft.kind === 'calendar'
        ? client.createCalendar(name, color, ids)
        : client.participants(draft.calendarId, ids, draft.participants || []),
    )
  }
  function remove(revision: number) {
    const id = editor.value?.event?.id
    if (id) return mutate((client) => client.remove(id, revision))
  }
  function closeEditor() {
    editor.value = null
    if (pausedDraft) void refresh()
  }

  function resume() {
    if (document.visibilityState !== 'hidden') void refresh()
  }
  watch(reconnecting, (now, was) => {
    if (was && !now) resume()
  })
  watch(
    actor,
    () => {
      session.abort()
      session = new AbortController()
      revision++
      confirmed.value = false
      loading.value = false
      saving.value = false
      pausedDraft = null
      editor.value = null
      calendars.value = []
      events.value = []
      scope.value = 'all'
      void refresh()
    },
    { immediate: true, flush: 'sync' },
  )
  onMounted(() => {
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
  })
  onUnmounted(() => {
    revision++
    session.abort()
    window.removeEventListener('focus', resume)
    document.removeEventListener('visibilitychange', resume)
  })
  return {
    day,
    view,
    scope,
    days,
    calendars,
    events,
    loadPeople: () => api().people(),
    current,
    personal,
    editor,
    shared,
    loading,
    saving,
    error,
    formError,
    open,
    closeEditor,
    navigate,
    refresh,
    saveEvent,
    savePeople,
    remove,
  }
}
