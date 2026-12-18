import { createRouter, createMemoryHistory } from 'vue-router'
import { reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import TaskAnalytic from '../tasks/TaskAnalytic.vue'
const showToast = vi.fn()
vi.mock('@/stores/chat', () => ({ useChatStore: () => ({ showToast }) }))
const ws = reactive({ state: 'LIVE_SYNCED' })
vi.mock('@/stores/ws', () => ({ useWsStore: () => ws }))
const state = reactive({
  enabled: false,
  session: null as any,
  entries: [] as any[],
  questions: [] as any[],
  inputs: {} as any,
  result: null as any,
  draft: '',
  error: null as string | null,
  loading: false,
  saving: false,
  starting: false,
  collapsed: false,
  workerStatus: 'current',
  pendingMessage: false,
  resetAnalysis: vi.fn(),
  resetPending: false,
  workspaceResetRequired: false,
  activity: '',
  isSaving: vi.fn(() => false),
  closeTask: vi.fn(),
  propose: vi.fn(),
  updateChange: vi.fn(),
  activeTaskId: 'A',
  openTask: vi.fn(),
  send: vi.fn(),
  answer: vi.fn(),
  cancel: vi.fn(),
  start: vi.fn(),
  refresh: vi.fn(),
})
vi.mock('@/stores/analytics', () => ({ useAnalyticsStore: () => state }))
beforeEach(() => {
  state.enabled = false
  state.pendingMessage = false
  state.resetPending = false
  state.workspaceResetRequired = false
  ws.state = 'LIVE_SYNCED'
  state.session = null
  state.entries = []
  state.questions = []
  state.inputs = {}
  state.result = null
  state.draft = ''
  state.saving = false
  state.loading = false
  state.starting = false
  state.collapsed = false
  state.workerStatus = 'current'
  state.activity = ''
  state.error = null
  vi.clearAllMocks()
})
it('hides all flow when disabled', () => {
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  expect(w.find('[data-testid="analytic-panel"]').exists()).toBe(false)
})
it('keeps prompts available in queued/busy/ready/completed states and submits slash commands', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'queued', busy: true, readiness: true }
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  await flushPromises()
  expect(w.text()).toContain('Waiting for capacity')
  for (const phase of ['queued', 'awaiting_input', 'proposing', 'completed']) {
    state.session.phase = phase
    await flushPromises()
    expect(w.get('[data-testid="analytic-input"]').attributes('disabled')).toBeUndefined()
  }
  await w.get('[data-testid="update-button"]').trigger('click')
  expect(state.updateChange).toHaveBeenCalledOnce()
  const shortcut = w.get('[data-testid="proposal-button"]')
  expect(shortcut.text()).toBe('/openspec-propose')
  expect(shortcut.attributes('type')).toBe('button')
  expect(shortcut.attributes('disabled')).toBeUndefined()
  state.draft = 'Still writing'
  await shortcut.trigger('click')
  expect(state.propose).toHaveBeenCalledOnce()
  expect(state.draft).toBe('Still writing')
  state.saving = true
  await flushPromises()
  expect(shortcut.attributes('disabled')).toBeDefined()
  state.saving = false
  await w.get('[data-testid="analytic-input"]').setValue('/openspec-propose improve-retries')
  await w.get('[data-testid="analytic-composer"]').trigger('submit')
  expect(state.send).toHaveBeenCalledWith('/openspec-propose improve-retries')
})
it('shows safe Markdown, status and confirmed result while cancellation is requested', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'exploring', busy: true }
  state.entries = [
    { id: 'a', kind: 'assistant', body: '**Decision** <script>alert(1)</script>', data: {} },
    { id: 'i', kind: 'input', input_id: 'i', body: 'hello', data: { id: 'i', kind: 'message' } },
  ]
  state.inputs = { i: { delivery_outcome: 'accepted', execution_outcome: null } }
  state.result = {
    change_name: 'retries',
    commit_sha: 'abcdef',
    commit_url: 'https://gitlab.test/specs/-/commit/abcdef',
    artifact_paths: ['openspec/changes/retries/proposal.md'],
  }
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  expect(w.find('strong').text()).toBe('Decision')
  expect(w.find('script').exists()).toBe(false)
  expect(w.text()).toContain('Delivered')
  expect(w.text()).toContain('Execution pending')
  await w.get('[data-testid="analytic-cancel"]').trigger('click')
  expect(state.cancel).toHaveBeenCalledOnce()
  expect(w.get('a').attributes('href')).toContain('/commit/abcdef')
  const update = w.get('[data-testid="update-button"]')
  expect(update.text()).toBe('/openspec-update-change')
  expect(update.attributes('type')).toBe('button')
  await update.trigger('click')
  expect(state.updateChange).toHaveBeenCalledOnce()
  state.saving = true
  await flushPromises()
  expect(update.attributes('disabled')).toBeDefined()
})

