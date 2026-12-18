import { isAxiosError } from 'axios'
import { bindRequestSession, createAuthenticatedClient, type RequestSession } from './client'
import { decodeJwtPayload } from './accessToken'
import { getAccessToken } from '@/services/storage/tokenStorage'
import { resolveApiBaseUrl } from '@/services/runtime/backendEndpoint'
import { generateId } from '@/services/id'

const http = createAuthenticatedClient()
const path = (taskId: string) => '/api/coder/tasks/' + encodeURIComponent(taskId)

export interface CoderRun {
  id: string
  task_id: string
  task_public_id: string
  change_name: string
  branch: string
  phase: string
  turn_id?: string
  slot?: string
}

export interface CoderQuestionItem {
  header?: string
  question: string
  options?: { label: string; description?: string }[] | null
  multiple?: boolean
  custom?: boolean
  allow_custom?: boolean
}

export interface CoderPostgresProject {
  repository: string
  database: string
  role: string
  schemas?: string[]
  extensions?: string[]
  workdir: string
  state: 'pending' | 'provisioning' | 'ready' | 'failed'
  error?: string
}

export interface CoderPostgres {
  state: 'starting' | 'provisioning' | 'ready' | 'failed' | 'released'
  slot: string
  generation: number
  host?: string
  port?: number
  pid?: number
  observed_at: string
  error?: string
  projects?: CoderPostgresProject[]
}

export interface CoderShellDatabase {
  state: 'selected' | 'slot_root' | 'unconfigured' | 'outside'
  workdir: string
  repository?: string
  database?: string
}

export interface CoderEntry {
  key: string
  first_seq: number
  seq: number
  turn_id: string
  kind: string
  status?: string
  title?: string
  body?: string
  tool?: string
  shell_database?: CoderShellDatabase
  input?: unknown
  output?: string
  error?: string
  question_id?: string
  questions?: CoderQuestionItem[]
  answers?: string[][]
  parent_id?: string
  started_at?: string
  finished_at?: string
  truncated?: boolean
  details_deferred?: boolean
}

export interface PublishedRepository {
  name: string
  role: string
  project_url: string
  branch: string
  base_sha: string
  commit_sha: string
}

export interface CoderPublication {
  id: string
  run_id: string
  task_id: string
  change_name: string
  verified_at: string
  repositories: PublishedRepository[]
}

export interface CoderSnapshot {
  run: CoderRun | null
  worker?: CoderWorker
  postgres?: CoderPostgres
  entries: CoderEntry[]
  catalog: { available: boolean; changes: string[]; error?: string }
  suggested_change: string
  publications: CoderPublication[]
  cursor: string
  more: boolean
}

export interface CoderWorker {
  state: 'fresh' | 'stale' | 'unreported' | 'retired'
  pool_id?: string
  fresh_for_ms: number
  can_confirm_cleanup?: boolean
}

export interface CoderCursor {
  run_id?: string
  after_seq: number
  cursor?: string
  wait_ms?: number
}

export type CoderInput =
  | { run_id: string; kind: 'prompt'; body: string }
  | { run_id: string; kind: 'answer'; turn_id: string; question_id: string; answers: string[][] }
  | { run_id: string; kind: 'pause'; turn_id: string }
  | { run_id: string; kind: 'reset' }

export type CoderCommand = CoderInput | { change_name: string; branch: string }
  | { kind: 'confirm_cleanup'; run_id: string; pool_id: string }

export function coderIdentity(): Pick<RequestSession, 'actor' | 'backend'> & { login: string } {
  const token = getAccessToken()
  const { sub, sid } = token ? decodeJwtPayload(token) : {}
  return { actor: typeof sub === 'string' ? sub : '', backend: resolveApiBaseUrl(), login: typeof sid === 'string' ? sid : '' }
}

export function readCoderTask(taskId: string, query: CoderCursor, session: RequestSession) {
  return http.get<CoderSnapshot>(path(taskId), { ...bindRequestSession(session), params: query, timeout: 25_000 }).then(r => r.data)
}

export async function readCoderEntry(taskId: string, runId: string, key: string, session: RequestSession) {
  const { data } = await http.get<{ entry: CoderEntry }>(path(taskId) + '/entry', {
    ...bindRequestSession(session), params: { run_id: runId, key }, timeout: 15_000,
  })
  return data.entry
}

export function makeCoderOperation(command: CoderCommand) {
  return { ...command, operation_id: generateId() }
}

export async function submitCoderOperation(taskId: string, operation: ReturnType<typeof makeCoderOperation>, session: RequestSession) {
  const config = { ...bindRequestSession(session), timeout: 15_000 }
  if ('kind' in operation && operation.kind === 'confirm_cleanup') {
    return http.post<{ run_id: string }>(path(taskId) + '/confirm-cleanup', {
      run_id: operation.run_id, pool_id: operation.pool_id, cleanup_confirmed: true,
    }, config).then(r => r.data)
  }
  const suffix = 'change_name' in operation ? '/start' : '/inputs'
  return http.post<{ run: CoderRun }>(path(taskId) + suffix, operation, config).then(r => r.data)
}

export function coderError(error: unknown) {
  if (isAxiosError(error) && error.response) {
    const message = error.response.data?.error
    return { status: error.response.status, message: typeof message === 'string' ? message : 'Coder request failed.' }
  }
  return { status: 0, message: 'Unable to reach Msgnr.' }
}
