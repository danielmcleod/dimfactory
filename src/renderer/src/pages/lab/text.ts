// The Workflow Lab page's words and small rules (pure): what a measure's mean and spread read as, a trial's state, a
// round's attempts in the order they are shown, and the workflows a link asks to preselect.
import {
  LAB_TEXT,
  TRIAL_ENOUGH_REPEATS,
  TRIAL_WORKFLOWS_MAX,
  TRIAL_WORKFLOWS_MIN,
  checkRate,
} from '@shared/lab.ts'
import type {
  AttemptStatus,
  Stat,
  TrialAttempt,
  TrialEstimate,
  TrialLine,
  TrialPair,
  TrialRecord,
  TrialWorkflowResult,
} from '@shared/lab.ts'
import { formatDuration, formatUsd } from '../../lib/format.ts'

export const LAB_TITLE = 'Workflow Lab'
export const LAB_INTRO =
  'Try two to four workflows on the same tasks, a few times each, and see which does better: checks passed, findings left open, findings that were wrong, cost and time. Nothing is applied to your folders.'
export const START_LABEL = 'Start trial'
export const STOP_LABEL = 'Stop trial'
export const USE_DEFAULT_LABEL = 'Use by default'
export const USE_BUILTIN_LABEL = 'Use the Built-in by default'
export const NO_TRIALS = 'No trials yet. Choose workflows and a task above to start one.'
export const LOADING = 'Reading your trials…'
export const ESTIMATING = 'Working out what it would cost…'
export const NOT_ENOUGH = `Too few tries to tell (fewer than ${TRIAL_ENOUGH_REPEATS} per task)`
export const NO_PAST_RUNS =
  'No past run can be replayed yet: a run that completed in its folder, with its starting point still kept, can.'
export const PICK_NONE = 'None of them'
export const PICK_THIS = 'Pick this one'
export const HIDDEN_NAME = 'Hidden until you pick'
export const SHOWN_LABELS = ['First result', 'Second result', 'Third result', 'Fourth result'] as const

export const STATUS_TEXT: Readonly<Record<AttemptStatus, string>> = {
  waiting: 'Waiting for its round',
  queued: 'In the queue',
  running: 'Running',
  ended: 'Ended',
  skipped: 'Not run',
}

/** `?workflows=a,b` → the ids, each once, at most four. */
export function workflowsFromQuery(q: string | undefined): string[] {
  if (q === undefined) return []
  const out: string[] = []
  for (const part of q.split(',')) {
    const id = part.trim()
    if (/^[a-z][a-z0-9-]{0,39}$/.test(id) && !out.includes(id)) out.push(id)
  }
  return out.slice(0, TRIAL_WORKFLOWS_MAX)
}

/** Why a trial cannot start yet (UI copy), or null. */
export function setupBlocked(o: {
  workflows: number
  tasks: number
  folderMissing: boolean
  taskMissing: boolean
  budgetBad: boolean
}): string | null {
  if (o.workflows < TRIAL_WORKFLOWS_MIN) return `Choose at least ${TRIAL_WORKFLOWS_MIN} workflows.`
  if (o.workflows > TRIAL_WORKFLOWS_MAX) return `Choose at most ${TRIAL_WORKFLOWS_MAX} workflows.`
  if (o.folderMissing) return 'Choose the folder the task is for.'
  if (o.taskMissing) return 'Write the task.'
  if (o.tasks === 0) return 'Choose at least one past run.'
  if (o.budgetBad) return 'A budget is a number above zero, or empty for no limit.'
  return null
}

