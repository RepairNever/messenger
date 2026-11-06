import axios, { AxiosError } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_REQUEST_TIMEOUT_MS } from '@/services/http/timeouts'

describe('createAuthenticatedClient', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    vi.resetModules()
    const tokenStorage = await import('@/services/storage/tokenStorage')
    tokenStorage.clearAccessToken()
    tokenStorage.clearRefreshToken()
  })

  it('refreshes access token on 401 and retries request once', async () => {
    const tokenStorage = await import('@/services/storage/tokenStorage')
    tokenStorage.setAccessToken('expired-token')
    tokenStorage.setRefreshToken('refresh-token-1')

    const { createAuthenticatedClient } = await import('@/services/http/client')
    const http = createAuthenticatedClient()

    const authHeaders: string[] = []
    let attempt = 0
    http.defaults.adapter = vi.fn(async (config) => {
      attempt += 1
      authHeaders.push(String((config.headers as Record<string, unknown> | undefined)?.Authorization ?? ''))
      if (attempt === 1) {
        throw new AxiosError(
          'Unauthorized',
          'ERR_BAD_REQUEST',
          config,
          undefined,
          {
            data: { error: 'unauthorized' },
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            config,
          },
        )
      }
      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    })

    vi.spyOn(axios, 'post').mockResolvedValue({
      data: {
        access_token: 'fresh-token',
        refresh_token: 'refresh-token-2',
        expires_in_sec: 3600,
      },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {} as any,
    })

    const response = await http.get('/api/messages')

    expect(response.data).toEqual({ ok: true })
    expect(axios.post).toHaveBeenCalledTimes(1)
    expect(axios.post).toHaveBeenCalledWith(
      '/api/auth/refresh',
      { refresh_token: 'refresh-token-1' },
      expect.objectContaining({ timeout: AUTH_REQUEST_TIMEOUT_MS }),
    )
    expect(authHeaders).toEqual(['Bearer expired-token', 'Bearer fresh-token'])
    expect(tokenStorage.getAccessToken()).toBe('fresh-token')
    expect(tokenStorage.getRefreshToken()).toBe('refresh-token-2')
  })

  it.each(['actor', 'backend', 'same account'])('binds an analytics POST across a delayed 401 and a %s change', async change => {
    const tokens = await import('@/services/storage/tokenStorage')
    const endpoints = await import('@/services/runtime/backendEndpoint')
    const endpoint = vi.spyOn(endpoints, 'resolveApiBaseUrl').mockReturnValue('https://first.fixture.invalid')
    const { createAuthenticatedClient, bindRequestSession } = await import('@/services/http/client')
    const token = (actor: string, version: number) => 'header.' + btoa(JSON.stringify({ sub: actor, version })) + '.sig'
    tokens.setAccessToken(token('A', 1))
    tokens.setRefreshToken('refresh-A')
    const client = createAuthenticatedClient()
    let dispatched!: () => void, finish!: () => void
    const initial = new Promise<void>(resolve => { dispatched = resolve })
    const delayed = new Promise<void>(resolve => { finish = resolve })
    const attempts: { backend: string | undefined; auth: string; body: unknown }[] = []
    client.defaults.adapter = async config => {
      attempts.push({ backend: config.baseURL, auth: String(config.headers.Authorization), body: config.data })
      if (attempts.length === 1) {
        dispatched()
        await delayed
        throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined,
          { data: {}, status: 401, statusText: 'Unauthorized', headers: {}, config })
      }
      return { status: 202, statusText: 'Accepted', headers: {}, data: {}, config }
    }
    const refresh = vi.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: token('A', 2), refresh_token: 'rotated-A' } })
    const request = { kind: 'stop', task_id: 'task', analysis_id: 'analysis', operation_id: 'original' }
    const post = client.post('/api/admin/openspec-analytics/actions', request, bindRequestSession({
      actor: 'A', backend: endpoint(), signal: new AbortController().signal,
    }))
    await initial
    if (change === 'actor') tokens.setAccessToken(token('B', 1))
    if (change === 'backend') endpoint.mockReturnValue('https://second.fixture.invalid')
    finish()
    if (change === 'same account') {
      await post
      expect(attempts.map(a => a.auth)).toEqual(['Bearer ' + token('A', 1), 'Bearer ' + token('A', 2)])
      expect(attempts[1]?.body).toBe(attempts[0]?.body)
      expect(refresh).toHaveBeenCalledTimes(1)
    } else {
      await expect(post).rejects.toThrow()
      expect(attempts).toHaveLength(1)
      expect(attempts[0]).toMatchObject({ backend: 'https://first.fixture.invalid', auth: 'Bearer ' + token('A', 1) })
      expect(refresh).not.toHaveBeenCalled()
    }
  })

  it.each(['other actor', 'other backend', 'same account'])('preserves a newer session after a delayed refresh response for %s', async change => {
    const tokens = await import('@/services/storage/tokenStorage')
    const endpoints = await import('@/services/runtime/backendEndpoint')
    const endpoint = vi.spyOn(endpoints, 'resolveApiBaseUrl').mockReturnValue('https://first.fixture.invalid')
    const { createAuthenticatedClient, bindRequestSession } = await import('@/services/http/client')
    const jwt = (sub: string, version: number) => 'header.' + btoa(JSON.stringify({ sub, version })) + '.sig'
    tokens.setAccessToken(jwt('A', 1))
    tokens.setRefreshToken('old-A')
    let refreshing!: () => void, respond!: () => void
    const started = new Promise<void>(resolve => { refreshing = resolve })
    const delayed = new Promise<void>(resolve => { respond = resolve })
    vi.spyOn(axios, 'post').mockImplementation(async () => {
      refreshing()
      await delayed
      return { data: { access_token: jwt('A', 2), refresh_token: 'late-A' } }
    })
    const client = createAuthenticatedClient()
    const calls: string[] = []
    client.defaults.adapter = async config => {
      calls.push(String(config.headers.Authorization))
      if (calls.length === 1) throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined,
        { data: {}, status: 401, statusText: 'Unauthorized', headers: {}, config })
      return { status: 202, statusText: 'Accepted', headers: {}, data: {}, config }
    }
    const post = client.post('/api/admin/openspec-analytics/actions', { kind: 'reset', operation_id: 'original' },
      bindRequestSession({ actor: 'A', backend: endpoint(), signal: new AbortController().signal }))
    await started
    if (change === 'other backend') endpoint.mockReturnValue('https://second.fixture.invalid')
    const newer = jwt(change === 'other actor' ? 'B' : 'A', 3)
    tokens.setAccessToken(newer)
    tokens.setRefreshToken('current-session')
    respond()
    if (change === 'same account') {
      await post
      expect(calls).toEqual(['Bearer ' + jwt('A', 1), 'Bearer ' + newer])
    } else {
      await expect(post).rejects.toThrow()
      expect(calls).toEqual(['Bearer ' + jwt('A', 1)])
    }
    expect(tokens.getAccessToken()).toBe(newer)
    expect(tokens.getRefreshToken()).toBe('current-session')
  })

  it('dispatches auth-expired event when refresh cannot recover 401', async () => {
    const tokenStorage = await import('@/services/storage/tokenStorage')
    tokenStorage.setAccessToken('expired-token')
    tokenStorage.setRefreshToken('expired-refresh-token')

    const { createAuthenticatedClient, AUTH_EXPIRED_EVENT } = await import('@/services/http/client')
    const http = createAuthenticatedClient()

    http.defaults.adapter = vi.fn(async (config) => {
      throw new AxiosError(
        'Unauthorized',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          data: { error: 'unauthorized' },
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          config,
        },
      )
    })

    const authExpiredListener = vi.fn()
    globalThis.addEventListener(AUTH_EXPIRED_EVENT, authExpiredListener as EventListener)

    vi.spyOn(axios, 'post').mockRejectedValue(new AxiosError(
      'Unauthorized',
      'ERR_BAD_REQUEST',
      undefined,
      undefined,
      {
        data: { error: 'unauthorized' },
        status: 401,
        statusText: 'Unauthorized',
        headers: {},
        config: {} as any,
      },
    ))

    await expect(http.get('/api/tasks')).rejects.toBeInstanceOf(AxiosError)

    expect(authExpiredListener).toHaveBeenCalledTimes(1)
    expect(tokenStorage.getAccessToken()).toBeNull()
    expect(tokenStorage.getRefreshToken()).toBeNull()

    globalThis.removeEventListener(AUTH_EXPIRED_EVENT, authExpiredListener as EventListener)
  })

  it('retries refresh with the newer shared refresh token instead of clearing auth', async () => {
    const tokenStorage = await import('@/services/storage/tokenStorage')
    tokenStorage.setAccessToken('expired-token')
    tokenStorage.setRefreshToken('refresh-token-1')

    const { createAuthenticatedClient } = await import('@/services/http/client')
    const http = createAuthenticatedClient()

    let attempt = 0
    http.defaults.adapter = vi.fn(async (config) => {
      attempt += 1
      if (attempt === 1) {
        throw new AxiosError(
          'Unauthorized',
          'ERR_BAD_REQUEST',
          config,
          undefined,
          {
            data: { error: 'unauthorized' },
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            config,
          },
        )
      }

      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    })

    vi.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
      const refreshToken = (body as { refresh_token: string }).refresh_token
      if (refreshToken === 'refresh-token-1') {
        tokenStorage.setRefreshToken('refresh-token-2')
        throw new AxiosError(
          'Unauthorized',
          'ERR_BAD_REQUEST',
          undefined,
          undefined,
          {
            data: { error: 'unauthorized' },
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            config: {} as any,
          },
        )
      }

      expect(refreshToken).toBe('refresh-token-2')
      return {
        data: {
          access_token: 'fresh-token-2',
          refresh_token: 'refresh-token-3',
          expires_in_sec: 3600,
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {} as any,
      }
    })

    const response = await http.get('/api/messages')

    expect(response.data).toEqual({ ok: true })
    expect(axios.post).toHaveBeenCalledTimes(2)
    expect(tokenStorage.getAccessToken()).toBe('fresh-token-2')
    expect(tokenStorage.getRefreshToken()).toBe('refresh-token-3')
  })
})
