import { AxiosError } from 'axios'
import { expect, it, vi } from 'vitest'
import { adminGetAnalytics, adminOperateAnalytics } from '../adminApi'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../client', async importOriginal => ({
  ...await importOriginal<typeof import('../client')>(),
  createAuthenticatedClient: () => http,
}))

it('bounds status reads and uncertain action submissions using the authenticated transport', async () => {
  const request = { kind: 'stop' as const, task_id: 'task', analysis_id: 'analysis', operation_id: 'operation' }
  const timeout = new AxiosError('timed out', 'ECONNABORTED')
  http.get.mockRejectedValue(timeout)
  http.post.mockRejectedValue(timeout)
  await expect(adminGetAnalytics()).rejects.toMatchObject({ status: 0 })
  const session = { actor: 'admin', backend: '/', signal: new AbortController().signal }
  await expect(adminOperateAnalytics(request, session)).rejects.toMatchObject({ status: 0 })
  expect(http.get).toHaveBeenCalledWith('/api/admin/openspec-analytics', { timeout: 10_000 })
  expect(http.post).toHaveBeenCalledWith('/api/admin/openspec-analytics/actions', request, { timeout: 10_000, signal: session.signal, isCurrentSession: expect.any(Function) })
})
