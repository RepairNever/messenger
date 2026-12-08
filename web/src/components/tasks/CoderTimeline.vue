<template>
  <div v-if="turns.length" ref="viewport" aria-label="Coder activity timeline" role="region" tabindex="0"
    class="max-h-[80vh] min-w-0 space-y-2 overflow-y-auto overscroll-contain rounded border border-chat-border p-2"
    @scroll="trackScroll">
    <section v-for="(turn, index) in turns" :key="turn.id">
      <button type="button" class="flex w-full items-baseline gap-2 rounded px-2 py-1 text-left text-xs hover:bg-app-hover"
        :aria-expanded="isOpen(turn.id)" @click="opened.set(turn.id, !isOpen(turn.id))">
        <span aria-hidden="true">{{ isOpen(turn.id) ? '▾' : '▸' }}</span>
        <strong>Turn {{ index + 1 }}</strong><span class="truncate">{{ turn.title }}</span>
        <span class="ml-auto whitespace-nowrap text-app-muted">
          <time v-if="turn.start" :datetime="turn.start">{{ new Date(turn.start).toLocaleTimeString() }}</time><template v-if="turn.start && turn.status"> · </template>{{ turnStatus(turn) }}
        </span>
      </button>
      <ol v-if="isOpen(turn.id) || turn.id === activeTurn" v-show="isOpen(turn.id)" class="mt-1 space-y-1">
        <li v-for="item in turn.items" :key="item.entry.key"
          :style="item.depth ? { marginInlineStart: Math.min(item.depth, 6) + 'rem' } : undefined">
          <CoderActivity :entry="item.entry" :answers="item.answers" :task-id="run.task_id" :run-id="run.id"
            :live="nativeActive && turn.id === run.turn_id"
            :now="item.entry.kind === 'tool' && !item.entry.finished_at && turn.id === run.turn_id ? now : undefined" :answer-saving="answerSaving"
            :can-answer="answerable && item.entry.status === 'pending' && item.entry.turn_id === run.turn_id"
            @answer="(entry, values) => emit('answer', entry, values)" />
        </li>
      </ol>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import type { CoderEntry, CoderRun } from '@/services/http/coderApi'
import CoderActivity from './CoderActivity.vue'

const props = defineProps<{ entries: CoderEntry[]; run: CoderRun; workerOnline: boolean; queuedTurn?: string; answerSaving: boolean; answerable: boolean }>()
const emit = defineEmits<{ answer: [entry: CoderEntry, values: string[][]] }>()
interface Item { entry: CoderEntry; depth: number; answers?: string[][] }
interface Turn { id: string; title: string; status: string; start?: string; items: Item[] }
const nativeActive = computed(() => props.workerOnline && ['preparing', 'working', 'waiting', 'pausing'].includes(props.run.phase))
function turnStatus(turn: Turn) {
  if ((!props.workerOnline || turn.id !== props.run.turn_id) && ['preparing', 'working', 'pausing', 'publishing', 'resetting'].includes(turn.status)) {
    return 'Last reported ' + turn.status
  }
  return turn.status
}
const turns = computed(() => {
  const groups = new Map<string, Turn>()
  const children = new Map<string, CoderEntry[]>()
  const keys = new Set(props.entries.map(e => e.key))
  const questions = new Set(props.entries.filter(e => e.kind === 'question').map(e => e.question_id))
  const answers = new Map(props.entries.filter(e => e.kind === 'input' && e.question_id && e.answers)
    .map(e => [e.question_id, e.answers]))
  const roots: CoderEntry[] = []
  for (const entry of props.entries) {
    if (entry.kind === 'input' && entry.question_id && questions.has(entry.question_id)) continue
    if (entry.parent_id && keys.has(entry.parent_id) && entry.parent_id !== entry.key) {
      const siblings = children.get(entry.parent_id) ?? []
      siblings.push(entry)
      children.set(entry.parent_id, siblings)
    } else roots.push(entry)
  }
  const visited = new Set<string>()
  function append(entry: CoderEntry, turnId: string, depth: number) {
    if (visited.has(entry.key)) return
    visited.add(entry.key)
    const turn: Turn = groups.get(turnId) ?? { id: turnId, title: '', status: '', items: [] }
    groups.set(turnId, turn)
    if (entry.kind === 'turn' && !depth) {
      turn.title = entry.title || ''
      turn.status = entry.status || ''
      turn.start = entry.started_at
    } else if (entry.kind === 'input' && entry.status === 'cancelled' && !turn.status) {
      turn.status = 'Cancelled'
    }
    if (entry.kind !== 'turn' || entry.body) turn.items.push({ entry, depth, answers: entry.answers ?? answers.get(entry.question_id) })
    for (const child of children.get(entry.key) ?? []) append(child, turnId, depth + 1)
  }
  for (const entry of roots) append(entry, entry.turn_id || props.run.id, 0)
  return [...groups.values()]
})
const activeTurn = computed(() => props.queuedTurn || props.run.turn_id || turns.value[turns.value.length - 1]?.id)
const opened = reactive(new Map<string, boolean>())
const isOpen = (id: string) => opened.get(id) ?? id === activeTurn.value
const viewport = ref<HTMLElement>()
let atBottom = true
watch(activeTurn, (_, previous) => {
  if (previous && !atBottom && !opened.has(previous)) opened.set(previous, true)
})
function trackScroll() {
  const el = viewport.value
  if (el) atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
}
watch(() => props.entries, async () => {
  if (!atBottom) return
  await nextTick()
  if (atBottom && viewport.value) viewport.value.scrollTop = viewport.value.scrollHeight
}, { immediate: true })
const now = ref<number>()
watch(() => nativeActive.value && props.entries.some(e => e.turn_id === props.run.turn_id && e.kind === 'tool'
    && !!e.started_at && !e.finished_at && (e.status === 'running' || e.status === 'pending')),
  (active, _, cleanup) => {
    if (!active) return
    now.value = Date.now()
    const timer = setInterval(() => { now.value = Date.now() }, 1_000)
    cleanup(() => clearInterval(timer))
  }, { immediate: true })
</script>
