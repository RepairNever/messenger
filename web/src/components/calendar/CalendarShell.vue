<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import CalendarGrid from './CalendarGrid.vue'
import CalendarDialog from './CalendarDialog.vue'
import { usePlanner } from './usePlanner'
import {
  dateKey,
  eventTime,
  firstOfMonth,
  formatDay,
  onDay,
  shift,
  visibleDays,
  weekdays,
  type View,
} from './dates'
import './planner.css'
const props = defineProps<{ sidebarCollapsed: boolean; reconnecting: boolean }>()
const auth = useAuthStore()
const actor = computed(() => auth.user?.id || '')
const {
  day,
  view,
  days,
  scope,
  current,
  personal,
  calendars,
  loadPeople,
  events,
  shared,
  loading,
  saving,
  error,
  formError,
  editor,
  open,
  closeEditor,
  navigate,
  refresh,
  saveEvent,
  savePeople,
  remove,
} = usePlanner(actor, toRef(props, 'reconnecting'))
const mini = ref(firstOfMonth(day.value))
watch(day, (key) => {
  mini.value = firstOfMonth(key)
})
const miniDays = computed(() => visibleDays(mini.value, 'month'))
const agenda = computed(() => onDay(events.value, day.value))
const modes: View[] = ['day', 'week', 'month']
const today = () => dateKey(new Date())
const writable = computed(
  () => Boolean(personal.value) && (!current.value || current.value.author_id === actor.value),
)
const title = computed(() => {
  if (view.value === 'month') return formatDay(day.value, { month: 'long' })
  if (view.value === 'day') return formatDay(day.value, { weekday: 'long', month: 'long', day: 'numeric' })
  const first = days.value[0],
    last = days.value[6]
  return (
    formatDay(first, { month: 'long', day: 'numeric' }) +
    ' – ' +
    formatDay(
      last,
      first.slice(0, 7) === last.slice(0, 7) ? { day: 'numeric' } : { month: 'short', day: 'numeric' },
    )
  )
})
function selectScope(e: Event) {
  navigate(day.value, view.value, (e.target as HTMLSelectElement).value)
}
function changePeriod(n: number) {
  navigate(shift(day.value, view.value, n))
}
</script>
<template>
  <section class="calendar-workspace" data-testid="calendar-mode">
    <header class="cal-top">
      <h1>Calendar</h1>
      <button class="cal-primary" :disabled="!writable" @click="open('event')">＋ New event</button>
    </header>
    <div class="cal-layout">
      <aside v-if="!sidebarCollapsed" class="cal-sidebar">
        <div class="cal-row">
          <strong>{{ formatDay(mini, { month: 'long', year: 'numeric' }) }}</strong
          ><span class="cal-spacer"></span
          ><button aria-label="Previous mini calendar month" @click="mini = shift(mini, 'month', -1)">
            ‹</button
          ><button aria-label="Next mini calendar month" @click="mini = shift(mini, 'month', 1)">›</button>
        </div>
        <div class="cal-mini">
          <small v-for="w in weekdays" :key="w">{{ w.slice(0, 1) }}</small>
          <button
            v-for="k in miniDays"
            :key="k"
            :aria-label="k"
            :aria-pressed="k === day"
            :class="{ today: k === today(), outside: k.slice(0, 7) !== mini.slice(0, 7) }"
            @click="navigate(k)"
          >
            {{ Number(k.slice(-2)) }}
          </button>
        </div>
        <nav v-if="shared" aria-label="Calendars" class="cal-nav">
          <div class="cal-row">
            <h2>Calendars</h2>
            <button aria-label="New calendar" @click="open('calendar')">＋</button>
          </div>
          <button :aria-pressed="scope === 'all'" @click="navigate(day, view, 'all')">All calendars</button>
          <button
            v-for="c in calendars"
            :key="c.id"
            :aria-pressed="scope === c.id"
            @click="navigate(day, view, c.id)"
          >
            <i :class="'tone-' + c.color"></i>{{ c.name
            }}<small v-if="c.kind === 'user_created'">{{
              c.author_id === actor ? 'Author' : 'Participant'
            }}</small>
          </button>
        </nav>
        <div class="cal-agenda">
          <small>Daily agenda</small>
          <h2>{{ formatDay(day, { weekday: 'short', month: 'short', day: 'numeric' }) }}</h2>
          <button v-for="e in agenda" :key="e.id" @click="open('event', e)">
            <small>{{ eventTime(e, day) }}</small
            ><strong>{{ e.title }}</strong>
          </button>
          <small v-if="!agenda.length && !loading && !error">No events scheduled.</small>
          <button v-if="view !== 'day'" class="cal-link" @click="navigate(day, 'day')">
            Open day view →
          </button>
        </div>
      </aside>
      <main class="cal-main">
        <div class="cal-row">
          <div>
            <small>{{ day.slice(0, 4) }}</small>
            <h2>{{ title }}</h2>
          </div>
          <div class="cal-segments" role="group" aria-label="Calendar view">
            <button v-for="m in modes" :key="m" :aria-pressed="view === m" @click="navigate(day, m)">
              {{ m }}
            </button>
          </div>
        </div>
        <div class="cal-toolbar">
          <button :aria-label="'Previous ' + view" @click="changePeriod(-1)">‹</button
          ><button @click="navigate(today())">Today</button
          ><button :aria-label="'Next ' + view" @click="changePeriod(1)">›</button
          ><span class="cal-spacer"></span
          ><small>{{ Intl.DateTimeFormat().resolvedOptions().timeZone }}</small>
        </div>
        <div v-if="shared" class="cal-compact" :class="{ always: sidebarCollapsed }">
          <select aria-label="Choose calendar" :value="scope" @change="selectScope">
            <option value="all">All calendars</option>
            <option v-for="c in calendars" :key="c.id" :value="c.id">{{ c.name }}</option></select
          ><button @click="open('calendar')">New calendar</button>
        </div>
        <div v-if="shared && current?.kind === 'user_created'" class="cal-summary">
          <strong>{{ current.name }}</strong
          ><button @click="open('people')">
            {{ writable ? 'Manage people' : 'View people' }} ({{ 1 + current.participants.length }})
          </button>
        </div>
        <p v-if="error" role="alert">{{ error }} <button @click="refresh()">Retry</button></p>
        <small v-else-if="loading" role="status">Loading calendar…</small>
        <CalendarGrid
          :days="days"
          :view="view"
          :day="day"
          :events="events"
          :calendars="calendars"
          :writable="writable"
          @select="navigate"
          @open="(e) => open('event', e)"
          @create="(key, h) => open('event', undefined, key, h)"
        />
      </main>
    </div>
    <CalendarDialog
      v-if="editor"
      :key="editor.event ? editor.event.id + '/' + editor.event.revision : editor.kind"
      :draft="editor"
      :actor="actor"
      :shared="shared"
      :calendars="calendars"
      :load-people="loadPeople"
      :saving="saving"
      :error="formError"
      @destination="
        (id) => {
          if (editor) editor.calendarId = id
        }
      "
      @close="closeEditor"
      @save="saveEvent"
      @people="savePeople"
      @remove="remove"
    />
  </section>
</template>
