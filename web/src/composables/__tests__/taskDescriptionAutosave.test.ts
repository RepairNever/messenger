import { describe, expect, it, vi } from 'vitest'
import { createTaskDescriptionAutosave } from '../taskDescriptionAutosave'
import { TasksApiConflictError } from '@/services/http/tasksApi'

describe('task description autosave', () => {
  it('keeps the acknowledged merged edit when an older save finishes last', async () => {
    let stored = 'original'
    const history: string[] = []
    function write(markdown: string | null, base: string) {
      if (stored === markdown) return
      if (base !== stored) throw new TasksApiConflictError('conflict', 409, { latest_description: stored })
      stored = markdown ?? ''
      history.push(stored)
    }
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    const first = createTaskDescriptionAutosave(stored, async (markdown, base) => {
      await delayed
      write(markdown, base)
    })
    const second = createTaskDescriptionAutosave(stored, async (markdown, base) => write(markdown, base))
    first.edit('first edit')
    const pending = first.flush()
    second.display('first edit')
    second.edit('first edit plus second edit')
    first.display(second.state.markdown)
    await second.flush()
    release()
    await pending
    first.close()
    second.close()
    expect(history).toEqual(['first edit plus second edit'])
    expect(first.state.dirty).toBe(false)
    expect(first.state.conflict).toBeNull()
  })

  it('flushes an undo made during a request even when the editor closes', async () => {
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    const save = vi.fn(async (_markdown: string | null, _base: string) => {})
    save.mockReturnValueOnce(delayed)
    const draft = createTaskDescriptionAutosave('* item', save)
    draft.edit('- edited')
    const pending = draft.flush()
    draft.edit('* item')
    draft.close()
    release()
    await pending
    expect(save.mock.calls).toEqual([['- edited', '* item'], ['* item', '- edited']])
  })

  it('reconciles an undo when the first save committed but its response was lost', async () => {
    const save = vi.fn(async (_markdown: string | null, _base: string) => {})
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockRejectedValueOnce(new TasksApiConflictError('conflict', 409, { latest_description: 'edited' }))
    const draft = createTaskDescriptionAutosave('original', save)
    draft.edit('edited')
    await draft.flush()
    draft.edit('original')
    await draft.flush()
    await vi.waitFor(() => expect(draft.state.dirty).toBe(false))
    expect(save.mock.calls).toEqual([['edited', 'original'], ['original', 'original'], ['original', 'edited']])
    draft.close()
  })
})
