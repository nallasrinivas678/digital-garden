// Resume match calls to the Node service (assistant-node in llm-gateway): extract the text of a
// resume PDF, read a job posting from a URL, and score the resume against the job. Same pattern as
// dailySummary.ts: a separate backend, authenticated with the Supabase access token.

export type RequirementKind = 'must' | 'nice'
export type RequirementStatus = 'met' | 'partial' | 'missing'

export interface Requirement {
  id: number
  text: string
  kind: RequirementKind
}

export interface RequirementResult {
  requirementId: number
  status: RequirementStatus
  /** A line copied from the resume that shows the requirement; empty when missing. */
  evidence: string
}

/** A readability check on the resume text. `message` is what was found, or what to fix when not ok. */
export interface FormatCheck {
  id: string
  ok: boolean
  message: string
}

export interface MatchView {
  matchId: string
  title: string
  jobUrl: string | null
  targetScore: number
  /** How many more rewrites this match allows. */
  rewritesLeft: number
  requirements: Requirement[]
  version: number
  score: number
  results: RequirementResult[]
  missing: Requirement[]
  reachedTarget: boolean
  /** The text of this version as the service saved it (hidden characters removed). */
  resumeText: string
  formatChecks: FormatCheck[]
}

/** Targets offered on the form. 80 is the service's default. */
export const TARGET_CHOICES = [70, 75, 80, 85, 90] as const
export const DEFAULT_TARGET = 80

// Falls back to the daily summary address, since that is the same Node service.
const baseUrl = () =>
  (import.meta.env.VITE_RESUME_MATCH_API_URL || import.meta.env.VITE_DAILY_SUMMARY_API_URL) as string | undefined

/** The service answers with a readable `detail`; show it as is. */
export class ResumeMatchError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function call<T>(accessToken: string, path: string, init: RequestInit): Promise<T> {
  const base = baseUrl()
  if (!base) throw new ResumeMatchError('Resume match is not set up for this app yet.', 0)

  let res: Response
  try {
    res = await fetch(`${base}/resume${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${accessToken}` },
    })
  } catch {
    throw new ResumeMatchError('Could not reach the server. Check your connection and try again.', 0)
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { detail?: unknown } | null
    throw new ResumeMatchError(typeof body?.detail === 'string' ? body.detail : 'Something went wrong. Please try again.', res.status)
  }
  // A delete answers 204 with no body.
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

const json =(body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export async function extractResumeText(accessToken: string, file: File): Promise<string> {
  const form = new FormData()
  form.set('file', file)
  return (await call<{ text: string }>(accessToken, '/extract', { method: 'POST', body: form })).text
}

export async function fetchJobText(accessToken: string, url: string): Promise<string> {
  return (await call<{ text: string }>(accessToken, '/job-text', json({ url }))).text
}

/** A skill the user says they have, with their own words about where they used it. */
export interface Confirmation {
  requirementId: number
  detail: string
}

export interface RewriteProposal {
  baseVersion: number
  proposedText: string
  changes: { requirementId: number; skill: string | null; bullet: string | null; reworded: string | null }[]
  /** Confirmed skills for which no line was added, with the reason. */
  skipped: { requirementId: number; reason: string }[]
  /** New lines whose place could not be found. The user picks the role each goes under. */
  unplaced: { requirementId: number; bullet: string }[]
  /** The resume lines a bullet can go under, most recent first. */
  roles: string[]
}

/** Puts a bullet under the role the user chose and returns the new text. Nothing is saved. */
export async function placeBullet(accessToken: string, input: { resumeText: string; under: string; bullet: string }): Promise<string> {
  return (await call<{ resumeText: string }>(accessToken, '/place-bullet', json(input))).resumeText
}

// The same limits the service enforces on the user's own words, so the form can say so before sending.
export const DETAIL_MIN_CHARS = 10
export const DETAIL_MAX_CHARS = 500

/** Asks for a suggested resume that adds the confirmed skills. Nothing is saved. */
export function proposeRewrite(accessToken: string, matchId: string, confirmed: Confirmation[]): Promise<RewriteProposal> {
  return call<RewriteProposal>(accessToken, `/matches/${matchId}/rewrite`, json({ confirmed }))
}

/** Saves the text the user accepted (as suggested or edited) as the next version and scores it again. */
export function acceptVersion(
  accessToken: string,
  matchId: string,
  input: { resumeText: string; confirmed: Confirmation[]; baseVersion: number },
): Promise<MatchView> {
  return call<MatchView>(accessToken, `/matches/${matchId}/versions`, json(input))
}

export function startMatch(
  accessToken: string,
  input: { resumeText: string; jobText: string; jobUrl?: string; targetScore?: number },
): Promise<MatchView> {
  return call<MatchView>(accessToken, '/matches', json(input))
}

/** One saved match in the history list. */
export interface MatchSummary {
  id: string
  title: string
  jobUrl: string | null
  createdAt: string
  latestVersion: number
  /** Null for a match with no saved version. */
  latestScore: number | null
}

/** The user's saved matches, most recent first (the service returns up to 50). */
export async function listMatches(accessToken: string): Promise<MatchSummary[]> {
  return (await call<{ matches: MatchSummary[] }>(accessToken, '/matches', { method: 'GET' })).matches
}

/** One saved match as the screen shows it: its latest version, ready to continue from. */
export function openMatch(accessToken: string, matchId: string): Promise<MatchView> {
  return call<MatchView>(accessToken, `/matches/${encodeURIComponent(matchId)}`, { method: 'GET' })
}

/** One skill that saved jobs ask for and the resume lacks, with how often. */
export interface SkillGap {
  text: string
  kind: RequirementKind
  /** In how many jobs the latest version is missing it, partly shows it, or meets it. */
  missing: number
  partial: number
  met: number
  /** In how many jobs it appears at all. */
  jobs: number
}

export interface SkillGapReport {
  /** How many saved jobs were looked at. */
  jobs: number
  gaps: SkillGap[]
}

/** The skills missing most often across the saved jobs (worked out from saved results; no model call). */
export function getSkillGaps(accessToken: string): Promise<SkillGapReport> {
  return call<SkillGapReport>(accessToken, '/skill-gaps', { method: 'GET' })
}

/** Deletes a match and every version of it. */
export function deleteMatch(accessToken: string, matchId: string): Promise<void> {
  return call<void>(accessToken, `/matches/${encodeURIComponent(matchId)}`, { method: 'DELETE' })
}
