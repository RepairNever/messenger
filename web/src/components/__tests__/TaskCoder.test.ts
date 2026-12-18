import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import * as api from '@/services/http/coderApi'
import * as backend from '@/services/runtime/backendEndpoint'
import { setAccessToken, clearAccessToken } from '@/services/storage/tokenStorage'
import type { CoderEntry, CoderRun, CoderSnapshot } from '@/services/http/coderApi'
import { useCoderStore } from '@/stores/coder'
import TaskCoder from '../tasks/TaskCoder.vue'

vi.mock('@/services/http/coderApi', async original => ({
  ...await original<typeof api>(), readCoderTask: vi.fn(), readCoderEntry: vi.fn(), submitCoderOperation: vi.fn(),
}))
vi.mock('@/stores/chat', () => ({ useChatStore: () => ({ showToast: vi.fn() }) }))
enableAutoUnmount(afterEach)

const run: CoderRun = { id: 'run', task_id: 'task', task_public_id: 'DEV-123', change_name: 'alerts',
  branch: 'feature/custom', phase: 'working', turn_id: 'turn', slot: 'A' }
function entry(key: string, seq: number, props: Partial<CoderEntry>): CoderEntry {
  return { key, first_seq: seq, seq, turn_id: 'turn', kind: 'assistant', ...props }
}
const sha = 'a'.repeat(40)
let server: CoderSnapshot
let waiting: ((page: CoderSnapshot) => void) | undefined
function token(actor: string, version = 1, sid = actor + '-login') {
  return 'eyJhbGciOiJub25lIn0.' + btoa(JSON.stringify({ sub: actor, sid, version })) + '.fixture'
}
afterEach(() => { clearAccessToken(); vi.restoreAllMocks(); vi.useRealTimers() })
beforeEach(() => {
  setActivePinia(createPinia())
  sessionStorage.clear()
  vi.resetAllMocks()
  setAccessToken(token('alice'))
  waiting = undefined
  server = { run: null, entries: [], publications: [], suggested_change: '', cursor: 'v1', more: false,
    worker: { state: 'fresh', pool_id: 'pool', fresh_for_ms: 20_000 },
    catalog: { available: true, changes: ['alerts', 'search'] } }
  vi.mocked(api.readCoderTask).mockImplementation(async (_task, query, { signal }) => {
    if (!query.wait_ms) return structuredClone(server)
    return new Promise<CoderSnapshot>((resolve, reject) => {
      waiting = resolve
      signal.addEventListener('abort', () => { if (waiting === resolve) waiting = undefined; reject(new Error('cancelled')) }, { once: true })
    })
  })
  vi.mocked(api.submitCoderOperation).mockImplementation(async () => ({ run }))
})
async function render() {
  const view = mount(TaskCoder, { props: { taskId: 'task', taskKey: 'DEV-123' }, global: { stubs: { Teleport: true } } })
  await flushPromises()
  return view
}
async function push(patch: Partial<CoderSnapshot>) {
  await vi.waitFor(() => expect(waiting).toBeTypeOf('function'), { interval: 5 })
  const deliver = waiting!
  waiting = undefined
  Object.assign(server, patch)
  deliver(structuredClone(server))
  await flushPromises()
}
describe('Coder task panel', () => {
  it('remembers collapse before start per task and login and preserves a manual branch edit', async () => {
    const view = await render()
    const toggle = () => view.get('button[aria-controls]')
    const content = () => view.get<HTMLElement>('#' + toggle().attributes('aria-controls'))
    expect(toggle().attributes('aria-expanded')).toBe('true')
    await view.get('select').setValue('alerts')
    await view.get('input[type=text]').setValue('review/custom')
    await toggle().trigger('click')
    expect(content().element.style.display).toBe('none')
    await toggle().trigger('click')
    expect(view.get('input[type=text]').element).toHaveProperty('value', 'review/custom')
    await toggle().trigger('click')
    await view.setProps({ taskId: 'another', taskKey: 'DEV-214' })
    await flushPromises()
    expect(toggle().attributes('aria-expanded')).toBe('true')
    expect(content().element.style.display).not.toBe('none')
    await view.setProps({ taskId: 'task', taskKey: 'DEV-123' })
    await flushPromises()
    expect(content().element.style.display).toBe('none')
    view.unmount()
    setActivePinia(createPinia())
    const restored = await render()
    expect(restored.get('button[aria-controls]').text()).toBe('Expand')
    restored.unmount()
    setAccessToken(token('alice', 2, 'new-login'))
    const anotherLogin = await render()
    expect(anotherLogin.get('button[aria-controls]').text()).toBe('Collapse')
  })

  it('shows the worker database inventory separately from the timeline and preserves its last report after release', async () => {
    server.run = run
    const db = { repository: 'trade-api', database: 'trade', role: 'shared-role', schemas: ['trade', 'audit'],
      extensions: ['pgcrypto'], workdir: '/workspace/sessions/A/trade-api/build', state: 'ready' as const }
    server.postgres = { state: 'ready', slot: 'A', generation: 33, host: '127.0.0.1', port: 32939, pid: 181,
      observed_at: '2026-12-08T15:19:41Z', projects: [db] }
    server.entries = [entry('runtime/postgres', 4, { kind: 'postgres', turn_id: '' })]
    const view = await render()
    const section = view.get('[aria-label="PostgreSQL"]')
    expect(section.get('summary').text()).toContain('1 database configured · 1 of 1 project verified')
    await section.get('summary').trigger('click')
    expect(section.get('details').element.open).toBe(true)
    expect(section.text()).toContain('127.0.0.1:32939')
    expect(section.text()).toContain('181')
    expect(section.get('time').attributes('datetime')).toBe('2026-12-08T15:19:41Z')
    const project = section.get('tbody tr')
    for (const value of ['trade-api', 'trade', 'shared-role', 'trade, audit', 'pgcrypto', db.workdir]) expect(project.text()).toContain(value)
    expect(view.find('[aria-label="Coder activity timeline"]').exists()).toBe(false)
    await vi.waitFor(() => expect(vi.mocked(api.readCoderTask).mock.lastCall?.[1].after_seq).toBe(4))

    await push({ worker: { state: 'stale', fresh_for_ms: 0 } })
    expect(section.get('summary').text()).toContain('Last reported ready')
    expect(section.get('details').element.open).toBe(true)
    vi.mocked(api.readCoderTask).mockRejectedValueOnce(new Error('Browser offline'))
    await useCoderStore().refresh()
    expect(section.get('summary').text()).toContain('Reconnecting')
    server.worker = { state: 'fresh', fresh_for_ms: 20_000 }
    await useCoderStore().refresh()
    expect(section.get('summary').text()).not.toContain('Last reported ready')
    for (const phase of ['blocked', 'failed']) {
      await push({ run: { ...run, phase } })
      expect(section.get('summary').text()).toContain('Last reported ready')
      expect(section.get('summary').text()).toContain('Coder stopped')
      expect(section.text()).toContain('Last endpoint')
    }
    await push({ run: { ...run, phase: 'paused' } })
    expect(section.get('summary').text()).not.toContain('Last reported ready')
    await push({ run: { ...run, phase: 'completed', slot: '' }, postgres: { ...server.postgres!, state: 'released' } })
    expect(section.get('summary').text()).toContain('Released')
    expect(section.get('tbody').text()).toContain('trade-api')
    expect(section.text()).toContain('Last PID')
    await push({ run: null, entries: [], postgres: undefined })
    expect(view.find('[aria-label="PostgreSQL"]').exists()).toBe(false)
  })

  it('counts shared databases once and reports verification per checkout', async () => {
    server.run = run
    const projects = ['trade-api', 'trade-financial-api', 'trade-ledger'].map(repository => ({
      repository, database: 'trade', role: 'trade', schemas: ['trade'], workdir: '/workspace/sessions/A/' + repository,
      state: 'ready' as const,
    }))
    const report = { state: 'ready' as const, slot: 'A', generation: 1, observed_at: '2026-12-08T14:00:00Z', projects }
    server.postgres = { ...report, state: 'provisioning', projects: projects.map((p, i) => ({ ...p, state: i === 2 ? 'pending' : 'ready' })) }
    const view = await render()
    const section = view.get('[aria-label="PostgreSQL"]')
    expect(section.get('summary').text()).toContain('1 database configured · 2 of 3 projects verified')
    expect(section.findAll('tbody tr').map(row => row.get('th code').text())).toEqual(projects.map(p => p.workdir))
    await push({ postgres: report })
    expect(section.get('summary').text()).toContain('1 database configured · 3 of 3 projects verified')
    await push({ run: { ...run, phase: 'completed', slot: '' }, postgres: { ...report, state: 'released' } })
    expect(section.get('summary').text()).toContain('1 database configured · 3 projects')
  })

  it('displays partial setup and the project error even when the run is paused', async () => {
    server.run = { ...run, phase: 'queued', slot: '' }
    const view = await render()
    const section = view.get('[aria-label="PostgreSQL"]')
    expect(section.text()).toContain('Waiting for a slot')
    await push({ run: { ...run, phase: 'preparing' }, postgres: { state: 'starting', slot: 'A', generation: 1,
      observed_at: '2026-12-08T14:00:00Z' } })
    expect(section.get('summary').text()).toContain('Starting')
    const failed = { repository: 'trade-api', database: 'trade', role: 'trade', schemas: ['trade'],
      extensions: ['missing_ext'], workdir: '/workspace/sessions/A/trade-api', state: 'failed' as const,
      error: 'install extension missing_ext: extension is unavailable' }
    await push({ run: { ...run, phase: 'paused' }, postgres: { ...server.postgres!, state: 'failed',
      error: 'Project trade-api failed to install missing_ext', projects: [failed] } })
    expect(section.get('summary').text()).toContain('Setup failed')
    expect(section.get('[role=alert]').text()).toContain('trade-api failed to install missing_ext')
    expect(section.get('tbody').text()).toContain(failed.error)
    await push({ postgres: { ...server.postgres!, state: 'ready', error: undefined, projects: [] } })
    expect(section.text()).toContain('No project databases configured')
    await push({ run: { ...run, id: 'later-run' }, entries: [], postgres: undefined })
    const freshSection = view.get('[aria-label="PostgreSQL"]')
    expect(freshSection.text()).toContain('No PostgreSQL report yet')
    expect(freshSection.find('table').exists()).toBe(false)
  })

  it('shows the database actually supplied to each shell call even before tool details are expanded', async () => {
    server.run = run
    const base: Partial<CoderEntry> = { kind: 'tool', tool: 'bash', status: 'running' }
    const root = '/workspace/sessions/A'
    const tools = [
      entry('trade', 1, { ...base, details_deferred: true, input: { command: './gradlew build' },
        shell_database: { state: 'selected', database: 'trade', repository: 'trade-api', workdir: root + '/trade-api/src' } }),
      entry('user', 2, { ...base, shell_database: { state: 'selected', database: 'user', repository: 'user-api', workdir: root + '/user-api' } }),
      entry('root', 3, { ...base, input: { command: 'cd trade-api && ./gradlew build' }, shell_database: { state: 'slot_root', workdir: root } }),
      entry('go', 4, { ...base, shell_database: { state: 'unconfigured', workdir: root + '/go' } }),
      entry('outside', 5, { ...base, shell_database: { state: 'outside', workdir: '/tmp' } }),
      entry('unknown', 6, { ...base, status: 'completed', input: { command: './gradlew build', workdir: root + '/trade-api' } }),
      entry('read', 7, { kind: 'tool', tool: 'read', status: 'completed' }),
    ]
    server.entries = tools
    const view = await render()
    const row = (key: string) => view.get('[data-entry="' + key + '"]')
    expect(row('trade').get('button').attributes('aria-expanded')).toBe('false')
    expect(row('trade').get('button').text()).toContain('Database trade')
    expect(row('trade').text()).toContain(root + '/trade-api/src')
    expect(row('user').text()).toContain('Database user')
    expect(row('root').text()).toContain('No database · slot root')
    expect(row('root').text()).not.toContain('Database trade')
    expect(row('go').text()).toContain('No database · no build profile')
    expect(row('outside').text()).toContain('No database · outside the slot')
    expect(row('unknown').text()).toContain('Database selection unreported')
    expect(row('unknown').text()).toContain('requested directory')
    expect(row('read').text()).not.toContain('Database')
    const next = entry('next', 8, { kind: 'tool', tool: 'powershell', status: 'pending' })
    await push({ entries: [next] })
    expect(row('next').text()).toContain('Awaiting database selection')
    await push({ entries: [{ ...next, seq: 9, status: 'running', shell_database: {
      state: 'selected', database: 'dictionary', repository: 'dictionary-api', workdir: root + '/dictionary-api',
    } }] })
    expect(row('next').text()).toContain('Database dictionary')
    expect(api.readCoderEntry).not.toHaveBeenCalled()
  })

  it('temporarily expands a collapsed task for its Coder deep link', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/tasks/:taskSlug', name: 'tasks-card', component: { template: '<div />' } },
    ] })
    await router.push('/tasks/dev-123')
    const view = mount(TaskCoder, { props: { taskId: 'task', taskKey: 'DEV-123' }, global: { plugins: [router] } })
    await flushPromises()
    const toggle = view.get('button[aria-controls]')
    const scroll = vi.fn()
    view.get('#coder').element.scrollIntoView = scroll
    await toggle.trigger('click')
    await router.push('/tasks/dev-214#coder')
    expect(scroll).not.toHaveBeenCalled()
    await router.push('/tasks/dev-123#coder')
    await flushPromises()
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(toggle.attributes('aria-expanded')).toBe('true')
    await router.push('/tasks/dev-123')
    await flushPromises()
    expect(toggle.attributes('aria-expanded')).toBe('false')
  })

  it('keeps live state, a partially answered question and a prompt draft while collapsed', async () => {
    server.run = { ...run, phase: 'waiting' }
    server.entries = [entry('q', 1, { kind: 'question', question_id: 'q', status: 'pending',
      questions: [{ question: 'Which package?', options: [], custom: true }] })]
    const view = await render()
    await view.get('[data-testid=question-custom-0]').setValue('backend')
    await view.get('#coder-prompt-task').setValue('draft')
    const toggle = view.get('button[aria-controls]')
    await toggle.trigger('click')
    expect(view.get('[role=status]').text()).toBe('Waiting for your answer')
    expect(view.get<HTMLElement>('#coder-content-task').element.style.display).toBe('none')
    await push({ entries: [entry('agent', 2, { body: 'Additional context' })] })
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(view.get<HTMLElement>('#coder-content-task').element.style.display).not.toBe('none')
    expect(view.get('[data-entry=agent]').text()).toContain('Additional context')
    expect(view.get('[data-testid=question-custom-0]').element).toHaveProperty('value', 'backend')
    expect(view.get('#coder-prompt-task').element).toHaveProperty('value', 'draft')
  })

  it('uses the task key once for the suggested change and respects other task keys', async () => {
    server.catalog.changes = ['dev-123-add-alerts', 'DEV-123-Fix-Search', 'dev-1234-other', 'legacy']
    server.suggested_change = 'dev-123-add-alerts'
    const view = await render()
    const select = view.get('select')
    const branch = view.get<HTMLInputElement>('input[type=text]')
    expect(select.element.value).toBe('dev-123-add-alerts')
    expect(branch.element.value).toBe('feature/dev-123-add-alerts')
    await select.setValue('DEV-123-Fix-Search')
    expect(branch.element.value).toBe('feature/dev-123-fix-search')
    await select.setValue('dev-1234-other')
    expect(branch.element.value).toBe('feature/dev-123-dev-1234-other')
    await select.setValue('legacy')
    expect(branch.element.value).toBe('feature/dev-123-legacy')
  })

  it('lists all changes, respects an empty selection and keeps a manually edited branch', async () => {
    server.catalog.changes = ['alerts']
    const view = await render()
    const select = view.get('select'), branch = view.get('input[type=text]')
    expect(select.element.value).toBe('')
    expect(view.get('button[type=submit]').attributes('disabled')).toBeDefined()
    const change = 'TEST Trade_requisite'
    await push({ suggested_change: change, catalog: { available: true, changes: ['alerts', change] } })
    expect(select.element.value).toBe(change)
    expect((branch.element as HTMLInputElement).value).toBe('feature/dev-123-test-trade-requisite')
    await branch.setValue('review/rework')
    await select.setValue('alerts')
    await select.setValue(change)
    expect((branch.element as HTMLInputElement).value).toBe('review/rework')
    let finish!: () => void
    vi.mocked(api.submitCoderOperation).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => { server.run = { ...run, phase: 'queued' }; resolve({ run: server.run }) }
    }))
    await view.get('form').trigger('submit')
    await view.get('form').trigger('submit')
    expect(api.submitCoderOperation).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toEqual({
      change_name: change, branch: 'review/rework', operation_id: expect.any(String),
    })
    finish()
    await flushPromises()
    expect(view.text()).toContain('Waiting for a slot')
    expect(view.find('select').exists()).toBe(false)
  })

  it('discovers another tab’s run, shows running commands and upserts partial results in first-seen order', async () => {
    const view = await render()
    const bash = entry('bash', 2, { kind: 'tool', tool: 'bash', status: 'running',
      input: { command: 'go test ./...', workdir: '/workspace/sessions/A/backend/' } })
    const child = entry('read', 3, { parent_id: 'bash', kind: 'tool', tool: 'read', status: 'completed', input: { filePath: '/workspace/sessions/A/backend/main.go' } })
    await push({ run, entries: [entry('say', 1, { body: '**Investigating** alerts' }), bash, child], cursor: 'v2' })
    expect(view.find('select').exists()).toBe(false)
    expect(view.get('[data-entry=say] strong').text()).toBe('Investigating')
    expect(view.get('[data-entry=bash]').text()).toMatch(/go test .\/\.\.\..*backend\//)
    expect(view.get('[data-entry=read]').text()).toContain('backend/main.go')
    await view.get('[data-entry=bash] button').trigger('click')
    await push({ entries: [{ ...bash, seq: 4, output: 'still running' }], cursor: 'v3' })
    expect(view.get('[data-entry=bash]').text()).toContain('still running')
    expect(view.findAll('[data-entry]').map(el => el.attributes('data-entry'))).toEqual(['say', 'bash', 'read'])
    await push({ entries: [{ ...bash, seq: 2 }], cursor: 'v3' })
    expect(view.get('[data-entry=bash]').text()).toContain('still running')
    const pause = view.findAll('button').find(b => b.text() === 'Pause')!
    await pause.trigger('click')
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toMatchObject({ kind: 'pause', run_id: 'run', turn_id: 'turn' })
  })

  it('submits a native multi-item question and shows its answer once after another tab replies', async () => {
    server.run = { ...run, phase: 'waiting' }
    const q = entry('question', 1, { kind: 'question', status: 'pending', question_id: 'q', questions: [
      { question: 'Which package?', options: [{ label: 'Backend' }], custom: false },
      { question: 'What should change?', options: [], custom: true },
    ] })
    server.entries = [q]
    const view = await render()
    await view.get('input[type=radio]').setValue(true)
    await view.get('[data-testid=question-custom-1]').setValue('Use a counter')
    const form = view.get('[data-entry=question] form')
    await form.trigger('submit')
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toMatchObject({
      kind: 'answer', question_id: 'q', answers: [['Backend'], ['Use a counter']], turn_id: 'turn',
    })
    await push({ entries: [{ ...q, seq: 2, status: 'submitted', answers: [['Backend'], ['Use a counter']] },
      entry('input-answer', 3, { kind: 'input', question_id: 'q', answers: [['Backend'], ['Use a counter']] })] })
    await view.get('#coder-prompt-task').setValue('follow-up')
    expect(view.text()).toContain('Answer queued for Kilo')
    expect(view.get('button[type=submit]').attributes('disabled')).toBeDefined()
    await push({ entries: [{ ...q, seq: 4, status: 'answered', answers: [['Backend'], ['Use a counter']] }] })
    expect(view.findAll('form [type=radio]')).toHaveLength(0)
    expect(view.get('[data-entry=question]').text()).toContain('Use a counter')
    expect(view.find('[data-entry=input-answer]').exists()).toBe(false)
  })

  it('loads large captures only on expansion and catches up with a tool that changes during download', async () => {
    server.run = run
    const tool = entry('long', 1, { kind: 'tool', tool: 'bash', status: 'running', details_deferred: true,
      input: { command: 'go test ./...', workdir: 'backend/' } })
    server.entries = [tool]
    let finish!: (value: CoderEntry) => void
    vi.mocked(api.readCoderEntry).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ ...tool, seq: 4, output: 'last output', truncated: true })
    const view = await render()
    const row = view.get('[data-entry=long]')
    expect(row.text()).toContain('go test ./...')
    expect(api.readCoderEntry).not.toHaveBeenCalled()
    await row.get('button').trigger('click')
    expect(api.readCoderEntry).toHaveBeenCalledWith('task', 'run', 'long', {
      actor: 'alice', backend: '/', signal: expect.any(AbortSignal),
    })
    expect(row.text()).toContain('Loading tool details')
    await push({ entries: [{ ...tool, seq: 4, status: 'completed' }] })
    finish({ ...tool, seq: 2, output: 'intermediate output' })
    await flushPromises()
    expect(row.text()).toContain('intermediate output')
    await vi.waitFor(() => expect(row.text()).toContain('last output'))
    expect(row.text()).toContain('Output truncated')
    await row.get('button').trigger('click')
    await push({ entries: [{ ...tool, seq: 5 }] })
    expect(row.find('pre').exists()).toBe(false)
    expect(api.readCoderEntry).toHaveBeenCalledTimes(2)
  })

  it('reuses a lost operation ID and preserves edits made while sending a corrective prompt', async () => {
    server.run = { ...run, phase: 'paused' }
    server.entries = [entry('interrupted-question', 1, { kind: 'question', question_id: 'old', status: 'pending' })]
    const view = await render()
    const box = view.get('#coder-prompt-task')
    await box.setValue('  correct this\n')
    vi.mocked(api.submitCoderOperation).mockRejectedValueOnce(new Error('connection lost'))
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(box.element).toHaveProperty('value', '  correct this\n')
    let finish!: () => void
    vi.mocked(api.submitCoderOperation).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ run }) }))
    await view.get('form').trigger('submit')
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toEqual(vi.mocked(api.submitCoderOperation).mock.calls[1]![1])
    await box.setValue('my next edit')
    finish()
    await flushPromises()
    expect(box.element).toHaveProperty('value', 'my next edit')
  })

  it('resumes from its last applied revision and ignores a late response after switching tasks', async () => {
    server.run = run
    server.entries = [entry('progress', 5, { body: 'Working on the first task' })]
    const view = await render()
    const store = useCoderStore()
    vi.mocked(api.readCoderTask).mockRejectedValueOnce(new Error('offline'))
    await store.refresh()
    expect(view.text()).toContain('Reconnecting')
    server.entries = [entry('progress', 6, { first_seq: 5, body: 'Recovered output' })]
    const retryCall = vi.mocked(api.readCoderTask).mock.calls.length
    await view.get('button.underline').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.readCoderTask).mock.calls[retryCall]?.[1]).toMatchObject({ run_id: 'run', after_seq: 5 })
    expect(view.get('[data-entry=progress]').text()).toContain('Recovered output')
    let late!: (page: CoderSnapshot) => void
    vi.mocked(api.readCoderTask).mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
    const old = store.refresh()
    const former = structuredClone(server)
    server.run = null
    server.entries = []
    server.cursor = 'other-task'
    await view.setProps({ taskId: 'different', taskKey: 'DEV-20' })
    await flushPromises()
    late(former)
    await old
    expect(view.find('[data-entry=progress]').exists()).toBe(false)
    expect(view.get('select').element.value).toBe('')
    expect(store.taskId).toBe('different')
  })

  it('shows a prompt queued in another tab and preserves the previously open turn while reading', async () => {
    server.run = { ...run, phase: 'paused', turn_id: run.id }
    server.entries = [entry('context', 1, { turn_id: run.id, body: 'Reading the earlier diagnosis' })]
    const view = await render()
    const timeline = view.get('[aria-label="Coder activity timeline"]')
    Object.defineProperties(timeline.element, { scrollHeight: { value: 1000 }, clientHeight: { value: 240 } })
    timeline.element.scrollTop = 60
    await timeline.trigger('scroll')
    await push({ entries: [entry('input/correction', 2, { kind: 'input', turn_id: 'correction', body: 'Check the parser' })] })
    expect(view.get('[data-entry=context]').isVisible()).toBe(true)
    expect(view.get('[data-entry="input/correction"]').isVisible()).toBe(true)
    expect(view.text()).toContain('Prompt queued for Kilo')
    await view.get('#coder-prompt-task').setValue('Another prompt')
    expect(view.get('button[type=submit]').attributes('disabled')).toBeDefined()
    expect(timeline.element.scrollTop).toBe(60)
    await push({ run: { ...run, phase: 'preparing', turn_id: 'correction' } })
    expect(view.text()).toContain('Preparing workspace')
  })

  it('releases the published run, keeps the completed task readable and resets without a worker', async () => {
    server.run = { ...run, phase: 'finalizing' }
    server.entries = [entry('result', 1, { body: 'Implemented alerts.' }),
      entry('queued-followup', 2, { kind: 'input', turn_id: 'never-dispatched', body: 'Run another check', status: 'cancelled' })]
    const publication = { id: 'pub', run_id: 'run', task_id: 'task', change_name: 'alerts', verified_at: '2026-11-26T12:00:00Z',
      repositories: [{ role: 'code', name: 'backend', project_url: 'https://gitlab.test/org/backend', branch: 'review/v2', base_sha: sha, commit_sha: sha }] }
    server.publications = [publication]
    const view = await render()
    const store = useCoderStore()
    const header = view.get('[role=status]')
    expect(header.text()).toBe('Finalizing · Releasing slot')
    expect(header.find('[aria-hidden]').exists()).toBe(true)
    expect(view.find('#coder-prompt-task').exists()).toBe(false)
    expect(view.findAll('button').some(b => b.text() === 'Pause')).toBe(false)
    expect(await store.send({ kind: 'prompt', run_id: run.id, body: 'one more change' })).toBe(false)
    const toggle = view.get('button[aria-controls]')
    await toggle.trigger('click')
    await push({ run: { ...run, phase: 'completed' }, worker: { state: 'retired', fresh_for_ms: 0, pool_id: 'retired' } })
    expect(header.text()).toBe('Completed')
    expect(header.find('[aria-hidden]').exists()).toBe(false)
    expect(await store.send({ kind: 'pause', run_id: run.id, turn_id: 'turn' })).toBe(false)
    expect(api.submitCoderOperation).not.toHaveBeenCalled()
    await toggle.trigger('click')
    expect(view.text()).not.toContain('retired worker')
    expect(view.text()).not.toContain('Slot A')
    expect(view.get('[data-entry=result]').text()).toContain('Implemented alerts.')
    const cancelled = view.get('[aria-label="Coder activity timeline"]').findAll('button').find(b => b.text().includes('Cancelled'))!
    await cancelled.trigger('click')
    expect(view.get('[data-entry=queued-followup]').text()).toContain('Run another check')
    expect(view.get('[data-entry=queued-followup]').text()).toContain('Cancelled')
    expect(view.get('a[title]').attributes('href')).toBe('https://gitlab.test/org/backend/-/commit/' + sha)
    vi.mocked(api.readCoderTask).mockRejectedValueOnce(new Error('offline'))
    await store.refresh()
    expect(header.text()).toBe('Completed')
    await view.findAll('button').find(b => b.text() === 'Reset Coder')!.trigger('click')
    const dialog = view.get('[role=alertdialog]')
    expect(dialog.text()).toContain('Reset deletes this Coder conversation')
    expect(dialog.text()).not.toContain('releases its slot')
    await dialog.get('.dlg-btn-danger').trigger('click')
    await flushPromises()
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toMatchObject({ kind: 'reset', run_id: 'run' })
    await push({ run: null, entries: [] })
    expect(view.find('select').exists()).toBe(true)
    expect(view.get('a[title]').attributes('href')).toBe('https://gitlab.test/org/backend/-/commit/' + sha)
    expect(view.get('[aria-label="Coder publications"]').text()).toContain('review/v2')
    expect(useCoderStore().entries).toEqual([])
  })

  it('shows the worker’s original Git error and requires a full reset', async () => {
    server.run = { ...run, phase: 'blocked' }
    const reason = 'Conflict in backend on feature/custom: resolve it manually.'
    server.entries = [entry('failure', 4, { kind: 'error', status: 'blocked', title: reason })]
    const view = await render()
    expect(view.get('[data-entry=failure]').text()).toContain(reason)
    expect(view.get('[role=status]').text()).toBe('Blocked · Reset required')
    expect(view.get('[aria-label="Coder blocker"]').text()).toContain(reason)
    expect(view.find('textarea').exists()).toBe(false)
    expect(view.findAll('button').map(b => b.text())).toContain('Reset Coder')
    await push({ run: { ...run, phase: 'failed' }, entries: [entry('retry', 5, {
      kind: 'error', status: 'failed', title: 'Model retries exhausted. Send a corrective prompt.',
    })] })
    expect(view.get('[data-entry=retry]').text()).toContain('Model retries exhausted. Send a corrective prompt.')
    expect(view.find('textarea').exists()).toBe(true)
  })

  it('keeps a partial Git publication visible after a queued prompt, a stale worker and a disconnect', async () => {
    server.run = { ...run, phase: 'paused', turn_id: run.id }
    server.entries = [entry('first', 1, { turn_id: run.id, body: 'Reviewing repositories' })]
    const view = await render()
    await view.get('#coder-prompt-task').setValue('My unsent correction')
    await push({ entries: [entry('queued', 2, { kind: 'input', turn_id: 'later', body: 'Check the parser' })] })
    expect(view.get('[role=status]').text()).toBe('Prompt queued for Kilo')

    const reason = 'GitLab rejected the push to frontend'
    const progress = 'Verified backend feature/custom ' + sha + '\nCreated local commit in frontend ' + sha
    await push({ run: { ...server.run!, phase: 'blocked' }, worker: { state: 'stale', fresh_for_ms: 0 },
      entries: [entry('failure', 3, { turn_id: run.id, kind: 'error', status: 'blocked', title: reason, body: progress })] })
    const status = view.get('[role=status]')
    const alert = view.get('[aria-label="Coder blocker"]')
    expect(status.text()).toBe('Blocked · Reset required')
    const failedTurn = view.findAll('[aria-label="Coder activity timeline"] > section')
      .find(turn => turn.find('[data-entry=failure]').exists())!
    const toggle = failedTurn.get('button[aria-expanded]')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(failedTurn.get('ol').element.style.display).toBe('none')
    expect(alert.text()).toContain(reason + '\n' + progress)
    expect(view.get('textarea[readonly]').element).toHaveProperty('value', 'My unsent correction')
    expect(view.find('button[type=submit]').exists()).toBe(false)
    expect(view.findAll('button').some(b => b.text() === 'Pause')).toBe(false)

    const store = useCoderStore()
    expect(await store.send({ kind: 'prompt', run_id: run.id, body: 'Try again' })).toBe(false)
    vi.mocked(api.readCoderTask).mockRejectedValueOnce(new Error('Disconnected'))
    await store.refresh()
    expect(status.text()).toBe('Blocked · Reset required')
    expect(alert.isVisible()).toBe(true)
    expect(api.submitCoderOperation).not.toHaveBeenCalled()
    await view.findAll('button').find(b => b.text() === 'Reset Coder')!.trigger('click')
    await view.get('[role=alertdialog] .dlg-btn-danger').trigger('click')
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toMatchObject({ kind: 'reset', run_id: run.id })
  })

  it.each(['blocked', 'retired'])('preserves unsent question answers for copying when Coder is %s', async state => {
    server.run = { ...run, phase: 'waiting' }
    server.entries = [entry('question', 1, { kind: 'question', question_id: 'q', status: 'pending', questions: [
      { question: 'Which package?', options: [{ label: 'Backend' }], custom: false },
      { question: 'Why?', options: [], custom: true },
    ] })]
    const view = await render()
    await view.get('input[type=radio]').setValue(true)
    await view.get('[data-testid=question-custom-1]').setValue('Keep the table name')
    if (state === 'blocked') await push({ run: { ...run, phase: 'blocked' } })
    else await push({ worker: { state: 'retired', fresh_for_ms: 0 } })
    const question = view.get('[data-entry=question]')
    expect(question.text()).toContain('Unsent answer')
    expect(question.text()).toContain('Backend')
    expect(question.text()).toContain('Keep the table name')
    expect(question.find('form').exists()).toBe(false)
    expect(api.submitCoderOperation).not.toHaveBeenCalled()
  })

  it('shows the latest verbatim tool details when an older download finishes late', async () => {
    server.run = run
    const tool = entry('read', 1, { kind: 'tool', tool: 'read', status: 'completed', details_deferred: true })
    server.entries = [tool]
    let finish!: (value: CoderEntry) => void
    vi.mocked(api.readCoderEntry).mockResolvedValueOnce({ ...tool, output: 'old capture' })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const view = await render()
    const row = view.get('[data-entry=read]')
    await row.get('button').trigger('click')
    await flushPromises()
    expect(row.text()).toContain('old capture')
    await push({ entries: [{ ...tool, seq: 2 }] })
    await vi.waitFor(() => expect(api.readCoderEntry).toHaveBeenCalledTimes(2))
    await push({ entries: [{ ...tool, seq: 3, details_deferred: false, input: '[sensitive content omitted]', output: 'some-123\nAuthorization: Bearer example-123' }] })
    expect(row.text()).not.toContain('old capture')
    expect(row.text()).toContain('[sensitive content omitted]')
    expect(row.text()).toContain('some-123\nAuthorization: Bearer example-123')
    finish({ ...tool, seq: 2, output: 'late old capture' })
    await flushPromises()
    expect(row.text()).not.toContain('old capture')
  })

  it('stops the execution spinner at heartbeat expiry and resumes on a fresh worker report', async () => {
    server.run = { ...run, phase: 'publishing' }
    server.entries = [entry('turn', 1, { kind: 'turn', status: 'publishing' })]
    server.worker = { state: 'fresh', pool_id: 'pool', fresh_for_ms: 100 }
    const view = await render()
    const status = view.get('[role=status]')
    expect(status.text()).toBe('Publishing branches')
    expect(status.find('[aria-hidden]').exists()).toBe(true)
    server.worker = { state: 'stale', pool_id: 'pool', fresh_for_ms: 0 }
    await vi.waitFor(() => expect(status.text()).toContain('Waiting for worker'))
    expect(status.find('[aria-hidden]').exists()).toBe(false)
    expect(view.text()).toContain('Last reported publishing')
    vi.mocked(api.readCoderTask).mockRejectedValueOnce(new Error('Browser offline'))
    await useCoderStore().refresh()
    expect(status.text()).toBe('Reconnecting')
    server.worker = { state: 'fresh', pool_id: 'pool', fresh_for_ms: 20_000 }
    await useCoderStore().refresh()
    expect(status.text()).toBe('Publishing branches')
    expect(status.find('[aria-hidden]').exists()).toBe(true)
    expect(view.text()).not.toContain('Last reported publishing')
  })

  it('freezes open tool clocks at heartbeat expiry and on disconnect, then displays the confirmed stop time', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:10Z'))
    const started_at = '2026-11-27T10:00:00Z'
    const tool = entry('shell', 1, { kind: 'tool', tool: 'bash', started_at, status: 'running' })
    server.entries = [tool, entry('model', 2, { kind: 'model', title: 'Model activity', status: 'running' })]
    server.run = run
    server.worker = { state: 'fresh', fresh_for_ms: 3_100 }
    const view = await render()
    const shell = () => view.get('[data-entry=shell]').text()
    expect(shell()).toContain('running · 10s')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(shell()).toContain('running · 12s')
    server.worker = { state: 'stale', fresh_for_ms: 0 }
    await vi.advanceTimersByTimeAsync(1_200)
    expect(shell()).toContain('Last reported running')
    expect(view.get('[data-entry=model]').text()).toContain('Last reported running')
    const frozen = shell()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(shell()).toBe(frozen)

    const store = useCoderStore()
    server.worker = { state: 'fresh', fresh_for_ms: 20_000 }
    await store.refresh()
    expect(shell()).toContain('running · 18s')
    expect(shell()).not.toContain('Last reported')
    vi.mocked(api.readCoderTask).mockRejectedValueOnce(new Error('Disconnected'))
    await store.refresh()
    // Keep the automatic reconnect read in flight.
    vi.mocked(api.readCoderTask).mockImplementationOnce(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(shell()).toContain('Last reported running · 18s')

    server.run = { ...run, phase: 'blocked' }
    server.entries = [{ ...tool, seq: 3, status: 'interrupted', finished_at: '2026-11-27T10:00:17Z' }]
    await store.refresh()
    expect(shell()).toContain('interrupted · 17s')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(shell()).toContain('interrupted · 17s')
  })

  it('shows the last reported status when a card first opens offline without inventing elapsed time', async () => {
    server.run = run
    server.worker = { state: 'stale', fresh_for_ms: 0 }
    server.entries = [entry('shell', 1, { kind: 'tool', tool: 'bash', started_at: '2026-11-26T10:00:00Z', status: 'running' })]
    const view = await render()
    expect(view.get('[data-entry=shell]').text()).toContain('Last reported running')
    expect(view.get('[data-entry=shell]').text()).not.toMatch(/running · \d+s/)
  })

  it('confirms manual cleanup only for the authorized retired pool and the displayed run', async () => {
    server.run = { ...run, phase: 'resetting' }
    const retired = { state: 'retired' as const, pool_id: 'old-pool', fresh_for_ms: 0 }
    server.worker = retired
    const view = await render()
    const confirm = () => view.findAll('button').find(b => b.text() === 'Confirm manual cleanup')
    expect(view.text()).toContain('Waiting for manual cleanup')
    expect(confirm()).toBeUndefined()
    expect(await useCoderStore().send({ kind: 'confirm_cleanup', run_id: run.id, pool_id: 'old-pool' })).toBe(false)
    await push({ worker: { ...retired, can_confirm_cleanup: true } })
    await confirm()!.trigger('click')
    const dialog = view.get('[role=alertdialog]')
    expect(dialog.text()).toContain('child processes have stopped')
    expect(dialog.text()).toContain('local checkout and private state')
    expect(dialog.text()).toContain('old-pool')
    await dialog.get('.dlg-btn-danger').trigger('click')
    expect(api.submitCoderOperation).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.submitCoderOperation).mock.calls[0]![1]).toMatchObject({
      kind: 'confirm_cleanup', run_id: run.id, pool_id: 'old-pool',
    })
  })

  it('keeps a rejected prompt available to copy if the pool retires before submit', async () => {
    server.run = { ...run, phase: 'paused' }
    const view = await render()
    await view.get('textarea').setValue('Please keep the new test case')
    vi.mocked(api.submitCoderOperation).mockImplementationOnce(async () => {
      server.worker = { state: 'retired', fresh_for_ms: 0, pool_id: 'pool' }
      throw { isAxiosError: true, response: { status: 409, data: { error: 'The worker pool retired. Reset Coder.' } } }
    })
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(view.text()).toContain('Unsent message')
    expect(view.get('textarea').element.value).toBe('Please keep the new test case')
    expect(view.get('textarea').attributes('readonly')).toBeDefined()
    expect(view.find('button[type=submit]').exists()).toBe(false)
  })

  it.each(['actor', 'backend'])('discards a draft, pending Reset, and old replies after the %s changes', async changed => {
    const endpoint = vi.spyOn(backend, 'resolveApiBaseUrl').mockReturnValue('https://first.test')
    server.run = { ...run, phase: 'paused' }
    const view = await render()
    const store = useCoderStore()
    const form = view.get('form')
    await view.get('textarea').setValue('private draft for the first account')
    await view.findAll('button').find(b => b.text() === 'Reset Coder')!.trigger('click')
    expect(view.find('[role=alertdialog]').exists()).toBe(true)
    await vi.waitFor(() => expect(waiting).toBeTypeOf('function'))
    const late = waiting!
    if (changed === 'actor') setAccessToken(token('bob'))
    else endpoint.mockReturnValue('https://second.test')
    // A suspended tab may wake and submit before its storage event is delivered.
    await view.get('[role=alertdialog] .dlg-btn-danger').trigger('click')
    await form.trigger('submit')
    expect(api.submitCoderOperation).not.toHaveBeenCalled()
    expect(view.find('[role=alertdialog]').exists()).toBe(false)
    expect(view.find('textarea').exists()).toBe(false)
    late({ ...structuredClone(server), entries: [entry('old', 7, { body: 'old session output' })] })
    await flushPromises()
    expect(store.run).toBeNull()
    await view.findAll('button').find(b => b.text() === 'Reopen Coder')!.trigger('click')
    await flushPromises()
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('')
    expect(view.text()).not.toContain('old session output')
    const readSession = vi.mocked(api.readCoderTask).mock.lastCall![2]
    expect(readSession).toMatchObject({
      actor: changed === 'actor' ? 'bob' : 'alice', backend: changed === 'backend' ? 'https://second.test' : 'https://first.test',
    })
  })

  it('keeps the draft on same-account token rotation and clears it on a cross-tab account change', async () => {
    server.run = { ...run, phase: 'paused' }
    const view = await render()
    await view.get('textarea').setValue('keep on rotation')
    setAccessToken(token('alice', 2))
    window.dispatchEvent(new Event('storage'))
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('keep on rotation')
    setAccessToken(token('bob'))
    window.dispatchEvent(new Event('storage'))
    await flushPromises()
    expect(view.find('textarea').exists()).toBe(false)
    expect(useCoderStore().run).toBeNull()
  })
})