it('shows a skipped image as a nonblocking warning and treats its filename as text', () => {
  state.enabled = true
  state.session = { id: 's', phase: 'exploring', busy: true }
  state.entries = [
    { id: 'skip', kind: 'error', input_id: 'start', data: { code: 'task_image_skipped' },
      body: 'Skipped task image “![file](https://example.invalid/fake.png)”. Analysis continues without it.' },
    { id: 'reply', kind: 'assistant', body: 'I checked the remaining context.', data: {} },
  ]
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const warning = w.get('#analytic-entry-skip')
  expect(warning.text()).toContain('Warning')
  expect(warning.text()).toContain('![file](https://example.invalid/fake.png)')
  expect(warning.find('img').exists()).toBe(false)
  expect(warning.find('summary').exists()).toBe(false)
  expect(w.get('#analytic-entry-reply').text()).toContain('I checked the remaining context.')
  expect(w.find('[data-testid="analytic-status-spinner"]').exists()).toBe(true)
})

it('shows the original failure and verifies only the incident with a matching publication', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'failed' }
  state.entries = [{ id: 'incident', session_id: 's', kind: 'error', input_id: 'update', body: 'git push failed on master', data: {
    code: 'publication_recovery', diagnostic: { preview: 'exit 128', sha256: 'digest', size: 100 },
  } }]
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  expect(w.text()).toContain('git push failed on master')
  expect(w.get('summary').text()).toBe('Technical details')
  state.entries.push({ id: 'other', kind: 'result', input_id: 'other', data: { commit_sha: 'other-commit' } })
  await flushPromises()
  expect(w.text()).not.toContain('Verified on master')
  state.entries.push({ id: 'published', kind: 'result', input_id: 'update', data: { commit_sha: 'abcd12345678abcd' } })
  await flushPromises()
  expect(w.text()).toContain('Verified on master · abcd12345678')
  w.unmount()
})

it('links each published file to its contents at the recorded GitLab commit', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'completed' }
  const project = 'https://gitlab.test:8443/gitlab/team/platform/openspec'
  const sha = 'c0b964880a01aa91122102a8bee057eeb7fc300e'
  const root = 'changes/announcements-alert-count-logging'
  const paths = [
    `${root}/.openspec.yaml`,
    `${root}/design.md`,
    `${root}/proposal.md`,
    `${root}/specs/_internal/announcements-api/spec.md`,
    `${root}/tasks.md`,
    `${root}/specs/50% #1?/spec.md`,
  ]
  state.result = { change_name: 'announcements-alert-count-logging', commit_sha: sha,
    commit_url: `${project}/-/commit/${sha}?view=1#diff`, artifact_paths: paths }
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const files = w.get('ul[aria-label="Published files"]')
  const links = files.findAll('a')
  expect(links.map(link => link.text())).toEqual(paths)
  const blob = `${project}/-/blob/${sha}/`
  expect(links.map(link => link.attributes('href'))).toEqual([
    ...paths.slice(0, 5).map(path => blob + path),
    `${blob}${root}/specs/50%25%20%231%3F/spec.md`,
  ])
  expect(links[0].attributes('target')).toBe('_blank')

  state.result.commit_url = 'javascript:alert(1)'
  await flushPromises()
  expect(files.find('a').exists()).toBe(false)
  expect(files.findAll('li').map(row => row.text())).toEqual(paths)
})

