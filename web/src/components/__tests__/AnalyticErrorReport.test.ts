import { Blob as NodeBlob } from 'node:buffer'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import AnalyticErrorReport from '../tasks/AnalyticErrorReport.vue'
import { apiGetAnalyticReport } from '@/services/http/analyticsApi'

vi.mock('@/services/http/analyticsApi', () => ({ apiGetAnalyticReport: vi.fn() }))
vi.mock('@/stores/chat', () => ({ useChatStore: () => ({ showToast: vi.fn() }) }))
const body = '<b>raw output</b>\n' + 'x'.repeat(64 * 1024) + 'last stderr'
const file = new NodeBlob([body]) as unknown as Blob
const props = { session: 'analysis', entry: 'incident', report: { preview: '<script>untrusted</script>', sha256: 'digest', size: file.size } }
beforeEach(() => { vi.clearAllMocks() })

it('loads the full report on demand, pages plain text, copies and downloads the complete blob', async () => {
  vi.mocked(apiGetAnalyticReport).mockResolvedValue(file)
  const writeText = vi.fn()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const w = mount(AnalyticErrorReport, { props })
  expect(apiGetAnalyticReport).not.toHaveBeenCalled()
  expect(w.find('script').exists()).toBe(false)
  const button = (label: string) => w.findAll('button').find(b => b.text() === label)!
  await button('View full report').trigger('click')
  await vi.waitFor(() => expect(w.text()).toContain('Page 1 of 3'))
  expect(w.find('pre').text()).toContain('<b>raw output</b>')
  expect(w.find('pre').text().length).toBeLessThanOrEqual(32 * 1024)
  await button('Copy report').trigger('click')
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(body))
  await vi.waitFor(() => expect(button('Download full report').attributes('disabled')).toBeUndefined())
  const create = vi.fn(() => 'blob:test')
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  await button('Download full report').trigger('click')
  expect(create).toHaveBeenCalledWith(file)
  expect(click).toHaveBeenCalledOnce()
  expect(apiGetAnalyticReport).toHaveBeenCalledOnce()
  click.mockRestore()
  w.unmount()
})

it('keeps a multi-byte character crossing the page boundary intact', async () => {
  const start = 'x'.repeat(32 * 1024 - 1) + '界'
  const bytes = new NodeBlob([start + 'next page']) as unknown as Blob
  vi.mocked(apiGetAnalyticReport).mockResolvedValue(bytes)
  const w = mount(AnalyticErrorReport, { props: { ...props, report: { ...props.report, size: bytes.size } } })
  await w.get('button').trigger('click')
  await vi.waitFor(() => expect(w.find('pre').text()).toBe(start))
  await w.findAll('button').find(b => b.text() === 'Next page')!.trigger('click')
  await vi.waitFor(() => expect(w.find('pre').text()).toBe('next page'))
  w.unmount()
})

it('discards a previous entry’s pending download when the task changes', async () => {
  let resolve!: (value: Blob) => void
  vi.mocked(apiGetAnalyticReport).mockReturnValue(new Promise(r => { resolve = r }))
  const w = mount(AnalyticErrorReport, { props })
  await w.get('button').trigger('click')
  await w.setProps({ entry: 'new' })
  resolve(file)
  await flushPromises()
  expect(w.find('pre').text()).toBe(props.report.preview)
  expect(w.text()).not.toContain('Page 1')
  w.unmount()
})
