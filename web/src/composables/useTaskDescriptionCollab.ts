import type { Ref } from 'vue'
import {
  type TaskDescriptionCollabMessage,
  type TaskDescriptionCollabSubscribeResponse,
  TaskDescriptionCollabMessageKind,
} from '@/shared/proto/packets_pb'
import { useRichTextCollab, type RichTextCollabUser } from '@/composables/useRichTextCollab'

export type TaskDescriptionCollabUser = RichTextCollabUser

export function useTaskDescriptionCollab(params: {
  taskId: Ref<string | null>
  user: Ref<TaskDescriptionCollabUser | null>
  onRoomReplaced?: (persistedMarkdown: string) => void
}) {
  return useRichTextCollab<TaskDescriptionCollabSubscribeResponse, TaskDescriptionCollabMessage, TaskDescriptionCollabMessageKind>({
    entityId: params.taskId,
    user: params.user,
    onRoomReplaced: params.onRoomReplaced,
    logLabel: 'task-desc-collab',
    transportFactory: (wsStore) => ({
      syncKind: TaskDescriptionCollabMessageKind.SYNC,
      awarenessKind: TaskDescriptionCollabMessageKind.AWARENESS,
      sendSubscribe: (taskId) => wsStore.sendTaskDescriptionCollabSubscribe(taskId),
      sendUnsubscribe: (taskId) => wsStore.sendTaskDescriptionCollabUnsubscribe(taskId),
      sendMessage: (taskId, kind, payload) => wsStore.sendTaskDescriptionCollabMessage(taskId, kind, payload),
      onSubscribeResponse: (cb) => wsStore.onTaskDescriptionCollabSubscribeResponse(cb),
      onMessage: (cb) => wsStore.onTaskDescriptionCollabMessage(cb),
      getSubscribeResponseEntityId: (resp) => resp.taskId,
      getSubscribeResponsePersistedMarkdown: (resp) => resp.persistedMarkdown,
      getSubscribeResponseSubscriberCount: (resp) => resp.subscriberCount,
      getSubscribeResponseRoomSnapshot: (resp) => resp.roomSnapshot,
      getCanInitialize: (resp) => resp.canInitialize,
      initialSnapshot: {
        token: (resp) => resp.seedToken,
        create: async (markdown) => (await import('@/editor/taskDescriptionSchema')).createTaskDescriptionSnapshot(markdown),
        propose: (taskId, proposal) => wsStore.sendTaskDescriptionCollabSubscribe(taskId, proposal),
      },
      getSessionUserIds: (msg) => msg.kind === TaskDescriptionCollabMessageKind.MEMBERS ? msg.sessionUserIds : undefined,
      getMessageEntityId: (msg) => msg.taskId,
      getMessageKind: (msg) => msg.kind,
      getMessagePayload: (msg) => msg.payload,
    }),
  })
}
