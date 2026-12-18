import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import ForwardMessageDialog from '@/components/ForwardMessageDialog.vue'
import UserAvatar from '@/components/UserAvatar.vue'
import { NotificationLevel } from '@/shared/proto/packets_pb'
import { useChatStore, type Message } from '@/stores/chat'

enableAutoUnmount(afterEach)

const chatApiMocks = vi.hoisted(() => ({
  listForwardTargets: vi.fn(),
  forwardMessage: vi.fn(),
  listSavedMessages: vi.fn(),
  saveMessage: vi.fn(),
  unsaveMessage: vi.fn(),
  listConversationMessages: vi.fn(),
  listDmCandidates: vi.fn(),
  listUnreadFeed: vi.fn(),
  resolveUnreadFeedNotification: vi.fn(),
  getMessageContext: vi.fn(),
}))

vi.mock('@/services/http/chatApi', () => ({
  listForwardTargets: chatApiMocks.listForwardTargets,
  forwardMessage: chatApiMocks.forwardMessage,
  listSavedMessages: chatApiMocks.listSavedMessages,
  saveMessage: chatApiMocks.saveMessage,
  unsaveMessage: chatApiMocks.unsaveMessage,
  listConversationMessages: chatApiMocks.listConversationMessages,
  listDmCandidates: chatApiMocks.listDmCandidates,
  listUnreadFeed: chatApiMocks.listUnreadFeed,
  resolveUnreadFeedNotification: chatApiMocks.resolveUnreadFeedNotification,
  getMessageContext: chatApiMocks.getMessageContext,
}))

function buildMessage(): Message {
  return {
    id: 'message-1',
    channelId: 'channel-1',
    senderId: 'user-2',
    senderName: 'Bob',
    body: 'hello',
    channelSeq: 1n,
    threadSeq: 0n,
    mentionedUserIds: [],
    mentionEveryone: false,
    createdAt: '2026-03-06T00:00:00Z',
    reactions: [],
    myReactions: [],
  }
}

async function openDialog() {
  const wrapper = mount(ForwardMessageDialog, {
    props: { open: true, message: buildMessage() },
    attachTo: document.body,
    global: { plugins: [getActivePinia()!] },
  })
  await flushPromises()
  return wrapper
}

function forwardButton() {
  return document.querySelector<HTMLButtonElement>('.dlg-btn-primary')!
}

function targetButtons() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.dlg-row'))
}

function aliceDM(id: string, encryptionMode: 'none' | 'dm_pairwise_signal_v1') {
  return {
    id,
    userId: 'user-alice',
    displayName: 'Alice',
    avatarUrl: '/avatars/alice.png',
    presence: 'offline',
    encryptionMode,
    unread: 0,
    notificationLevel: NotificationLevel.ALL,
  } as const
}

