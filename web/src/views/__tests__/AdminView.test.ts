import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createRouter, createMemoryHistory } from 'vue-router'
import { createPinia, setActivePinia } from 'pinia'
import appRouter from '@/router'
import AdminView from '@/views/AdminView.vue'
import { useAuthStore } from '@/stores/auth'
import { AdminApiError } from '@/services/http/adminApi'
import { useAnalyticsStore } from '@/stores/analytics'
import * as analyticsApi from '@/services/http/analyticsApi'
import { useChatStore } from '@/stores/chat'
import { useWsStore } from '@/stores/ws'

const adminApiMocks = vi.hoisted(() => ({
  adminListUsers: vi.fn(),
  adminCreateUser: vi.fn(),
  adminBlockUser: vi.fn(),
  adminUnblockUser: vi.fn(),
  adminListChannels: vi.fn(),
  adminCreateChannel: vi.fn(),
  adminRenameChannel: vi.fn(),
  adminDeleteChannel: vi.fn(),
  adminGetLogs: vi.fn(),
  adminGetAnalytics: vi.fn(),
  adminGetCleanupPolicy: vi.fn(),
  adminClearUnnecessaryData: vi.fn(),
}))

vi.mock('@/services/http/adminApi', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/http/adminApi')>(),
  adminListUsers: adminApiMocks.adminListUsers,
  adminCreateUser: adminApiMocks.adminCreateUser,
  adminBlockUser: adminApiMocks.adminBlockUser,
  adminUnblockUser: adminApiMocks.adminUnblockUser,
  adminListChannels: adminApiMocks.adminListChannels,
  adminCreateChannel: adminApiMocks.adminCreateChannel,
  adminRenameChannel: adminApiMocks.adminRenameChannel,
  adminDeleteChannel: adminApiMocks.adminDeleteChannel,
  adminGetLogs: adminApiMocks.adminGetLogs,
  adminGetAnalytics: adminApiMocks.adminGetAnalytics,
  adminGetCleanupPolicy: adminApiMocks.adminGetCleanupPolicy,
  adminClearUnnecessaryData: adminApiMocks.adminClearUnnecessaryData,
}))

vi.mock('@/components/AppSidebar.vue', () => ({
  default: {
    template: '<aside data-testid="sidebar" />',
  },
}))

vi.mock('@/components/ResizableSidebar.vue', () => ({
  default: {
    template: '<div data-testid="resizable-sidebar"><slot /></div>',
  },
}))

async function flushAll() {
  await Promise.resolve()
  await nextTick()
}

