import { AxiosError } from 'axios'
import { createAuthenticatedClient } from './client'

const http = createAuthenticatedClient()
export interface FeatureFlags {
  user_calendars?: boolean
  dayoffs?: boolean
  openspec_analytics: boolean
  analytics_api_version: number
}
export interface Source {
  images?: { id: string; name: string }[]
  title: string
  description: string | null
  description_sha256: string | null
  captured_at: string
  task_updated_at: string
}
export interface Session {
  id: string
  task_id: string
  task_public_id: string
  assigned_bot_id: string
  created_by: string
  source: Source
  phase: string
  reset_requested_at?: string | null
  resume_phase: string | null
  busy: boolean
  readiness: boolean | null
  revision: string
  last_input_seq: string
  last_entry_seq: string
  created_at: string
  updated_at: string
}
export interface InputRequest {
  client_operation_id: string
  kind: 'message' | 'answer' | 'cancel'
  body: string
  question_id?: string
  question_revision?: string
  answers?: string[][]
}
export interface Input {
  id: string
  session_id: string
  input_seq: string
  client_operation_id: string
  kind: string
  body: string
  question_id: string | null
  question_revision: string | null
  answers: string[][]
  delivery_outcome: string | null
  execution_outcome: string | null
  created_by: string
  created_at: string
}
export interface Entry {
  id: string
  session_id: string
  entry_seq: string
  kind: string
  input_id: string | null
  body: string
  data: unknown
  created_at: string
}
// Skipped images use the existing error envelope but leave the turn running.
export function isTaskImageWarning(entry: Entry): boolean {
  return entry.kind === 'error' && (entry.data as { code?: string } | null)?.code === 'task_image_skipped'
}

export interface AnalyticDiagnostic {
  preview: string
  sha256?: string
  size?: number
}
export function entryDiagnostic(entry: Entry): AnalyticDiagnostic | undefined {
  if (entry.kind !== 'error' || !entry.data || typeof entry.data !== 'object') return
  const value = (entry.data as { diagnostic?: AnalyticDiagnostic }).diagnostic
  return typeof value?.preview === 'string' ? value : undefined
}
export interface QuestionItem {
  question: string
  header: string
  options: { label: string; description: string }[]
  multiple: boolean
  allow_custom: boolean
}
export interface Question {
  id: string
  input_id: string
  runtime_question_id: string
  runtime_session_id: string
  phase: string
  items: QuestionItem[]
  status: string
  revision: string
  answer_input_id: string | null
}
export interface Result {
  input_id: string
  change_name: string
  artifact_paths: string[]
  commit_sha: string
  commit_url: string
  remote_branch: string
  published_at: string
}
export interface Summary {
  summary: string
  decisions: { text: string; source_entry_ids: string[] }[]
  open_questions: string[]
  readiness: boolean | null
}
export interface SessionSnapshot {
  workspace_reset_required?: boolean
  worker_lease_remaining_ms?: number
  session: Session
  pending_questions: Question[]
  result: Result | null
}
export interface EntryPage {
  entries: Entry[]
  next_seq: string
  has_more: boolean
}
export interface InputReceipt {
  input: Input
  entry: Entry
}
export class AnalyticsApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
    public readonly question?: Question,
  ) {
    super(message)
    this.name = 'AnalyticsApiError'
  }
}
async function request<T>(run: () => Promise<{ data: T }>): Promise<T> {
  try {
    return (await run()).data
  } catch (error) {
    if (error instanceof AxiosError && error.response) {
      const data = error.response.data
      throw new AnalyticsApiError(
        data?.error ?? 'Analytics request failed',
        error.response.status,
        data?.code ?? 'request_failed',
        data?.question,
      )
    }
    throw new AnalyticsApiError(
      'Unable to reach the server. Retry to check whether your input was saved.',
      0,
      'network_error',
    )
  }
}
const path = (id: string) => `/api/analytics/sessions/${encodeURIComponent(id)}`
export function apiGetFeatures(): Promise<FeatureFlags> {
  return request(() => http.get('/api/features', { timeout: 10_000 }))
}
export async function apiGetTaskAnalysis(taskId: string): Promise<Session | null> {
  return (
    await request<{ session: Session | null }>(() =>
      http.get(`/api/tasks/${encodeURIComponent(taskId)}/analytics`),
    )
  ).session
}
export function apiResetAnalysis(taskId: string, expectedSessionId: string) {
  return request<{ status: 'pending' | 'completed'; session_id: string }>(() =>
    http.delete(`/api/tasks/${encodeURIComponent(taskId)}/analytics`, {
      data: { expected_session_id: expectedSessionId },
    }),
  )
}
export async function apiStartAnalysis(taskId: string, operationId: string): Promise<Session> {
  return (
    await request<{ session: Session }>(() =>
      http.post(`/api/tasks/${encodeURIComponent(taskId)}/analytics`, { client_operation_id: operationId }),
    )
  ).session
}
export function apiGetAnalysis(id: string): Promise<SessionSnapshot> {
  return request(() => http.get(path(id)))
}
export function apiGetAnalysisEntries(id: string, after: string): Promise<EntryPage> {
  return request(() => http.get(`${path(id)}/entries`, { params: { after_seq: after, limit: 100 } }))
}
export function apiGetAnalyticReport(session: string, entry: string, signal: AbortSignal): Promise<Blob> {
  return request(() => http.get(path(session) + '/report', {
    params: { entry_id: entry }, responseType: 'blob', timeout: 0, signal,
  }))
}
export function apiSubmitAnalysisInput(id: string, input: InputRequest): Promise<InputReceipt> {
  return request(() => http.post(`${path(id)}/inputs`, input))
}
