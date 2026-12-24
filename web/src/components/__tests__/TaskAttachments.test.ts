import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TaskAttachments from '@/components/tasks/TaskAttachments.vue'
import { tasksDownloadAttachments, tasksListAttachments, tasksUploadAttachments } from '@/services/http/tasksApi'

vi.mock('@/services/http/tasksApi', () => ({
  tasksListAttachments: vi.fn(),
  tasksUploadAttachment: vi.fn(),
  tasksUploadAttachments: vi.fn(),
  tasksDeleteAttachment: vi.fn(),
  tasksDownloadAttachment: vi.fn(),
  tasksDownloadAttachments: vi.fn(),
}))

vi.mock('@/services/http/client', () => ({
  createAuthenticatedClient: vi.fn(() => ({
    get: vi.fn(),
  })),
}))

describe('TaskAttachments', () => {
  const props = { taskId: 'task-1', taskKey: 'DEV-42' }
  const attachment = {
    id: 'att-1',
    task_id: props.taskId,
    file_name: 'notes.txt',
    file_size: 3,
    mime_type: 'text/plain',
    uploaded_by: 'user-1',
    created_at: '2026-03-11T00:00:00Z',
  }
  const downloadButton = '[data-testid="task-attachments-download"]'

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(tasksListAttachments).mockResolvedValue([])
  })

  it('disables the archive download when the task has no attachments', async () => {
    const wrapper = mount(TaskAttachments, { props })
    await flushPromises()
    const button = wrapper.get(downloadButton)
    expect(button.text()).toBe('Download attachments')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(tasksDownloadAttachments).not.toHaveBeenCalled()
  })

  it('requests a single archive and blocks repeated clicks while downloading', async () => {
    vi.mocked(tasksListAttachments).mockResolvedValue([attachment, { ...attachment, id: 'att-2' }])
    let finish!: () => void
    vi.mocked(tasksDownloadAttachments).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const wrapper = mount(TaskAttachments, { props })
    await flushPromises()
    const button = wrapper.get(downloadButton)
    await button.trigger('click')
    expect(button.attributes('disabled')).toBeDefined()
    expect(button.text()).toBe('Downloading…')
    await button.trigger('click')
    expect(tasksDownloadAttachments).toHaveBeenCalledTimes(1)
    expect(tasksDownloadAttachments).toHaveBeenCalledWith('task-1', 'DEV-42')
    finish()
    await flushPromises()
    expect(button.attributes('disabled')).toBeUndefined()
  })

  it('allows retry after a failed download, including for a single attachment', async () => {
    vi.mocked(tasksListAttachments).mockResolvedValue([attachment])
    vi.mocked(tasksDownloadAttachments).mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce()
    const wrapper = mount(TaskAttachments, { props })
    await flushPromises()
    const button = wrapper.get(downloadButton)
    await button.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Failed to download attachments')
    await button.trigger('click')
    await flushPromises()
    expect(tasksDownloadAttachments).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('Failed to download attachments')
  })

  it('uploads files dropped on the attachment area', async () => {
    const file = new File(['png'], 'photo.png', { type: 'image/png' })
    vi.mocked(tasksUploadAttachments).mockResolvedValue({
      attachments: [{
        ...attachment,
        file_name: 'photo.png',
        mime_type: 'image/png',
      }],
      errors: [],
    })

    const wrapper = mount(TaskAttachments, { props })
    await wrapper.vm.$nextTick()

    await wrapper.get('[data-testid="task-attachments-dropzone"]').trigger('drop', {
      dataTransfer: {
        files: [file],
        types: ['Files'],
      },
    })
    await wrapper.vm.$nextTick()

    expect(tasksUploadAttachments).toHaveBeenCalledWith('task-1', [file])
    expect(wrapper.text()).toContain('photo.png')
    expect(wrapper.get(downloadButton).attributes('disabled')).toBeUndefined()
  })

  it('ignores drops that are not file drags', async () => {
    const file = new File(['txt'], 'notes.txt', { type: 'text/plain' })
    const wrapper = mount(TaskAttachments, { props })
    await wrapper.vm.$nextTick()

    await wrapper.get('[data-testid="task-attachments-dropzone"]').trigger('drop', {
      dataTransfer: {
        files: [file],
        types: ['text/plain'],
      },
    })

    expect(tasksUploadAttachments).not.toHaveBeenCalled()
  })
})
