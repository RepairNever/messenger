import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import AnalyticQuestion from '../tasks/AnalyticQuestion.vue'
import type { Question } from '@/services/http/analyticsApi'
const question: Question = {
  id: 'q',
  input_id: 'i',
  runtime_question_id: 'native',
  runtime_session_id: 's',
  phase: 'proposing',
  revision: '9007199254740993',
  status: 'pending',
  answer_input_id: null,
  items: [
    {
      question: 'Which targets?',
      header: 'Targets',
      options: [
        { label: 'A', description: 'First' },
        { label: 'B', description: 'Second' },
      ],
      multiple: true,
      allow_custom: true,
    },
    { question: 'Anything else?', header: 'Detail', options: [], multiple: false, allow_custom: true },
  ],
}
it('emits exact ID, revision and ordered choices/custom text, with no proposal control', async () => {
  const w = mount(AnalyticQuestion, { props: { question } })
  await w.get('input[value="B"]').setValue(true)
  await w.get('[data-testid="question-custom-0"]').setValue('  λ  ')
  await w.get('[data-testid="question-custom-1"]').setValue('Line 1\nLine 2')
  await w.get('form').trigger('submit')
  expect(w.emitted('answer')?.[0]).toEqual([
    { questionId: 'q', revision: '9007199254740993', answers: [['B', '  λ  '], ['Line 1\nLine 2']] },
  ])
  expect(w.find('[data-testid="proposal-button"]').exists()).toBe(false)
})
it('shows saved answers pending delivery and disallows resubmission after rebind', async () => {
  const w = mount(AnalyticQuestion, {
    props: { question: { ...question, status: 'submitted', answer_input_id: 'answer' } },
  })
  expect(w.text()).toContain('Saved')
  expect(w.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  await w.setProps({ question: { ...question, status: 'submitted', revision: '9007199254740994' } })
  expect(w.get('button[type="submit"]').attributes('disabled')).toBeDefined()
})