/** A budget field: empty is no limit, a number above zero is the limit, anything else is not valid (undefined). */
export function budgetValue(text: string): number | null | undefined {
  const t = text.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export function estimateText(e: TrialEstimate): string {
  const parts = [`${e.attempts} attempts in ${e.rounds} rounds`]
  parts.push(e.totalUsd !== null ? `about ${formatUsd(e.totalUsd)}` : 'no price yet')
  if (e.totalMs !== null) parts.push(`about ${formatDuration(e.totalMs)} one after another`)
  let line = parts.join(', ')
  if (e.roundsInBudget !== null && e.roundsInBudget < e.rounds) {
    line += `. The budget fits ${e.roundsInBudget} of the ${e.rounds} rounds; the trial stops there.`
  } else line += '.'
  return line
}

type Fmt = (n: number) => string
const pct: Fmt = (n) => `${Math.round(n * 100)}%`
const num: Fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

/** "75% ± 10%", one value alone, or "Not measured". */
export function statText(s: Stat, fmt: Fmt): string {
  if (s.mean === null) return 'Not measured'
  if (s.sd === null) return fmt(s.mean)
  return `${fmt(s.mean)} ± ${fmt(s.sd)}`
}

export const statFormats = {
  rate: pct,
  count: num,
  usd: (n: number) => formatUsd(n),
  ms: (n: number) => formatDuration(n),
} as const

/** The results table's cells for one workflow. */
export function resultCells(r: TrialWorkflowResult): Record<string, string> {
  return {
    attempts: `${r.ended} of ${r.attempts}${r.cut > 0 ? ` (${r.cut} not counted)` : ''}`,
    finished: `${r.finished} of ${r.ended}`,
    checks: statText(r.checkRate, statFormats.rate),
    open: statText(r.openFindings, statFormats.count),
    wrong: statText(r.wrongFindings, statFormats.count),
    cost: statText(r.costUsd, statFormats.usd),
    time: statText(r.wallMs, statFormats.ms),
    picked: r.judged === 0 ? 'No picks yet' : `${r.picked} of ${r.judged}`,
    wins: `${r.wins} won, ${r.losses} lost, ${r.ties} tied`,
  }
}

export function pairText(p: TrialPair, name: (id: string) => string): string {
  const pick = p.byPick > 0 ? ` (${p.byPick} decided by your pick)` : ''
  return `${name(p.a)} against ${name(p.b)}: ${p.aWins} to ${p.bWins}, ${p.ties} tied${pick}`
}

export function trialStateText(t: Pick<TrialLine, 'state' | 'stop' | 'attempts' | 'ended'>): string {
  if (t.state === 'running') return `Running: ${t.ended} of ${t.attempts} attempts ended`
  if (t.state === 'done') return `Done: ${t.ended} of ${t.attempts} attempts ended`
  return t.stop !== undefined ? `Stopped: ${t.stop.text}` : 'Stopped'
}

/** One round (a repeat of a task): its attempts in the order they are shown (as planned, so first is not always A). */
export function roundsOf(
  rec: Pick<TrialRecord, 'attempts' | 'tasks' | 'repeats'>,
): { task: number; repeat: number; attempts: TrialAttempt[] }[] {
  const out: { task: number; repeat: number; attempts: TrialAttempt[] }[] = []
  for (const a of rec.attempts) {
    let r = out.find((x) => x.task === a.task && x.repeat === a.repeat)
    if (r === undefined) {
      r = { task: a.task, repeat: a.repeat, attempts: [] }
      out.push(r)
    }
    r.attempts.push(a)
  }
  return out
}

/** A round can be picked in once every attempt has ended or been left out, and at least two that count ended. */
export function canPick(attempts: readonly TrialAttempt[]): boolean {
  return (
    attempts.every((a) => a.status === 'ended' || a.status === 'skipped') &&
    attempts.filter((a) => a.status === 'ended' && a.cut !== true).length >= 2
  )
}

/** Why a round cannot be picked in (canPick is false). */
export function notPickableText(attempts: readonly TrialAttempt[]): string {
  return attempts.every((a) => a.status === 'ended' || a.status === 'skipped')
    ? 'Fewer than two attempts in this round count, so there is nothing to pick between.'
    : 'You can pick once every attempt in this round has ended.'
}

/** One attempt's line: how it stands and, once ended, its checks and findings. */
export function attemptLine(a: TrialAttempt): string {
  if (a.status !== 'ended') return a.reason ?? STATUS_TEXT[a.status]
  const s = a.score
  if (a.cut === true) {
    const cost = s?.costUsd ?? null
    return cost !== null ? `${LAB_TEXT.notCounted}, ${formatUsd(cost)}` : LAB_TEXT.notCounted
  }
  if (s === undefined) return 'Ended; its run could not be read'
  const rate = checkRate(s)
  const parts = [
    s.finished ? 'Finished' : `Did not finish${s.outcome !== undefined ? ` (${s.outcome})` : ''}`,
    rate !== null ? `checks ${s.checks.passed} of ${s.checks.total}` : 'no checks ran',
    s.openFindings !== null ? `${s.openFindings} open findings` : 'not reviewed',
  ]
  if (s.costUsd !== null) parts.push(formatUsd(s.costUsd))
  return parts.join(', ')
}