it('shows activity only while the worker is active and distinguishes saved answers from questions', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'proposing', busy: true }
  state.activity = 'Writing proposal.md'
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const spinner = () => w.find('[data-testid="analytic-status-spinner"]').exists()
  expect(spinner()).toBe(true)
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Preparing proposal')
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Writing proposal.md')
  state.workerStatus = 'unclaimed'
  await flushPromises()
  expect(spinner()).toBe(false)
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Waiting for worker')
  expect(w.get('[data-testid=analytic-status]').text()).not.toContain('Writing proposal.md')
  state.session = { id: 's', phase: 'exploring', busy: false }
  await flushPromises()
  expect(spinner()).toBe(false)
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Waiting for your next message')
  state.activity = 'Old tool'
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).not.toContain('Old tool')
  state.session.phase = 'awaiting_input'
  state.questions = [{ id: 'q', items: [], status: 'submitted' }]
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Answer saved')
  expect(spinner()).toBe(false)
  state.questions[0].status = 'pending'
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Waiting for your input')
  state.inputs = { stop: { kind: 'cancel' } }
  state.session.phase = 'cancelled'
  state.loading = true
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).toBe('Cancelled')
  expect(spinner()).toBe(false)
})

it('places the live status above the composer when expanded and beside the heading when collapsed', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'exploring', busy: false }
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const status = '[data-testid=analytic-status]'
  const spinner = '[data-testid=analytic-status-spinner]'
  const composer = w.get('[data-testid=analytic-composer]').element
  const toggle = w.get('button[aria-controls]')
  expect(composer.previousElementSibling).toBe(w.get(status).element)
  expect(w.get(status).text()).toBe('Waiting for your next message')
  expect(w.find(spinner).exists()).toBe(false)

  state.session = { id: 's', phase: 'proposing', busy: true }
  state.activity = 'Writing proposal.md'
  await flushPromises()
  await toggle.trigger('click')
  expect(w.findAll(status)).toHaveLength(1)
  expect(w.get('h2').element.nextElementSibling).toBe(w.get(status).element)
  expect(w.get(status).get(spinner).isVisible()).toBe(true)

  await toggle.trigger('click')
  expect(w.findAll(status)).toHaveLength(1)
  expect(composer.previousElementSibling).toBe(w.get(status).element)
  expect(w.get(status).text()).toContain('Writing proposal.md')
  expect(w.get(status).get(spinner).isVisible()).toBe(true)
})

it('keeps collapsed status visible and preserves the composer and in-progress question answer', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'awaiting_input', busy: false }
  state.questions = [{ id: 'q', items: [{ question: 'Scope?', header: 'Scope', options: [], allow_custom: true }], status: 'pending' }]
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const toggle = w.get('button[aria-controls]')
  const content = w.get<HTMLElement>('#analytic-content-A')
  const selector = '[data-testid="question-custom-0"]'
  await w.get(selector).setValue('  One repository  ')
  await w.get('[data-testid="analytic-input"]').setValue('Draft')
  await toggle.trigger('click')
  expect(toggle.attributes('aria-expanded')).toBe('false')
  expect(content.element.style.display).toBe('none')
  expect(w.get('[data-testid=analytic-status]').isVisible()).toBe(true)
  await toggle.trigger('click')
  expect(toggle.attributes('aria-expanded')).toBe('true')
  expect(content.element.style.display).not.toBe('none')
  expect(w.get<HTMLTextAreaElement>(selector).element.value).toBe('  One repository  ')
  expect(w.get<HTMLTextAreaElement>('[data-testid="analytic-input"]').element.value).toBe('Draft')
  expect(state.openTask).toHaveBeenCalledTimes(1)
})

