import { bindRequestSession, createAuthenticatedClient, type RequestSession } from './client'
import type { TaskUser } from './tasksApi'

const http = createAuthenticatedClient()
export const colors = ['iris', 'fern', 'ochre', 'rose'] as const
export type CalendarColor = (typeof colors)[number]
export interface UserCalendar {
  id: string
  kind: 'personal' | 'user_created'
  author_id: string
  name: string
  color: CalendarColor
  participants: string[]
}
export interface EventInput {
  calendar_id: string
  title: string
  notes: string
  color: CalendarColor
  starts_at?: string
  ends_at?: string
  start_date?: string
  end_date?: string
}
export interface CalendarEvent extends EventInput {
  revision: number
  id: string
}

export function calendarApi(session: RequestSession) {
  const config = bindRequestSession(session)
  return {
    async calendars(shared: boolean) {
      return (
        await http.get<UserCalendar[]>('/api/calendars', { ...config, params: { personal_only: !shared } })
      ).data
    },
    async events(
      from: string,
      until: string,
      timezone: string,
      calendarId: string | undefined,
      shared: boolean,
    ) {
      const params = { from, until, timezone, calendar_id: calendarId, personal_only: !shared }
      return (await http.get<CalendarEvent[]>('/api/calendar/events', { ...config, params })).data
    },
    async event(id: string) {
      return (await http.get<CalendarEvent>(`/api/calendar/events/${id}`, config)).data
    },
    async people() {
      return (await http.get<TaskUser[]>('/api/users', config)).data
    },
    async createCalendar(name: string, color: CalendarColor, participants: string[]) {
      return (await http.post<UserCalendar>('/api/calendars', { name, color, participants }, config)).data
    },
    async participants(id: string, participants: string[], previous: string[]) {
      await http.put(
        `/api/calendars/${id}/participants`,
        { participants, previous_participants: previous },
        config,
      )
    },
    async save(input: EventInput, original?: Pick<CalendarEvent, 'id' | 'revision'>) {
      if (original)
        await http.put(
          `/api/calendar/events/${original.id}`,
          { ...input, revision: original.revision },
          config,
        )
      else await http.post('/api/calendar/events', input, config)
    },
    async remove(id: string, revision: number) {
      await http.delete(`/api/calendar/events/${id}`, { ...config, params: { revision } })
    },
  }
}
