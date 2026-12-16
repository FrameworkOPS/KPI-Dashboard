import { TeamType } from '../types'

// Single source of truth for the department list. Every team dropdown and
// filter renders from this array, so adding a department is a one-line change
// here (mirrored in backend/src/constants/teams.ts).
export const TEAMS: { value: Exclude<TeamType, 'all'>; label: string }[] = [
  { value: 'sales', label: 'Sales' },
  { value: 'estimating', label: 'Estimating' },
  { value: 'production', label: 'Production' },
  { value: 'office', label: 'Office' },
  { value: 'leadership', label: 'Leadership' },
]

export const TEAM_VALUES = TEAMS.map((t) => t.value)

export const teamLabel = (value: string): string =>
  TEAMS.find((t) => t.value === value)?.label ?? value

type TeamValue = (typeof TEAMS)[number]['value']
type TeamUser = { role?: string; team?: string; teams?: string[] } | null | undefined

const isTeamValue = (value: unknown): value is TeamValue =>
  typeof value === 'string' && (TEAM_VALUES as readonly string[]).includes(value)

// The departments a person may file work under. Mirrors canAccessTeam on the
// backend: admins, leadership, and anyone scoped to 'all' can use every
// department; everyone else is limited to the teams they belong to.
export function assignableTeams(user: TeamUser): typeof TEAMS {
  if (!user) return TEAMS
  if (user.role === 'admin' || user.role === 'leadership' || user.team === 'all') return TEAMS
  const own = new Set<string>([user.team, ...(user.teams || [])].filter(Boolean) as string[])
  if (own.has('all')) return TEAMS
  const allowed = TEAMS.filter((t) => own.has(t.value))
  return allowed.length > 0 ? allowed : TEAMS
}

// The team a new issue or to-do starts on: the team the person is currently
// looking at when they may file under it, otherwise their own team. Someone
// scoped to 'all' has no home department, so they start on Leadership.
export function defaultTeamFor(user: TeamUser, preferred?: string | null): TeamValue {
  const allowed = assignableTeams(user).map((t) => t.value)
  if (isTeamValue(preferred) && allowed.includes(preferred)) return preferred
  if (isTeamValue(user?.team) && allowed.includes(user.team)) return user.team
  const secondary = (user?.teams || []).find((t) => isTeamValue(t) && allowed.includes(t))
  if (isTeamValue(secondary)) return secondary
  return allowed.includes('leadership') ? 'leadership' : allowed[0]
}

// Fired after anything is created outside the page that lists it (the global
// quick-add), so open lists can refetch instead of going stale.
export const DATA_CHANGED_EVENT = 'kpi:data-changed'
export type DataChangedKind = 'issue' | 'todo'

export function announceDataChanged(kind: DataChangedKind): void {
  window.dispatchEvent(new CustomEvent<DataChangedKind>(DATA_CHANGED_EVENT, { detail: kind }))
}

export function onDataChanged(kind: DataChangedKind, handler: () => void): () => void {
  const listener = (e: Event) => {
    if ((e as CustomEvent<DataChangedKind>).detail === kind) handler()
  }
  window.addEventListener(DATA_CHANGED_EVENT, listener)
  return () => window.removeEventListener(DATA_CHANGED_EVENT, listener)
}