it('keeps one question at its original position through a rebind, answer and resolution', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'awaiting_input' }
  const prompt = 'Do the artifacts match your intent, or should any decision be revised?'
  const approved = 'Approved as-is (Recommended)'
  const question = {
    id: 'q', revision: '1', status: 'pending', runtime_question_id: 'native-1',
    items: [{ header: 'Review', question: prompt, options: [{ label: approved }], multiple: false }],
  }
  state.questions = [question]
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const promptCount = () => w.text().split(prompt).length - 1
  expect(promptCount()).toBe(1)
  const radio = 'input[type=radio]'
  await w.get(radio).setValue()
  expect(w.find('#analytic-entry-ask').exists()).toBe(false)

  state.entries.push({ id: 'ask', kind: 'question', data: question })
  await flushPromises()
  expect(promptCount()).toBe(1)
  expect(w.get('#analytic-entry-ask').get<HTMLInputElement>(radio).element.checked).toBe(true)

  const rebound = { ...question, revision: '2', runtime_question_id: 'native-2' }
  state.entries.push({ id: 'rebind', kind: 'question', data: rebound })
  state.questions = [rebound]
  await flushPromises()
  expect(promptCount()).toBe(1)
  await w.get('form:has(fieldset)').trigger('submit')
  expect(state.answer).toHaveBeenCalledExactlyOnceWith('q', '2', [[approved]])

  const answer = { id: 'answer', kind: 'answer', answers: [[approved]], question_id: 'q' }
  state.entries.push({ id: 'reply', kind: 'input', input_id: answer.id, data: answer })
  state.questions = [{ ...rebound, revision: '3', status: 'submitted' }]
  await flushPromises()
  expect(promptCount()).toBe(1)
  expect(w.get('fieldset').attributes('disabled')).toBeDefined()

  state.entries.push({
    id: 'resolved', kind: 'question_resolved', data: { ...rebound, revision: '4', status: 'answered' },
  })
  // History can finish refreshing before the snapshot drops the submitted question.
  await flushPromises()
  expect(w.find('fieldset').exists()).toBe(false)
  expect(w.get('#analytic-entry-ask').text()).toContain('answered')
  expect(promptCount()).toBe(1)
  state.questions = []
  await flushPromises()
  const rows = () => w.get('ol[aria-label="Analysis conversation"]').findAll(':scope > li')
  expect(rows()).toHaveLength(2)
  expect(rows()[0]!.text()).toContain(prompt)
  expect(rows()[0]!.text()).toContain('answered')
  expect(rows()[0]!.text()).not.toContain('pending')
  expect(rows()[1]!.text()).toContain(approved)
  expect(w.text().split(approved)).toHaveLength(2)

  state.entries.push(
    { id: 'ask-again', kind: 'question', data: { ...question, id: 'another-question' } },
    { id: 'summary', kind: 'summary', data: { summary: 'Decision recorded', decisions: [
      { text: 'Approved', source_entry_ids: ['ask', 'rebind', 'resolved'] },
    ] } },
  )
  await flushPromises()
  expect(promptCount()).toBe(2)
  expect(rows()[2]!.text()).toContain(prompt)
  const references = rows()[3]!.findAll('a')
  expect(references).toHaveLength(3)
  for (const reference of references) {
    expect(w.get(reference.attributes('href')!).element.closest('li')).toBe(rows()[0]!.element)
  }
})

it('retains roles and semantic markers while tool activity stays out of the transcript', () => {
  state.enabled = true
  state.session = { id: 's', phase: 'completed', busy: false }
  state.entries = ['input', 'assistant', 'error', 'progress', 'progress'].map((kind, n) => ({
    id: 'e' + n, kind, data: {}, body: n === 4 ? '' : '**Example**',
  }))
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  const assistant = w.get('#analytic-entry-e1')
  expect(assistant.classes()).toContain('border-l-accent')
  expect(assistant.text()).toContain('Agent')
  expect(assistant.get('strong').text()).toBe('Example')
  expect(w.get('#analytic-entry-e0').classes()).not.toContain('border-l-accent')
  expect(w.get('#analytic-entry-e2').text()).toContain('Error')
  expect(w.find('#analytic-entry-e3').exists()).toBe(false)
  expect(w.find('#analytic-entry-e4').exists()).toBe(false)
})