describe('AdminView', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    adminApiMocks.adminListUsers.mockResolvedValue([])
    adminApiMocks.adminListChannels.mockResolvedValue([])
    adminApiMocks.adminGetLogs.mockResolvedValue([])
  })

  it.each(['admin', 'owner', 'member', 'bot'])('allows only admins and owners to open Maintenance when analytics is disabled (%s)', async role => {
    const auth = useAuthStore()
    auth.sessionRole = role
    const feature = vi.spyOn(analyticsApi, 'apiGetFeatures').mockResolvedValue({ openspec_analytics: false, analytics_api_version: 1 })
    adminApiMocks.adminGetCleanupPolicy.mockResolvedValue({ workspace_event_retention_hours: 72, bootstrap_session_ttl: '5m0s', push_subscription_inactivity_days: 30 })
    const wrapper = mount(AdminView)
    const button = (name: string) => wrapper.findAll('button').find(b => b.text() === name)
    try {
      await flushPromises()
      const permitted = role === 'admin' || role === 'owner'
      expect(Boolean(button('Maintenance'))).toBe(permitted)
      expect(adminApiMocks.adminGetCleanupPolicy).not.toHaveBeenCalled()
      if (permitted) {
        await button('Maintenance')!.trigger('click')
        await flushPromises()
        expect(adminApiMocks.adminGetCleanupPolicy).toHaveBeenCalledTimes(1)
        expect(button('Clear unnecessary data')).toBeDefined()
        auth.sessionRole = 'member'
        await nextTick()
        expect(button('Clear unnecessary data')).toBeUndefined()
        expect(wrapper.find('h2').text()).toBe('Users')
      }
      expect(adminApiMocks.adminClearUnnecessaryData).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
      feature.mockRestore()
    }
  })

  it('keeps an in-flight cleanup across tab changes and reports its committed counts', async () => {
    useAuthStore().sessionRole = 'admin'
    const feature = vi.spyOn(analyticsApi, 'apiGetFeatures').mockResolvedValue({ openspec_analytics: false, analytics_api_version: 1 })
    const policy = { workspace_event_retention_hours: 168, bootstrap_session_ttl: '10m0s', push_subscription_inactivity_days: 30 }
    let supplyPolicy!: (value: typeof policy) => void
    adminApiMocks.adminGetCleanupPolicy.mockReturnValueOnce(new Promise(resolve => { supplyPolicy = resolve }))
    const counts = { workspace_events: 12, bootstrap_sessions: 0, push_subscriptions: 3 }
    let finish!: (value: typeof counts) => void
    adminApiMocks.adminClearUnnecessaryData.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const wrapper = mount(AdminView)
    const button = (name: string) => wrapper.findAll('button').find(b => b.text() === name)!
    try {
      await button('Maintenance').trigger('click')
      expect(button('Clear unnecessary data').element.disabled).toBe(true)
      expect(wrapper.text()).toContain('Loading retention policy')
      supplyPolicy(policy)
      await flushPromises()
      expect(wrapper.text()).toContain('168 hours')
      expect(wrapper.text()).toContain('10m0s')
      expect(wrapper.text()).toContain('30 days')
      const clear = button('Clear unnecessary data')
      await Promise.all([clear.trigger('click'), clear.trigger('click')])
      await button('Users').trigger('click')
      await button('Maintenance').trigger('click')
      expect(button('Clearing…').element.disabled).toBe(true)
      expect(adminApiMocks.adminGetCleanupPolicy).toHaveBeenCalledTimes(1)
      expect(adminApiMocks.adminClearUnnecessaryData).toHaveBeenCalledTimes(1)
      finish(counts)
      await flushPromises()
      const result = wrapper.get('[role="status"]')
      expect(result.get('h3').text()).toBe('Records deleted')
      expect(result.findAll('dd').map(node => node.text())).toEqual(['12', '0', '3'])
      expect(button('Clear unnecessary data').element.disabled).toBe(false)
    } finally {
      wrapper.unmount()
      feature.mockRestore()
    }
  })

  it('allows retry after policy or cleanup errors without showing a deletion count', async () => {
    useAuthStore().sessionRole = 'admin'
    const feature = vi.spyOn(analyticsApi, 'apiGetFeatures').mockResolvedValue({ openspec_analytics: false, analytics_api_version: 1 })
    adminApiMocks.adminGetCleanupPolicy.mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce({ workspace_event_retention_hours: 72, bootstrap_session_ttl: '5m0s', push_subscription_inactivity_days: 30 })
    adminApiMocks.adminClearUnnecessaryData.mockRejectedValueOnce(new Error('Connection lost'))
      .mockResolvedValueOnce({ workspace_events: 0, bootstrap_sessions: 0, push_subscriptions: 0 })
    const wrapper = mount(AdminView)
    const button = (name: string) => wrapper.findAll('button').find(b => b.text() === name)!
    try {
      await button('Maintenance').trigger('click')
      await flushPromises()
      expect(wrapper.get('[role="alert"]').text()).toContain('Service unavailable')
      expect(button('Clear unnecessary data').element.disabled).toBe(true)
      await button('Retry').trigger('click')
      await flushPromises()
      await button('Clear unnecessary data').trigger('click')
      await flushPromises()
      expect(wrapper.get('[role="alert"]').text()).toContain('Connection lost')
      expect(wrapper.text()).not.toContain('Records deleted')
      await button('Clear unnecessary data').trigger('click')
      await flushPromises()
      expect(wrapper.find('[role="alert"]').exists()).toBe(false)
      expect(wrapper.get('[role="status"]').text()).toContain('Records deleted')
      expect(adminApiMocks.adminClearUnnecessaryData).toHaveBeenCalledTimes(2)
    } finally {
      wrapper.unmount()
      feature.mockRestore()
    }
  })

  it.each(['admin', 'owner', 'member', 'bot'])('gates analytics for %s and removes live controls when the effective flag changes', async role => {
    const auth = useAuthStore()
    const analytics = useAnalyticsStore()
    auth.sessionRole = role
    const feature = vi.spyOn(analyticsApi, 'apiGetFeatures').mockResolvedValue({ openspec_analytics: false, analytics_api_version: 1 })
    adminApiMocks.adminGetAnalytics.mockResolvedValue({ worker: { state: 'unreported', received_at: null }, pool: null, analyses: [], activity: [] })
    const wrapper = mount(AdminView, { global: { stubs: { Teleport: true } } })
    const tab = () => wrapper.findAll('button').find(b => b.text() === 'OpenSpec Analytics')
    try {
      await flushPromises()
      expect(tab()).toBeUndefined()
      feature.mockResolvedValue({ openspec_analytics: true, analytics_api_version: 1 })
      await analytics.refreshFeatures()
      await nextTick()
      if (role !== 'admin' && role !== 'owner') {
        expect(tab()).toBeUndefined()
        expect(adminApiMocks.adminGetAnalytics).not.toHaveBeenCalled()
        return
      }
      await tab()!.trigger('click')
      await flushPromises()
      expect(wrapper.find('[aria-label="Slots"]').exists()).toBe(true)
      feature.mockResolvedValue({ openspec_analytics: false, analytics_api_version: 1 })
      await analytics.refreshFeatures()
      await nextTick()
      expect(tab()).toBeUndefined()
      expect(wrapper.find('[aria-label="Slots"]').exists()).toBe(false)
      expect(wrapper.find('h2').text()).toBe('Users')
    } finally {
      wrapper.unmount()
      feature.mockRestore()
    }
  })

  it('rechecks the effective capability after blocking or unblocking the configured bot in Users', async () => {
    useAuthStore().sessionRole = 'admin'
    let status = 'blocked'
    const feature = vi.spyOn(analyticsApi, 'apiGetFeatures').mockImplementation(async () => ({
      openspec_analytics: status === 'active', analytics_api_version: 1,
    }))
    adminApiMocks.adminListUsers.mockImplementation(async () => [{
      id: 'bot', email: 'bot@fixture.invalid', display_name: 'Analysis worker', role: 'bot', status,
    }])
    adminApiMocks.adminUnblockUser.mockImplementationOnce(async () => { status = 'active' })
    adminApiMocks.adminBlockUser.mockImplementationOnce(async () => { status = 'blocked' })
    const w = mount(AdminView, { global: { stubs: { UserAvatar: true } } })
    const button = (label: string) => w.findAll('button').find(b => b.text() === label)
    try {
      await flushPromises()
      expect(button('OpenSpec Analytics')).toBeUndefined()
      await button('Unblock')!.trigger('click')
      await flushPromises()
      expect(button('OpenSpec Analytics')).toBeDefined()
      await button('Block')!.trigger('click')
      await flushPromises()
      expect(button('OpenSpec Analytics')).toBeUndefined()
    } finally { w.unmount(); feature.mockRestore() }
  })

  it('keeps a server-denied role out of the tab even when the effective feature stays enabled', async () => {
    useAuthStore().sessionRole = 'admin'
    const feature = vi.spyOn(analyticsApi, 'apiGetFeatures').mockResolvedValue({ openspec_analytics: true, analytics_api_version: 1 })
    adminApiMocks.adminGetAnalytics.mockRejectedValue(new AdminApiError('Forbidden', 403))
    let w = mount(AdminView)
    const tab = () => w.findAll('button').find(b => b.text() === 'OpenSpec Analytics')
    try {
      await flushPromises()
      await tab()!.trigger('click')
      await flushPromises()
      expect(tab()).toBeUndefined()
      expect(w.find('h2').text()).toBe('Users')
      await w.findAll('button').find(b => b.text() === 'Channels')!.trigger('click')
      await w.findAll('button').find(b => b.text() === 'Users')!.trigger('click')
      expect(tab()).toBeUndefined()
      expect(adminApiMocks.adminGetAnalytics).toHaveBeenCalledTimes(1)
      w.unmount()
      adminApiMocks.adminGetAnalytics.mockResolvedValue({ worker: { state: 'unreported', received_at: null }, pool: null, analyses: [], activity: [] })
      w = mount(AdminView)
      await flushPromises()
      expect(tab()).toBeDefined()
      expect(adminApiMocks.adminGetAnalytics).toHaveBeenCalledTimes(2)
    } finally { w.unmount(); feature.mockRestore() }
  })

  it('loads channels when the channels tab is opened', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/admin', component: AdminView }],
    })
    router.push('/admin')
    await router.isReady()

    const wrapper = mount(AdminView, {
      global: {
        plugins: [router],
        stubs: {
          Teleport: true,
        },
      },
    })

    await flushAll()
    expect(adminApiMocks.adminListUsers).toHaveBeenCalledTimes(1)
    expect(adminApiMocks.adminListChannels).not.toHaveBeenCalled()

    const channelsTab = wrapper.findAll('button').find((button) => button.text() === 'Channels')
    expect(channelsTab).toBeTruthy()
    await channelsTab!.trigger('click')
    await flushAll()

    expect(adminApiMocks.adminListChannels).toHaveBeenCalledTimes(1)
  })

  it('keeps the workspace selector and realtime session available on the admin route', async () => {
    const pinia = createPinia()
    const authStore = useAuthStore(pinia)
    const chatStore = useChatStore(pinia)
    const wsStore = useWsStore(pinia)
    authStore.authState = 'AUTHENTICATED'
    authStore.sessionRole = 'admin'
    authStore.accessToken = 'access-token'
    wsStore.state = 'AUTH_COMPLETE'
    chatStore.registerWsHandlers = vi.fn()
    chatStore.startRealtimeFlow = vi.fn()

    await appRouter.push('/admin')
    const wrapper = mount({ template: '<router-view />' }, {
      global: {
        plugins: [pinia, appRouter],
        stubs: {
          Teleport: true,
          ChatArea: true,
        },
      },
    })

    await flushPromises()
    expect(wrapper.get('h1').text()).toBe('Admin Panel')
    expect(wrapper.get('[data-testid="sidebar"]').isVisible()).toBe(true)
    for (const mode of ['chat', 'task-tracker', 'documents']) {
      expect(wrapper.get(`[data-testid="mode-${mode}"]`).isVisible()).toBe(true)
    }
    expect(wrapper.find('[data-testid="mode-dayoffs"]').exists()).toBe(false)
    expect(chatStore.registerWsHandlers).toHaveBeenCalledTimes(1)
    expect(chatStore.startRealtimeFlow).toHaveBeenCalledTimes(1)

    await wrapper.get('[data-testid="mode-collapse"]').trigger('click')
    expect(wrapper.find('[data-testid="sidebar"]').exists()).toBe(false)
    await wrapper.get('[data-testid="mode-chat"]').trigger('click')
    await flushPromises()
    expect(appRouter.currentRoute.value.name).toBe('main')
    expect(wrapper.get('[data-testid="sidebar"]').isVisible()).toBe(true)
    wrapper.unmount()
  })

  it('creates private channel with selected members and hides add-all toggle', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/admin', component: AdminView }],
    })
    router.push('/admin')
    await router.isReady()

    const authStore = useAuthStore()
    authStore.user = {
      id: 'admin-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      role: 'admin',
    }
    adminApiMocks.adminListUsers.mockResolvedValue([
      {
        id: 'admin-1',
        email: 'admin@example.com',
        display_name: 'Admin',
        role: 'admin',
        status: 'active',
        created_at: '2026-03-06T00:00:00Z',
      },
      {
        id: 'member-1',
        email: 'member1@example.com',
        display_name: 'Member One',
        role: 'member',
        status: 'active',
        created_at: '2026-03-06T00:00:00Z',
      },
    ])
    adminApiMocks.adminCreateChannel.mockResolvedValue({
      id: 'channel-1',
      kind: 'channel',
      name: 'secret',
      visibility: 'private',
      is_archived: false,
      created_at: '2026-03-06T00:00:00Z',
    })

    const wrapper = mount(AdminView, {
      global: {
        plugins: [router],
        stubs: {
          Teleport: true,
        },
      },
    })

    await flushAll()
    const channelsTab = wrapper.findAll('button').find((button) => button.text() === 'Channels')
    expect(channelsTab).toBeTruthy()
    await channelsTab!.trigger('click')
    await flushAll()

    const createButton = wrapper.findAll('button').find((button) => button.text() === 'Create Channel')
    expect(createButton).toBeTruthy()
    await createButton!.trigger('click')
    await flushAll()

    await wrapper.get('input[placeholder="channel-name"]').setValue('secret')
    await wrapper.get('select').setValue('private')
    await flushAll()

    expect(wrapper.text()).not.toContain('Add all users to this channel')
    await wrapper.get('[data-testid="private-member-checkbox-member-1"]').setValue(true)
    await wrapper.findAll('button').find((button) => button.text() === 'Create')?.trigger('click')
    await flushAll()

    expect(adminApiMocks.adminCreateChannel).toHaveBeenCalledWith({
      kind: 'channel',
      name: 'secret',
      visibility: 'private',
      add_all_users: false,
      member_ids: ['member-1'],
    })
  })

  it('requires at least one selected member for private channel', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/admin', component: AdminView }],
    })
    router.push('/admin')
    await router.isReady()

    const authStore = useAuthStore()
    authStore.user = {
      id: 'admin-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      role: 'admin',
    }
    adminApiMocks.adminListUsers.mockResolvedValue([
      {
        id: 'admin-1',
        email: 'admin@example.com',
        display_name: 'Admin',
        role: 'admin',
        status: 'active',
        created_at: '2026-03-06T00:00:00Z',
      },
      {
        id: 'member-1',
        email: 'member1@example.com',
        display_name: 'Member One',
        role: 'member',
        status: 'active',
        created_at: '2026-03-06T00:00:00Z',
      },
    ])

    const wrapper = mount(AdminView, {
      global: {
        plugins: [router],
        stubs: {
          Teleport: true,
        },
      },
    })

    await flushAll()
    const channelsTab = wrapper.findAll('button').find((button) => button.text() === 'Channels')
    expect(channelsTab).toBeTruthy()
    await channelsTab!.trigger('click')
    await flushAll()

    const createButton = wrapper.findAll('button').find((button) => button.text() === 'Create Channel')
    expect(createButton).toBeTruthy()
    await createButton!.trigger('click')
    await flushAll()

    await wrapper.get('input[placeholder="channel-name"]').setValue('private-1')
    await wrapper.get('select').setValue('private')
    await flushAll()

    const submit = wrapper.findAll('button').find((button) => button.text() === 'Create')
    expect(submit).toBeTruthy()
    expect((submit!.element as HTMLButtonElement).disabled).toBe(true)
    await submit!.trigger('click')
    expect(adminApiMocks.adminCreateChannel).not.toHaveBeenCalled()
  })

  it('renames channel from row click', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/admin', component: AdminView }],
    })
    router.push('/admin')
    await router.isReady()

    adminApiMocks.adminListChannels.mockResolvedValue([
      {
        id: 'channel-1',
        kind: 'channel',
        name: 'old-name',
        visibility: 'public',
        is_archived: false,
        created_at: '2026-03-06T00:00:00Z',
      },
    ])
    adminApiMocks.adminRenameChannel.mockResolvedValue({
      id: 'channel-1',
      kind: 'channel',
      name: 'renamed',
      visibility: 'public',
      is_archived: false,
      created_at: '2026-03-06T00:00:00Z',
    })

    const wrapper = mount(AdminView, {
      global: {
        plugins: [router],
        stubs: {
          Teleport: true,
        },
      },
    })

    await flushAll()
    const channelsTab = wrapper.findAll('button').find((button) => button.text() === 'Channels')
    expect(channelsTab).toBeTruthy()
    await channelsTab!.trigger('click')
    await flushAll()

    await wrapper.get('[data-testid=\"channel-row-channel-1\"]').trigger('click')
    await flushAll()

    await wrapper.get('input[placeholder=\"#channel-name\"]').setValue('renamed')
    const saveButton = wrapper.findAll('button').find((button) => button.text() === 'Save')
    expect(saveButton).toBeTruthy()
    await saveButton!.trigger('click')
    await flushAll()

    expect(adminApiMocks.adminRenameChannel).toHaveBeenCalledWith('channel-1', { name: 'renamed' })
  })
})
