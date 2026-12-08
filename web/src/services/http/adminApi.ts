import { AxiosError } from 'axios'
import { bindRequestSession, createAuthenticatedClient, type RequestSession } from './client'

const http = createAuthenticatedClient()

export class AdminApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message)
    this.name = 'AdminApiError'
  }
}

function handleError(e: unknown): never {
  if (e instanceof AxiosError && e.response) {
    const msg: string = e.response.data?.error ?? e.response.statusText
    throw new AdminApiError(msg, e.response.status)
  }
  throw new AdminApiError('Network error', 0)
}

// ---- Types ----

export interface AdminUser {
  id: string
  email: string
  display_name: string
  avatar_url?: string
  role: 'owner' | 'admin' | 'member' | 'bot'
  status: 'active' | 'blocked'
  need_change_password: boolean
  created_at: string
}

export interface AdminChannel {
  id: string
  kind: 'dm' | 'channel'
  name: string | null
  visibility: 'dm' | 'public' | 'private'
  is_archived: boolean
  created_at: string
}

export interface AdminLog {
  time: string
  level: string
  msg: string
  [key: string]: unknown
}

export interface CreateUserPayload {
  email: string
  password: string
  display_name?: string
  role?: 'admin' | 'member' | 'bot'
  need_change_password?: boolean
}

export interface UpdateUserPayload {
  display_name: string
  email: string
  role: 'admin' | 'member' | 'bot'
  password?: string
  integration_token?: string
}

export interface CreateChannelPayload {
  name: string
  kind?: 'channel'
  visibility?: 'public' | 'private'
  add_all_users?: boolean
  member_ids?: string[]
}

export interface RenameChannelPayload {
  name: string
}

// ---- Maintenance ----

export interface CleanupPolicy {
  workspace_event_retention_hours: number
  bootstrap_session_ttl: string
  push_subscription_inactivity_days: number
}

export interface CleanupResult {
  workspace_events: number
  bootstrap_sessions: number
  push_subscriptions: number
}

const cleanupPath = '/api/admin/maintenance/cleanup'

export async function adminGetCleanupPolicy(session: RequestSession): Promise<CleanupPolicy> {
  try {
    const { data } = await http.get<CleanupPolicy>(cleanupPath, bindRequestSession(session))
    return data
  } catch (e) { handleError(e) }
}

export async function adminClearUnnecessaryData(session: RequestSession): Promise<CleanupResult> {
  try {
    const { data } = await http.post<CleanupResult>(cleanupPath, undefined, bindRequestSession(session))
    return data
  } catch (e) { handleError(e) }
}

// ---- Users ----

export async function adminListUsers(): Promise<AdminUser[]> {
  try {
    const { data } = await http.get<AdminUser[]>('/api/admin/users')
    return data
  } catch (e) { handleError(e) }
}

export async function adminCreateUser(payload: CreateUserPayload): Promise<AdminUser> {
  try {
    const { data } = await http.post<AdminUser>('/api/admin/users', payload)
    return data
  } catch (e) { handleError(e) }
}

export async function adminUpdateUser(id: string, payload: UpdateUserPayload): Promise<AdminUser> {
  try {
    const { data } = await http.patch<AdminUser>(`/api/admin/users/${id}`, payload)
    return data
  } catch (e) { handleError(e) }
}

export async function adminBlockUser(id: string): Promise<void> {
  try {
    await http.post(`/api/admin/users/${id}/block`)
  } catch (e) { handleError(e) }
}

export async function adminUnblockUser(id: string): Promise<void> {
  try {
    await http.post(`/api/admin/users/${id}/unblock`)
  } catch (e) { handleError(e) }
}

export async function adminSetNeedChangePassword(id: string, value: boolean): Promise<AdminUser> {
  try {
    const { data } = await http.post<AdminUser>(`/api/admin/users/${id}/set-need-change-password`, { need_change_password: value })
    return data
  } catch (e) { handleError(e) }
}

// ---- Channels ----