it('copies each agent message from its Markdown source and reports clipboard failures', async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  state.enabled = true
  state.session = { id: 's', phase: 'exploring' }
  const raw = '  **See** [spec](https://example.com)  \r\n\r\n```js\r\nconst tag = "<b>"\r\n```\r\n'
  state.entries = [
    { id: 'user', kind: 'input', body: 'My prompt', data: {} },
    { id: 'first', kind: 'assistant', body: raw },
    { id: 'second', kind: 'assistant', body: '# Another reply' },
    { id: 'summary', kind: 'summary', data: { summary: 'Keep **X**', decisions: [{text: 'Use `Y`', source_entry_ids: []}], open_questions: ['Why?'] } },
  ]
  state.questions = [{ id: 'q', status: 'pending', items: [{ question: 'Choose **one**', options: [{ label: 'A', description: 'First' }], allow_custom: true }] }]
  state.result = { change_name: 'feature', commit_sha: 'abc123', commit_url: 'https://gitlab.test/spec/-/commit/abc123', artifact_paths: ['changes/feature/tasks.md'] }
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  try {
    const copy = 'button[title="Copy raw Markdown"]'
    expect(w.get('#analytic-entry-user').find(copy).exists()).toBe(false)
    await w.get('#analytic-entry-first').get(copy).trigger('click')
    expect(writeText).toHaveBeenLastCalledWith(raw)
    expect(showToast).toHaveBeenLastCalledWith('Markdown copied.')
    await w.get('#analytic-entry-second').get(copy).trigger('click')
    expect(writeText).toHaveBeenLastCalledWith('# Another reply')
    await w.get('#analytic-entry-summary').get(copy).trigger('click')
    expect(writeText).toHaveBeenLastCalledWith('Keep **X**\n\n- Use `Y`\n\n- Why?')
    await w.get('#analytic-entry-q').get(copy).trigger('click')
    expect(writeText).toHaveBeenLastCalledWith('Choose **one**\n- A — First')
    expect(state.answer).not.toHaveBeenCalled()
    await w.get('div:has(> ul[aria-label="Published files"])').get(copy).trigger('click')
    expect(writeText).toHaveBeenLastCalledWith('Published change: **feature**\n\n[Commit abc123](<https://gitlab.test/spec/-/commit/abc123>)\n\n- [changes/feature/tasks.md](<https://gitlab.test/spec/-/blob/abc123/changes/feature/tasks.md>)')
    writeText.mockRejectedValueOnce(new Error('Permission denied'))
    await w.get('#analytic-entry-first').get(copy).trigger('click')
    expect(showToast).toHaveBeenLastCalledWith('Failed to copy Markdown.')
  } finally {
    w.unmount()
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})

it('reports disconnected work and pending follow-ups to a completed proposal', async () => {
  state.enabled = true
  state.session = { id: 's', phase: 'publishing', busy: true }
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  ws.state = 'DISCONNECTED'
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).toBe('Reconnecting')
  expect(w.find('[data-testid="analytic-status-spinner"]').exists()).toBe(false)
  ws.state = 'LIVE_SYNCED'
  state.session = { id: 's', phase: 'completed', busy: false }
  state.workerStatus = 'unclaimed'
  state.pendingMessage = true
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).toBe('Message saved · waiting for worker')
  expect(w.find('[data-testid="analytic-status-spinner"]').exists()).toBe(false)
})

