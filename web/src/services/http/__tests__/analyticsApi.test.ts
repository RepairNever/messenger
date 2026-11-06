import { beforeEach, expect, it, vi } from 'vitest'
import { AxiosError } from 'axios'
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }))
vi.mock('@/services/http/client', () => ({ createAuthenticatedClient: () => http }))
import * as api from '../analyticsApi'
beforeEach(() => vi.resetAllMocks())
it('uses interactive routes and preserves exact prompts, revisions, and receipt IDs', async () => {
  http.get.mockResolvedValueOnce({ data: { openspec_analytics: true, analytics_api_version: 1 } })
  expect((await api.apiGetFeatures()).openspec_analytics).toBe(true)
  const session = { id: 's', revision: '9007199254740993' }
  http.get.mockResolvedValueOnce({ data: { session } })
  expect(await api.apiGetTaskAnalysis('task')).toEqual(session)
  http.post.mockResolvedValueOnce({ data: { session } })
  expect(await api.apiStartAnalysis('task', 'op')).toEqual(session)
  expect(http.post).toHaveBeenLastCalledWith('/api/tasks/task/analytics', { client_operation_id: 'op' })
  http.get.mockResolvedValueOnce({ data: { session, pending_questions: [], result: null } })
  await api.apiGetAnalysis('s')
  http.get.mockResolvedValueOnce({ data: { entries: [], next_seq: '9007199254740993', has_more: false } })
  expect((await api.apiGetAnalysisEntries('s', '9007199254740992')).next_seq).toBe('9007199254740993')
  expect(http.get).toHaveBeenLastCalledWith('/api/analytics/sessions/s/entries', {
    params: { after_seq: '9007199254740992', limit: 100 },
  })
  const request = {
    client_operation_id: 'op',
    kind: 'message' as const,
    body: '  /opsx-propose improve-retries\nλ  ',
  }
  http.post.mockResolvedValueOnce({ data: { input: {}, entry: {} } })
  await api.apiSubmitAnalysisInput('s', request)
  expect(http.post).toHaveBeenLastCalledWith('/api/analytics/sessions/s/inputs', request)
})
it('retains conflict question and feature-disabled codes', async () => {
  for (const status of [409, 403]) {
    const details = {
      error: 'Changed',
      code: status === 409 ? 'question_conflict' : 'feature_disabled',
      question: { revision: '3' },
    }
    http.post.mockRejectedValueOnce(
      new AxiosError('failed', undefined, undefined, undefined, { status, data: details } as never),
    )
    await expect(
      api.apiSubmitAnalysisInput('s', { client_operation_id: 'op', kind: 'cancel', body: '' }),
    ).rejects.toMatchObject({ status, code: details.code, question: details.question })
  }
})

it('sends reset for the exact session and accepts a pending response', async () => {
  const receipt = { session_id: 'old', status: 'pending' }
  http.delete.mockResolvedValueOnce({ data: receipt })
  expect(await api.apiResetAnalysis('a/b', 'old')).toEqual(receipt)
  expect(http.delete).toHaveBeenCalledWith('/api/tasks/a%2Fb/analytics', { data: { expected_session_id: 'old' } })
})