describe('ForwardMessageDialog', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    chatApiMocks.listForwardTargets.mockReset()
    chatApiMocks.listForwardTargets.mockResolvedValue({
      conversations: [
        { conversation_id: 'channel-2', title: 'General', kind: 'channel', visibility: 'public' },
        { conversation_id: 'channel-4', title: 'Alice', kind: 'dm', visibility: 'dm' },
      ],
      threads: [
        {
          conversation_id: 'channel-3',
          conversation_title: 'Project',
          thread_root_message_id: 'root-1',
          root_sender_name: 'Alice',
          root_body: 'Thread root',
          reply_count: 2,
          last_reply_at: '2026-03-06T00:00:00Z',
        },
      ],
    })
    chatApiMocks.forwardMessage.mockReset()
    chatApiMocks.forwardMessage.mockResolvedValue(undefined)
  })

  it('loads conversation targets when opened and ignores thread targets', async () => {
    await openDialog()

    expect(chatApiMocks.listForwardTargets).toHaveBeenCalled()
    expect(document.body.textContent).toContain('General')
    expect(document.body.textContent).toContain('Alice')
    expect(document.body.textContent).not.toContain('Project')
  })

  it('shows the DM recipient photo without sidebar data and falls back to their initial on error', async () => {
    chatApiMocks.listForwardTargets.mockResolvedValueOnce({
      conversations: [
        { conversation_id: 'general', title: 'General', kind: 'channel', visibility: 'public' },
        { conversation_id: 'dm', title: 'Alice', kind: 'dm', visibility: 'dm', user_id: 'user-alice', avatar_url: '/avatars/alice.png' },
      ],
    })
    const wrapper = await openDialog()
    const rows = targetButtons()
    expect(rows[0].textContent).toContain('#')
    expect(rows[0].querySelector('img')).toBeNull()
    const avatar = wrapper.getComponent(UserAvatar)
    expect(avatar.props('userId')).toBe('user-alice')
    expect(avatar.get('img').attributes('src')).toBe('/avatars/alice.png')
    expect(avatar.get('img').attributes('alt')).toBe('Alice')
    await avatar.get('img').trigger('error')
    expect(avatar.text()).toBe('A')
  })

  it('uses the matching sidebar avatar when a legacy target has no user details', async () => {
    useChatStore().directMessages = [aliceDM('channel-4', 'none')]
    const wrapper = await openDialog()
    const avatar = wrapper.getComponent(UserAvatar)
    expect(avatar.props('userId')).toBe('user-alice')
    expect(avatar.props('avatarUrl')).toBe('/avatars/alice.png')
  })

  it('hides encrypted DMs from the list and search while keeping the regular DM for the same user', async () => {
    useChatStore().directMessages = [aliceDM('secret', 'dm_pairwise_signal_v1')]
    chatApiMocks.listForwardTargets.mockResolvedValueOnce({
      conversations: [
        { conversation_id: 'secret', title: 'Alice', kind: 'dm', visibility: 'dm' },
        { conversation_id: 'regular', title: 'Alice', kind: 'dm', visibility: 'dm', user_id: 'user-alice' },
      ],
    })
    const wrapper = await openDialog()
    expect(targetButtons()).toHaveLength(1)
    expect(wrapper.getComponent(UserAvatar).text()).toBe('A')
    const input = document.querySelector('input')!
    input.value = 'ali'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const results = targetButtons()
    expect(results).toHaveLength(1)
    results[0].click()
    await nextTick()
    forwardButton().click()
    await flushPromises()
    expect(chatApiMocks.forwardMessage).toHaveBeenCalledWith('message-1', 'regular', '')
  })

  it('blocks a stale selection when encryption information arrives after the list', async () => {
    const chat = useChatStore()
    await openDialog()
    targetButtons()[1].click()
    await nextTick()
    expect(forwardButton().disabled).toBe(false)
    chat.directMessages = [aliceDM('channel-4', 'dm_pairwise_signal_v1')]
    // The click can arrive before Vue has updated the disabled attribute.
    forwardButton().click()
    await flushPromises()
    expect(chatApiMocks.forwardMessage).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('Alice')
    expect(forwardButton().disabled).toBe(true)
  })

  it('renders channels before DMs', async () => {
    chatApiMocks.listForwardTargets.mockResolvedValue({
      conversations: [
        { conversation_id: 'dm-1', title: 'Alice', kind: 'dm', visibility: 'dm' },
        { conversation_id: 'channel-1', title: 'Zebra', kind: 'channel', visibility: 'public' },
      ],
      threads: [],
    })
    await openDialog()

    expect(targetButtons().map(button => button.textContent)).toEqual([
      expect.stringContaining('Zebra'),
      expect.stringContaining('Alice'),
    ])
  })

  it('forwards to a selected conversation target', async () => {
    const chat = useChatStore()
    await openDialog()

    targetButtons()[0].click()
    await nextTick()
    forwardButton().click()
    await flushPromises()

    expect(chatApiMocks.forwardMessage).toHaveBeenCalledWith('message-1', 'channel-2', '')
    expect(chat.toast?.message).toBe('Message forwarded')
  })

  it('clears the selected target when the search query changes', async () => {
    await openDialog()

    targetButtons()[0].click()
    await nextTick()
    const input = document.querySelector('input')!
    input.value = 'Missing'
    input.dispatchEvent(new Event('input'))
    await nextTick()

    expect(forwardButton().disabled).toBe(true)
    expect(chatApiMocks.forwardMessage).not.toHaveBeenCalled()
  })
})
