<script setup lang="ts">
import { computed, onMounted, ref, toRefs, watch } from 'vue'
import {
  colors,
  type UserCalendar,
  type CalendarColor,
  type CalendarEvent,
  type EventInput,
} from '@/services/http/calendarApi'
import type { TaskUser } from '@/services/http/tasksApi'
import type { Editor } from './usePlanner'
import { useChatStore } from '@/stores/chat'
import { dateKey, localTime, clockLabel } from './dates'
const props = defineProps<{
  draft: Editor
  actor: string
  shared: boolean
  calendars: UserCalendar[]
  loadPeople: () => Promise<TaskUser[]>
  saving: boolean
  error: string
}>()
const emit = defineEmits<{
  destination: [id: string]
  close: []
  save: [e: EventInput, base?: CalendarEvent]
  people: [name: string, color: CalendarColor, ids: string[]]
  remove: [revision: number]
}>()
const dialog = ref<HTMLDialogElement | null>(null)
const d = props.draft,
  e = d.event
const calId = ref(d.calendarId),
  cal = computed(() => props.calendars.find((c) => c.id === calId.value))
const readOnly = computed(() => d.kind !== 'calendar' && props.actor !== cal.value?.author_id)
const { title, notes, color, allDay, dayStart, dayEnd, timeStart, timeEnd } = toRefs(d.fields)
const people = ref<TaskUser[]>([])
const directoryState = ref<'loading' | 'ready' | 'error'>('loading')
const chat = useChatStore()
async function loadDirectory() {
  directoryState.value = 'loading'
  try {
    people.value = await props.loadPeople()
    directoryState.value = 'ready'
  } catch {
    directoryState.value = 'error'
  }
}
const peopleIds = ref<string[]>(d.kind === 'people' ? [...(cal.value?.participants || [])] : [])
const validation = ref('')
const deleteRevision = ref<number>()
watch(
  () => d.latest?.revision,
  () => {
    deleteRevision.value = undefined
  },
  { flush: 'sync' },
)
const personName = (id: string) => {
  const p = people.value.find((u) => u.id === id)
  return p?.display_name || p?.email || chat.resolveDisplayName(id)
}
const heading = computed(() =>
  d.kind === 'calendar'
    ? 'New calendar'
    : d.kind === 'people'
      ? readOnly.value
        ? 'Participants'
        : 'Manage people'
      : readOnly.value
        ? e?.title
        : e
          ? 'Edit event'
          : 'New event',
)
const audience = computed(() =>
  cal.value?.kind === 'user_created'
    ? 'Visible to everyone in ' + cal.value.name + ' (' + (1 + cal.value.participants.length) + ').'
    : 'Only visible to you.',
)
watch(calId, (id) => emit('destination', id), { flush: 'sync' })
watch(dayStart, (next, prev) => {
  if (dayEnd.value === prev || dayEnd.value < next) dayEnd.value = next
})
onMounted(() => {
  dialog.value?.showModal()
  if (d.kind !== 'event') void loadDirectory()
})
function scheduleLabel(event: CalendarEvent) {
  if (event.start_date)
    return (
      event.start_date + (event.start_date === event.end_date ? '' : ' – ' + event.end_date) + ' · All day'
    )
  const start = new Date(event.starts_at!),
    end = new Date(event.ends_at!)
  return (
    dateKey(start) +
    ' ' +
    clockLabel(start) +
    ' – ' +
    (dateKey(start) === dateKey(end) ? '' : dateKey(end) + ' ') +
    clockLabel(end)
  )
}
function boundary(day: string, time: string, original: string) {
  const prior = new Date(original)
  if (dateKey(prior) === day && localTime(prior) === time) return original
  const next = new Date(day + 'T' + time)
  if (dateKey(next) !== day || localTime(next) !== time) return undefined
  // Keep the selected occurrence when the minutes of a repeated hour are edited.
  const offsetChange = prior.getTimezoneOffset() - next.getTimezoneOffset()
  const sameOffset = new Date(+next + offsetChange * 60_000)
  return (dateKey(sameOffset) === day && localTime(sameOffset) === time ? sameOffset : next).toISOString()
}
const startInstant = computed(() => boundary(dayStart.value, timeStart.value, d.startsAt))
const endInstant = computed(() => boundary(dayEnd.value, timeEnd.value, d.endsAt))
function repeatedHourOffset(value?: string) {
  return value ? clockLabel(new Date(value)).split(' ')[1] : undefined
}
function submit() {
  if (readOnly.value || props.saving || deleteRevision.value) return
  validation.value = ''
  if (d.kind !== 'people' && !title.value.trim()) {
    validation.value = 'Enter a name.'
    return
  }
  if (d.kind !== 'event') {
    if (directoryState.value !== 'ready') return
    emit('people', title.value.trim(), color.value, peopleIds.value)
    return
  }
  const input: EventInput = {
    calendar_id: calId.value,
    title: title.value.trim(),
    notes: notes.value.trim(),
    color: color.value,
  }
  if (allDay.value) {
    if (dayEnd.value < dayStart.value) {
      validation.value = 'The end date must be on or after the start date.'
      return
    }
    input.start_date = dayStart.value
    input.end_date = dayEnd.value
  } else {
    const start = startInstant.value
    const end = endInstant.value
    if (!start || !end) {
      validation.value = 'Choose a valid local date and time.'
      return
    }
    if (Date.parse(end) <= Date.parse(start)) {
      validation.value = 'The event must end after it starts.'
      return
    }
    input.starts_at = start
    input.ends_at = end
  }
  if (e && d.latest) {
    const latest = d.latest
    if (input.title === e.title) input.title = latest.title
    if (input.notes === e.notes) input.notes = latest.notes
    if (input.color === e.color) input.color = latest.color
    const times = ['start_date', 'end_date', 'starts_at', 'ends_at'] as const
    if (times.every((field) => input[field] === e[field])) {
      for (const field of times) input[field] = latest[field]
    }
  }
  emit('save', input, d.latest || e)
}
</script>
<template>
  <dialog
    ref="dialog"
    class="cal-dialog"
    aria-labelledby="calendar-editor-title"
    @cancel.prevent="!saving && emit('close')"
    @click.self="!saving && emit('close')"
  >
    <form @submit.prevent="submit">
      <header>
        <div>
          <small>{{ d.kind === 'calendar' ? 'Calendar' : cal?.name }}</small>
          <h2 id="calendar-editor-title">{{ heading }}</h2>
        </div>
        <button type="button" aria-label="Close" :disabled="saving" @click="emit('close')">×</button>
      </header>
      <template v-if="d.kind === 'event' && readOnly && e">
        <p>{{ scheduleLabel(e) }}</p>
        <p class="cal-notes">{{ e.notes }}</p>
        <p>Managed by {{ personName(cal!.author_id) }}</p>
      </template>
      <template v-else-if="d.kind === 'event'">
        <section v-if="d.latest" class="cal-conflict" role="status">
          <strong>This event changed while you were editing.</strong>
          <p>Latest saved version</p>
          <p>{{ d.latest.title }} · {{ scheduleLabel(d.latest) }}</p>
          <p v-if="d.latest.notes" class="cal-notes">{{ d.latest.notes }}</p>
          <p v-if="cal?.kind === 'personal'">Color · {{ d.latest.color }}</p>
          <small>Saving applies your edits to this version. Dates and times are saved together.</small>
        </section>
        <label>Title<input v-model="title" required maxlength="120" autofocus /></label>
        <label v-if="shared"
          >Calendar<select v-model="calId" :disabled="!!e">
            <option v-for="c in calendars.filter((c) => c.author_id === actor)" :key="c.id" :value="c.id">
              {{ c.name }}
            </option>
          </select></label
        >
        <small>{{ audience }}</small>
        <label class="cal-check"><input v-model="allDay" type="checkbox" />All day</label>
        <div class="cal-fields">
          <label>Starts<input v-model="dayStart" type="date" required /></label
          ><label v-if="!allDay"
            >Start time {{ repeatedHourOffset(startInstant) }}<input v-model="timeStart" type="time" required
          /></label>
          <label>Ends<input v-model="dayEnd" type="date" required /></label
          ><label v-if="!allDay"
            >End time {{ repeatedHourOffset(endInstant) }}<input v-model="timeEnd" type="time" required
          /></label>
        </div>
        <label>Notes<textarea v-model="notes" maxlength="1500" rows="2"></textarea></label>
      </template>
      <template v-else>
        <label v-if="d.kind === 'calendar'"
          >Calendar name<input v-model="title" required maxlength="60" autofocus
        /></label>
        <p>Author · {{ personName(d.kind === 'calendar' ? actor : cal!.author_id) }}</p>
        <fieldset>
          <legend>Participants</legend>
          <p v-if="directoryState === 'loading'" role="status">Loading people…</p>
          <p v-else-if="directoryState === 'error'" role="alert">
            Could not load people. <button type="button" @click="loadDirectory">Retry</button>
          </p>
          <template v-else-if="readOnly"
            ><p v-for="id in cal?.participants" :key="id">{{ personName(id) }}</p></template
          >
          <div v-else class="cal-members">
            <label v-for="p in people.filter((u) => u.id !== actor)" :key="p.id" class="cal-check"
              ><input v-model="peopleIds" type="checkbox" :value="p.id" />{{
                p.display_name || p.email
              }}</label
            >
            <label
              v-for="id in (d.kind === 'people' ? cal?.participants : [])?.filter(
                (id) => !people.some((p) => p.id === id),
              )"
              :key="id"
              class="cal-check"
            >
              <input v-model="peopleIds" type="checkbox" :value="id" />Unavailable participant · {{ id }}
            </label>
          </div>
        </fieldset>
        <small>Participants can view every event in this calendar.</small>
      </template>
      <fieldset
        v-if="!readOnly && (d.kind === 'calendar' || (d.kind === 'event' && cal?.kind === 'personal'))"
      >
        <legend>Color</legend>
        <label v-for="h in colors" :key="h" class="cal-color" :class="'tone-' + h"
          ><input v-model="color" type="radio" :value="h" :aria-label="h" /><span>{{ h }}</span></label
        >
      </fieldset>
      <p v-if="validation || error" role="alert">{{ validation || error }}</p>
      <footer v-if="deleteRevision">
        <span>Delete this event?</span
        ><button type="button" :disabled="saving" @click="deleteRevision = undefined">Keep event</button
        ><button type="button" :disabled="saving" @click="deleteRevision && emit('remove', deleteRevision)">
          Delete event
        </button>
      </footer>
      <footer v-else>
        <button
          v-if="e && !readOnly"
          type="button"
          :disabled="saving"
          @click="deleteRevision = (d.latest || e).revision"
        >
          Delete</button
        ><span class="cal-spacer"></span>
        <button type="button" :disabled="saving" @click="emit('close')">
          {{ readOnly ? 'Done' : 'Cancel' }}
        </button>
        <button
          v-if="!readOnly"
          class="cal-primary"
          type="submit"
          :disabled="saving || (d.kind !== 'event' && directoryState !== 'ready')"
        >
          {{
            saving
              ? 'Saving…'
              : d.kind === 'event'
                ? d.latest
                  ? 'Save merged changes'
                  : 'Save event'
                : d.kind === 'calendar'
                  ? 'Create calendar'
                  : 'Save people'
          }}
        </button>
      </footer>
    </form>
  </dialog>
</template>