it.each(['queued', 'awaiting_input', 'publishing', 'completed', 'failed', 'cancelled'])(
  'confirms reset for the displayed %s analysis and restores focus on Escape', async phase => {
    state.enabled = true
    state.session = { id: 'old', phase }
    const w = mount(TaskAnalytic, { props: { taskId: 'A' }, attachTo: document.body })
    try {
      const button = w.get('[data-testid=analytic-reset]')
      await button.trigger('click')
      const dialog = () => document.querySelector<HTMLElement>('[role=alertdialog]')!
      expect(dialog().textContent).toContain('Published files and commits stay in GitLab')
      expect(document.activeElement?.textContent).toBe('Cancel')
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flushPromises()
      expect(dialog()).toBeNull()
      expect(document.activeElement).toBe(button.element)
      expect(state.resetAnalysis).not.toHaveBeenCalled()
      await button.trigger('click')
      dialog().querySelectorAll('button')[1]!.click()
      expect(state.resetAnalysis).toHaveBeenCalledExactlyOnceWith('A', 'old')
    } finally { w.unmount() }
  },
)

it('keeps Reset available when the saved workspace can no longer be resumed', async () => {
  state.enabled = true
  state.session = { id: 'old', phase: 'failed', busy: false }
  state.workspaceResetRequired = true
  state.pendingMessage = true
  state.draft = 'Unsent message'
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Reset required')
  expect(w.find('[data-testid=analytic-status-spinner]').exists()).toBe(false)
  expect(w.find('[data-testid=analytic-cancel]').exists()).toBe(false)
  for (const id of ['analytic-input', 'proposal-button', 'update-button']) {
    expect(w.get(`[data-testid=${id}]`).attributes('disabled')).toBeDefined()
  }
  expect(w.get('button[type=submit]').attributes('disabled')).toBeDefined()
  expect(w.get('[data-testid=analytic-reset]').attributes('disabled')).toBeUndefined()
  state.collapsed = true
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Reset required')
  w.unmount()
})

it('shows a pending reset status even when collapsed and locks mutations while offline', async () => {
  state.enabled = true
  state.session = { id: 'old', phase: 'proposing', busy: true }
  state.workerStatus = 'unclaimed'
  state.resetPending = true
  const w = mount(TaskAnalytic, { props: { taskId: 'A' } })
  expect(w.get('[data-testid=analytic-status]').text()).toContain('Resetting analytics… · Waiting for worker')
  expect(w.find('[data-testid=analytic-status-spinner]').exists()).toBe(false)
  for (const name of ['analytic-input', 'proposal-button', 'analytic-cancel', 'analytic-reset']) {
    expect(w.get(`[data-testid=${name}]`).attributes('disabled')).toBeDefined()
  }
  state.collapsed = true
  await flushPromises()
  expect(w.get('[data-testid=analytic-status]').isVisible()).toBe(true)
  expect(state.start).not.toHaveBeenCalled()
  w.unmount()
})

it('expands and scrolls a collapsed task only when its own analytic anchor is visited', async () => {
  state.enabled = true
  state.collapsed = true
  state.draft = 'unfinished draft'
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/tasks/:taskSlug', name: 'tasks-card', component: { template: '<div />' } },
  ] })
  await router.push('/tasks/key-1')
  const w = mount(TaskAnalytic, { props: { taskId: 'A', taskKey: 'KEY-1' }, global: { plugins: [router] } })
  const scroll = vi.fn()
  w.get('#analytic').element.scrollIntoView = scroll
  await flushPromises()
  expect(state.collapsed).toBe(true)
  await router.push('/tasks/another-2#analytic')
  expect(scroll).not.toHaveBeenCalled()
  await router.push('/tasks/key-1#analytic')
  await flushPromises()
  expect(w.get('[aria-controls="analytic-content-A"]').attributes('aria-expanded')).toBe('true')
  expect(scroll).toHaveBeenCalledTimes(1)
  expect(state.draft).toBe('unfinished draft')
  await router.push('/tasks/key-1')
  await flushPromises()
  expect(w.get('[aria-controls="analytic-content-A"]').attributes('aria-expanded')).toBe('false')
  expect(state.collapsed).toBe(true)
  w.unmount()
})