export async function adminListChannels(): Promise<AdminChannel[]> {
  try {
    const { data } = await http.get<AdminChannel[]>('/api/admin/channels')
    return data
  } catch (e) { handleError(e) }
}

export async function adminCreateChannel(payload: CreateChannelPayload): Promise<AdminChannel> {
  try {
    const { data } = await http.post<AdminChannel>('/api/admin/channels', payload)
    return data
  } catch (e) { handleError(e) }
}

export async function adminRenameChannel(channelId: string, payload: RenameChannelPayload): Promise<AdminChannel> {
  try {
    const { data } = await http.patch<AdminChannel>(`/api/admin/channels/${channelId}`, payload)
    return data
  } catch (e) { handleError(e) }
}

export async function adminDeleteChannel(id: string): Promise<void> {
  try {
    await http.delete(`/api/admin/channels/${id}`)
  } catch (e) { handleError(e) }
}

// ---- Logs ----

export async function adminGetLogs(lines?: number): Promise<AdminLog[]> {
  try {
    const { data } = await http.get<AdminLog[]>('/api/admin/logs', {
      params: lines ? { lines } : undefined,
    })
    return data
  } catch (e) { handleError(e) }
}

// ---- OpenSpec Analytics ----

export interface AnalyticsAnalysis {
  analysis_id: string
  task_id: string
  task_key: string
  caption: string
  initiator_id: string
  initiator_name: string
  phase: string
  reset_requested_at: string | null
}

export interface AnalyticsPoolSlot {
  slot: string
  generation: string
  control_revision: string
  in_capacity: boolean
  draining: boolean
  state: 'free' | 'preparing' | 'busy' | 'waiting_user' | 'releasing' | 'recovering' | 'quarantined' | 'resetting'
  state_since: string | null
  analysis_id?: string
  stage?: string
  task_public_id?: string
  phase?: string
  action?: string
  error_code?: string
  sync?: { stage: 'fetch' | 'checkout'; completed: number; total: number }
}

export interface AnalyticsPoolReset {
  analysis_id: string
  slot?: string
  generation?: string
  step: string
  blocker_code?: string
}

export type AnalyticsAdminRequest =
  | { kind: 'stop' | 'reset'; operation_id: string; task_id: string; analysis_id: string }
  | { kind: 'drain' | 'enable'; operation_id: string; pool_id: string; slot: string; generation: string; control_revision: string }

export type AnalyticsAdminAction = AnalyticsAdminRequest & {
  requested_by: string
  requester_name: string
  task_key?: string
  caption?: string
  requested_at: string
  acknowledged_at: string | null
  completed_at: string | null
  status: 'pending' | 'acknowledged' | 'completed' | 'failed'
  outcome?: string
}

export interface AnalyticsAdminSnapshot {
  worker: { state: 'unreported' | 'fresh' | 'stale'; pool_id?: string; received_at: string | null; fresh_for_ms?: number }
  pool: {
    capacity: number
    available: number
    slots: AnalyticsPoolSlot[]
    queue: { analysis_id: string; stage?: string; task_public_id?: string; affinity_slot?: string; enqueued_at: string | null; reason: string }[]
    resets: AnalyticsPoolReset[]
  } | null
  analyses: AnalyticsAnalysis[]
  activity: AnalyticsAdminAction[]
}

const analyticsPath = '/api/admin/openspec-analytics'
const analyticsRequestTimeout = { timeout: 10_000 }

export async function adminGetAnalytics(): Promise<AnalyticsAdminSnapshot> {
  try {
    return (await http.get<AnalyticsAdminSnapshot>(analyticsPath, analyticsRequestTimeout)).data
  } catch (e) { handleError(e) }
}

export async function adminOperateAnalytics(request: AnalyticsAdminRequest, session: RequestSession): Promise<AnalyticsAdminAction> {
  try {
    return (await http.post<AnalyticsAdminAction>(analyticsPath + '/actions', request, { ...analyticsRequestTimeout, ...bindRequestSession(session) })).data
  } catch (e) { handleError(e) }
}
