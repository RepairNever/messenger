<template>
  <div v-if="readOnly" class="space-y-1">
    <div v-for="(item, index) in question.items" :key="index">
      <p>{{ item.question }}</p>
      <template v-if="answers[index]?.length">
        <p class="text-xs text-app-muted">Unsent answer</p>
        <p v-for="(answer, answerIndex) in answers[index]" :key="answerIndex" class="whitespace-pre-wrap break-words">{{ answer }}</p>
      </template>
    </div>
    <p class="text-xs text-app-muted">{{ question.status }}</p>
  </div>
  <form v-else class="space-y-4" @submit.prevent="submit">
    <fieldset v-for="(item, index) in question.items" :key="index" :disabled="locked" class="space-y-2">
      <legend class="text-sm font-medium text-app-text">{{ item.question }}</legend>
      <label
        v-for="option in item.options"
        :key="option.label"
        class="flex items-start gap-2 text-sm text-app-text"
      >
        <input
          :type="item.multiple ? 'checkbox' : 'radio'"
          :name="`${question.id}-${index}`"
          :value="option.label"
          :checked="selected[index]?.includes(option.label)"
          class="mt-1 accent-accent"
          @change="choose(index, option.label, ($event.target as HTMLInputElement).checked)"
        />
        <span
          >{{ option.label
          }}<span v-if="option.description" class="block text-xs text-app-muted">{{
            option.description
          }}</span></span
        >
      </label>
      <label v-if="item.allow_custom" class="block text-xs text-app-muted">
        {{ item.options.length ? 'Your own answer' : 'Your answer' }}
        <textarea
          v-model="custom[index]"
          :data-testid="`question-custom-${index}`"
          :aria-label="`${item.header || item.question}: your answer`"
          class="mt-1 block w-full rounded border border-chat-border bg-chat-input p-2 text-sm text-app-text"
          @input="onCustom(index)"
        />
      </label>
    </fieldset>
    <p v-if="question.status === 'submitted'" role="status" class="text-sm text-app-muted">
      Saved — pending delivery to the agent.
    </p>
    <p v-else-if="question.status !== 'pending'" role="status" class="text-sm text-app-muted">
      {{ question.status }}
    </p>
    <button
      type="submit"
      :disabled="locked || !complete"
      class="inline-flex items-center gap-2 rounded border border-chat-border px-3 py-1.5 text-sm text-app-text disabled:opacity-50"
    >
      <AnalyticSpinner v-if="submitting" />
      Send answers
    </button>
  </form>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AnalyticSpinner from './AnalyticSpinner.vue'
import type { Question } from '@/services/http/analyticsApi'
const props = defineProps<{ question: Pick<Question, 'id' | 'revision' | 'status' | 'items'>; saving?: boolean; submitting?: boolean; readOnly?: boolean }>()
const emit = defineEmits<{ answer: [value: { questionId: string; revision: string; answers: string[][] }] }>()
const selected = ref<string[][]>([]),
  custom = ref<string[]>([])
watch(
  () => props.question.id,
  () => {
    selected.value = props.question.items.map(() => [])
    custom.value = props.question.items.map(() => '')
  },
  { immediate: true },
)
const locked = computed(() => props.readOnly || props.question.status !== 'pending' || props.saving === true)
const answers = computed(() =>
  props.question.items.map((item, index) => [
    ...item.options
      .filter((option) => selected.value[index]?.includes(option.label))
      .map((option) => option.label),
    ...(custom.value[index]?.trim() ? [custom.value[index]!] : []),
  ]),
)
const complete = computed(() => answers.value.every((row) => row.length > 0))
function choose(index: number, label: string, checked: boolean) {
  const item = props.question.items[index]!
  if (item.multiple) {
    selected.value[index] = checked
      ? [...selected.value[index]!, label]
      : selected.value[index]!.filter((x) => x !== label)
  } else {
    selected.value[index] = [label]
    custom.value[index] = ''
  }
}
function onCustom(index: number) {
  if (!props.question.items[index]!.multiple && custom.value[index]) selected.value[index] = []
}
function submit() {
  if (!locked.value && complete.value)
    emit('answer', {
      questionId: props.question.id,
      revision: props.question.revision,
      answers: answers.value,
    })
}
</script>
