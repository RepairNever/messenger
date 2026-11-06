import { computed, ref, shallowReactive, watch } from 'vue'
import { defineStore } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { useWsStore } from '@/stores/ws'
import { decodeJwtPayload } from '@/services/http/accessToken'
import { resolveApiBaseUrl } from '@/services/runtime/backendEndpoint'
import { adminOperateAnalytics, AdminApiError } from '@/services/http/adminApi'
import type { AnalyticsAdminAction, AnalyticsAdminRequest } from '@/services/http/adminApi'

export interface AdminAnalyticsIntent {
  request: AnalyticsAdminRequest
  label: string
  actor: string
  scope: number
}
interface Submission {
  intent: AdminAnalyticsIntent
  state: 'sending' | 'uncertain' | 'received'
  receipt?: AnalyticsAdminAction
  receivedVersion?: number
}

function matchesReceipt(intent: AdminAnalyticsIntent, action: AnalyticsAdminAction) {
  const req = intent.request
  if (action.requested_by !== intent.actor || action.operation_id !== req.operation_id || action.kind !== req.kind) return false
  if ('slot' in req) {
    return 'slot' in action && action.pool_id === req.pool_id && action.slot === req.slot &&
      action.generation === req.generation && action.control_revision === req.control_revision
  }
  return 'task_id' in action && action.task_id === req.task_id && action.analysis_id === req.analysis_id
}

export const useAdminAnalyticsStore = defineStore('admin-analytics', () => {
  const auth = useAuthStore()
  const ws = useWsStore()
  const actor = computed(() => {
    const subject = auth.accessToken && decodeJwtPayload(auth.accessToken).sub
    return typeof subject === 'string' && subject ? subject : auth.user?.id || ws.authResult?.userId || ''
  })
  const submissions = shallowReactive(new Map<string, Submission>())
  const scope = ref(0)
  const refreshVersion = ref(0)
  const notice = ref('')
  const denied = ref(false)
  let backend = resolveApiBaseUrl()
  let session = new AbortController()

  function invalidate() {
    session.abort()
    session = new AbortController()
    submissions.clear()
    notice.value = ''
    denied.value = false
    scope.value++
  }
  watch(actor, invalidate, { flush: 'sync' })
  watch(() => auth.authState, state => {
    if (state === 'LOGGING_OUT' || state === 'ANON' || state === 'LOGGING_IN') invalidate()
  }, { flush: 'sync' })

  function currentScope() {
    const next = resolveApiBaseUrl()
    if (next !== backend) {
      backend = next
      invalidate()
    }
    return scope.value
  }
  function intent(request: AnalyticsAdminRequest, label: string): AdminAnalyticsIntent {
    return { request, label, actor: actor.value, scope: currentScope() }
  }
  function reconcile(activity: AnalyticsAdminAction[], versionAtReadStart: number) {
    const byId = new Map(activity.map(action => [action.operation_id, action]))
    for (const [id, item] of submissions) {
      const action = byId.get(id)
      if (action) {
        if (matchesReceipt(item.intent, action)) submissions.delete(id)
      } else if (item.receivedVersion !== undefined && item.receivedVersion <= versionAtReadStart) {
        // All pending actions are returned. A later read can omit an accepted
        // operation only after it leaves the bounded settled history.
        submissions.delete(id)
      }
    }
  }

  async function submit(operation: AdminAnalyticsIntent) {
    if (!operation.actor || currentScope() !== operation.scope || denied.value) return
    const id = operation.request.operation_id
    const previous = submissions.get(id)
    if (previous && previous.state !== 'uncertain') return
    submissions.set(id, { intent: operation, state: 'sending' })
    notice.value = ''
    try {
      const receipt = await adminOperateAnalytics(operation.request, { actor: operation.actor, backend, signal: session.signal })
      if (operation.scope !== currentScope()) return
      // A dashboard read may already have observed a newer, settled receipt.
      const receivedVersion = ++refreshVersion.value
      if (submissions.has(id)) submissions.set(id, { intent: operation, state: 'received', receipt, receivedVersion })
    } catch (error) {
      if (operation.scope !== currentScope() || !submissions.has(id)) return
      if (!(error instanceof AdminApiError) || error.status === 0 || error.status >= 500 || error.status === 408) {
        submissions.set(id, { intent: operation, state: 'uncertain' })
        return
      }
      submissions.delete(id)
      if (error.status === 403) {
        denied.value = true
      } else if (error.status === 409) {
        notice.value = 'The target or operation changed. Review the refreshed status before acting again.'
        refreshVersion.value++
      } else {
        notice.value = error.message
      }
    }
  }
  return { actor, scope, currentScope, submissions, intent, submit, reconcile, notice, refreshVersion, denied }
})
