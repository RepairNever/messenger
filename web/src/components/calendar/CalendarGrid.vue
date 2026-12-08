<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted, nextTick } from 'vue'
import type { CalendarEvent, UserCalendar } from '@/services/http/calendarApi'
import {
  dateKey,
  formatDay,
  weekdays,
  onDay,
  timedBlocks,
  eventTime,
  dayBounds,
  hourTicks,
  type View,
} from './dates'
const props = defineProps<{
  days: string[]
  day: string
  view: View
  events: CalendarEvent[]
  calendars: UserCalendar[]
  writable: boolean
}>()
const emit = defineEmits<{
  select: [day: string, view: View]
  open: [e: CalendarEvent]
  create: [day: string, startsAt: string]
}>()
const scroller = ref<HTMLElement | null>(null)
const now = ref(new Date())
const today = computed(() => dateKey(now.value))
let timer: ReturnType<typeof setInterval>
const columns = computed(() =>
  props.days.map((day) => ({
    day,
    bounds: dayBounds(day),
    items: onDay(props.events, day),
    blocks: props.view === 'month' ? [] : timedBlocks(props.events, day),
  })),
)
// Ordinary weekdays share a gutter. A day with a clock change gets its own hour labels.
const gutterDay = computed(
  () => columns.value.find((col) => col.bounds.minutes === 1440)?.day || props.days[0],
)
const gutterTicks = computed(() => (props.view === 'month' ? [] : hourTicks(gutterDay.value)))
const allDay = computed(() =>
  props.events.filter(
    (e) => e.start_date && e.start_date <= props.days[props.days.length - 1] && e.end_date! >= props.days[0],
  ),
)
function source(e: CalendarEvent) {
  return props.calendars.find((c) => c.id === e.calendar_id)
}
function tone(e: CalendarEvent) {
  const c = source(e)
  return 'tone-' + (c?.kind === 'user_created' ? c.color : e.color)
}
function label(e: CalendarEvent, day: string) {
  return [e.title, eventTime(e, day), source(e)?.name].filter(Boolean).join(' · ')
}
function createSlot(day: string, e: MouseEvent) {
  if (!props.writable) return
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const bounds = dayBounds(day)
  const elapsed = ((e.clientY - box.top) / box.height) * bounds.minutes
  const slot = Math.floor(Math.max(0, Math.min(bounds.minutes - 1, elapsed)) / 30) * 30
  emit('create', day, new Date(bounds.start + slot * 60_000).toISOString())
}
async function position() {
  await nextTick()
  if (scroller.value && props.view !== 'month') {
    scroller.value.scrollTop = 8 * 60
    const active = scroller.value.querySelector<HTMLElement>('[data-selected="true"]')
    if (active)
      scroller.value.scrollLeft = Math.max(
        0,
        active.offsetLeft + active.offsetWidth - scroller.value.clientWidth,
      )
  }
}
onMounted(() => {
  void position()
  timer = setInterval(() => {
    now.value = new Date()
  }, 60000)
})
onUnmounted(() => clearInterval(timer))
watch(() => [props.view, props.day], position)
</script>

<template>
  <section v-if="view === 'month'" class="cal-month" aria-label="Month calendar">
    <div v-for="w in weekdays" :key="w" class="cal-weekday">{{ w }}</div>
    <div
      v-for="col in columns"
      :key="col.day"
      class="cal-cell"
      :class="{ outside: day.slice(0, 7) !== col.day.slice(0, 7), selected: col.day === day }"
    >
      <button
        class="cal-date"
        :class="{ today: col.day === today }"
        :aria-label="col.day"
        @click="emit('select', col.day, 'month')"
      >
        {{ Number(col.day.slice(-2)) }}
      </button>
      <button
        v-for="e in col.items.slice(0, 3)"
        :key="e.id"
        class="cal-chip"
        :class="tone(e)"
        :title="label(e, col.day)"
        @click="emit('open', e)"
      >
        {{ e.starts_at ? eventTime(e, col.day).slice(0, 5) : '' }} {{ e.title }}
      </button>
      <button v-if="col.items.length > 3" @click="emit('select', col.day, 'day')">
        +{{ col.items.length - 3 }} more
      </button>
    </div>
  </section>
  <section v-else ref="scroller" class="cal-scroll" tabindex="0" aria-label="Hourly schedule">
    <div class="cal-sheet" :class="{ week: view === 'week' }" :style="{ '--days': days.length }">
      <div class="cal-sticky">
        <div class="cal-columns">
          <span class="cal-gutter">Time</span
          ><button
            v-for="key in days"
            :key="key"
            class="cal-day-heading"
            :data-selected="key === day"
            @click="emit('select', key, 'day')"
          >
            <small>{{ formatDay(key, { weekday: 'short' }) }}</small
            ><b :class="{ today: key === today }">{{ Number(key.slice(-2)) }}</b>
          </button>
        </div>
        <div class="cal-all">
          <span class="cal-gutter">All day</span>
          <div class="cal-bars">
            <button
              v-for="e in allDay"
              :key="e.id"
              class="cal-chip"
              :class="tone(e)"
              :title="label(e, e.start_date!)"
              :style="{
                gridColumn:
                  Math.max(0, days.indexOf(e.start_date!)) +
                  1 +
                  ' / ' +
                  (e.end_date! >= days[days.length - 1] ? days.length + 1 : days.indexOf(e.end_date!) + 2),
              }"
              @click="emit('open', e)"
            >
              {{ e.title }}
            </button>
          </div>
        </div>
      </div>
      <div class="cal-columns">
        <div class="cal-hours">
          <span v-for="tick in gutterTicks" :key="tick.label" :style="{ height: tick.height + 'px' }">{{
            tick.label
          }}</span>
        </div>
        <div
          v-for="col in columns"
          :key="col.day"
          class="cal-column"
          :class="{
            current: col.day === today,
            'cal-transition': view === 'week' && col.bounds.minutes !== 1440,
          }"
          :style="{ height: col.bounds.minutes + 'px' }"
          @click="createSlot(col.day, $event)"
        >
          <div
            v-if="view === 'week' && col.bounds.minutes !== 1440"
            class="cal-local-hours"
            aria-label="Local hours"
          >
            <span
              v-for="tick in hourTicks(col.day)"
              :key="tick.label"
              :style="{ height: tick.height + 'px' }"
              >{{ tick.label }}</span
            >
          </div>
          <div
            v-if="col.day === today"
            aria-hidden="true"
            class="cal-now"
            :style="{ top: (+now - col.bounds.start) / 60_000 + 'px' }"
          ></div>
          <div class="cal-slot-events">
            <button
              v-for="b in col.blocks"
              :key="b.event.id"
              class="cal-block"
              :class="[tone(b.event), { 'cal-block-compact': b.until - b.from < 60 }]"
              :title="label(b.event, col.day)"
              :style="{
                top: b.from + 'px',
                height: Math.max(0, b.until - b.from - 2) + 'px',
                left: 'calc(' + (b.lane / b.total) * 100 + '% + 2px)',
                width: 'calc(' + 100 / b.total + '% - 4px)',
              }"
              @click.stop="emit('open', b.event)"
            >
              <strong>{{ b.event.title }}</strong
              ><small>{{ eventTime(b.event, col.day) }}</small
              ><small v-if="source(b.event)?.kind === 'user_created'">{{ source(b.event)?.name }}</small>
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
