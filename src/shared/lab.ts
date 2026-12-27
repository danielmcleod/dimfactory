// The Workflow Lab: a trial compares 2 to 4 workflows on a set of tasks (a new prompt, or past runs replayed from where
// they began), each task tried a few times per workflow. Every attempt is an ordinary run in its own copy of the
// folder, started through the queue, and never applied to the folder. Core keeps the record
// (`<home>/lab/<trialId>/trial.json`) and each run records the attempt it is (`labOf`).
//
// The pure part is here: the scores an attempt keeps, and what the attempts say per workflow (the mean and spread
// across repeats, and wins in paired comparisons: two workflows' attempts at the same task in the same repeat).
import type { RunOverrides } from './config-schema.ts'
import type { BatchPlanItem } from './match.ts'
import type { WorkflowEngine } from './workflow.ts'

export const TRIAL_WORKFLOWS_MIN = 2
export const TRIAL_WORKFLOWS_MAX = 4
export const TRIAL_TASKS_MAX = 5
export const TRIAL_REPEATS_MIN = 1
export const TRIAL_REPEATS_MAX = 5
/** One repeat was noise in the pilot: three is the default, and fewer say "too few to tell". */
export const TRIAL_REPEATS_DEFAULT = 3
export const TRIAL_ENOUGH_REPEATS = 3
export const TRIAL_NAME_MAX = 80

/** A run's place in a trial (RunSummary.labOf, resolved.json `labOf`): never applied to the folder, only read. */
export interface LabRef {
  trialId: string
  attemptId: string
}

/** A task as the trial is asked for it: a new prompt in a folder, or a past run replayed from where it began. */
export type TrialTaskRequest =
  { kind: 'prompt'; folder: string; task: string; recipe?: string } | { kind: 'replay'; runId: string }

/** A task as the trial keeps it. */
export type TrialTask =
  | { kind: 'prompt'; folder: string; task: string; title: string; recipe?: string }
  | { kind: 'replay'; folder: string; task: string; title: string; runId: string; displayNo: number }

/** What a trial may spend: in dollars, and in minutes on the clock from its start. null: no limit. */
export interface TrialBudget {
  maxCostUsd: number | null
  maxMinutes: number | null
}

export interface TrialStartRequest {
  /** Workflow ids (workflows.list), 2 to 4, each once. */
  workflows: string[]
  /** 1 to 5 tasks. */
  tasks: TrialTaskRequest[]
  /** Tries per workflow and task (default 3). */
  repeats?: number
  budget: TrialBudget
  /** Run settings for every attempt (a profile, say), under the trial's own. */
  overrides?: RunOverrides
  name?: string
}

export const ATTEMPT_STATUSES = ['waiting', 'queued', 'running', 'ended', 'skipped'] as const
/**
 * `waiting`: its round is not in the queue yet. `queued`: in the queue. `running`: it has a run. `ended`: its run
 * ended (finished, failed or stopped). `skipped`: it never ran (the budget, a stop, or it could not start).
 */
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number]

/** The checks Dim Factory ran on an attempt's result, and how many passed. */
export interface AttemptChecks {
  passed: number
  total: number
  /** The last Verify round's commands. */
  verify?: { passed: number; failed: number }
  /** The page-load check: the page loaded with no error. Absent: it did not run. */
  pageLoad?: boolean
  /** The acceptance review: criteria met out of those it judged. */
  acceptance?: { met: number; total: number }
}

/** What an attempt is scored on, kept in the record when its run ends (the run may be removed later). */
export interface AttemptScore {
  /** The run completed (not failed, not stopped). */
  finished: boolean
  outcome?: string
  checks: AttemptChecks
  /** Findings still open at the end (null: no reviewer ran). */
  openFindings: number | null
  /** Findings Fix disputed that the checks after Fix confirmed were wrong (null: Fix did not run). */
  wrongFindings: number | null
  costUsd: number | null
  /** From the run's start to its end, on the clock. */
  wallMs: number | null
  /** The run's last word to the person, for judging (cut to a few thousand characters). */
  closing?: string
}

export interface TrialAttempt {
  id: string
  /** The workflow's id. */
  workflow: string
  /** The task's index in `tasks`. */
  task: number
  /** 1-based. */
  repeat: number
  /** Rounds go into the queue one at a time: a round is one repeat of one task, one attempt per workflow. */
  round: number
  status: AttemptStatus
  /** The queue item it is, in the task's folder's queue. */
  queueTaskId?: string
  runId?: string
  displayNo?: number
  startedAt?: number
  endedAt?: number
  /** UI copy: why it was skipped. */
  reason?: string
  /**
   * The trial stopped it before it could finish (its budget, or you stopped the trial): it says nothing about its
   * workflow, so no comparison or average counts it.
   */
  cut?: true
  score?: AttemptScore
}

/** An attempt that ended with a score that counts (not one the trial itself stopped). */
export function countedAttempt(a: TrialAttempt): a is TrialAttempt & { score: AttemptScore } {
  return a.status === 'ended' && a.score !== undefined && a.cut !== true
}

/** The person's pick among one round's attempts (null: none of them). */
export interface TrialPick {
  task: number
  repeat: number
  attemptId: string | null
  at: number
}

export const TRIAL_STATES = ['running', 'stopped', 'done'] as const
export type TrialState = (typeof TRIAL_STATES)[number]

export const TRIAL_STOP_REASONS = ['cost', 'time', 'person', 'error'] as const
export type TrialStopReason = (typeof TRIAL_STOP_REASONS)[number]

/** What one attempt at a task is expected to cost and take (the estimate's p50; null: unknown). */
export interface AttemptEstimate {
  costUsd: number | null
  ms: number | null
}

/** `lab.estimate` and the record's `estimate`: before anything starts. */
export interface TrialEstimate {
  attempts: number
  rounds: number
  /** Per task (one attempt). */
  perTask: AttemptEstimate[]
  /** Every attempt; null when no task could be priced. */
  totalUsd: number | null
  /** Every attempt one after another (the queue may run some side by side). */
  totalMs: number | null
  /** How many of the rounds fit in the cost budget at the estimate; null when there is no cost budget or no price. */
  roundsInBudget: number | null
  /** UI copy. */
  notes: string[]
}

export interface TrialWorkflow {
  id: string
  name: string
  engine: WorkflowEngine
}

/** `<home>/lab/<trialId>/trial.json`. */
export interface TrialRecord {
  schemaVersion: 1
  trialId: string
  name: string
  createdAt: number
  state: TrialState
  stop?: { reason: TrialStopReason; text: string; at: number }
  endedAt?: number
  workflows: TrialWorkflow[]
  tasks: TrialTask[]
  repeats: number
  budget: TrialBudget
  overrides?: RunOverrides
  /**
   * Where each task's attempts start: a new prompt's from one snapshot of its folder taken at the start (held by a ref
   * named `ref` in the folder's shadow until the trial ends); a replay's from the replayed run's own starting snapshot
   * (held by that run, which is pinned).
   */
  starts: { tree: string; commit: string; folderKey: string; ref?: string }[]
  estimate: TrialEstimate
  attempts: TrialAttempt[]
  picks: TrialPick[]
  /** When the starting refs were dropped. */
  cleanedAt?: number
}

/** The mean and spread of one measure across a workflow's attempts. `sd`: the sample standard deviation. */
export interface Stat {
  n: number
  mean: number | null
  sd: number | null
  min: number | null
  max: number | null
}

export interface TrialWorkflowResult {
  workflow: string
  name: string
  attempts: number
  /** Attempts that ended and count. */
  ended: number
  finished: number
  /** Attempts the trial itself stopped: in none of the figures here. */
  cut: number
  /** Share of checks passed per attempt, 0 to 1. */
  checkRate: Stat
  openFindings: Stat
  wrongFindings: Stat
  costUsd: Stat
  wallMs: Stat
  /** Rounds where the person picked this workflow's attempt, out of the rounds they picked in. */
  picked: number
  judged: number
  wins: number
  losses: number
  ties: number
  /** At least TRIAL_ENOUGH_REPEATS ended attempts on every task. */
  enough: boolean
}

/** Two workflows' attempts at the same task in the same repeat, compared. `a` and `b` in the trial's order. */
export interface TrialPair {
  a: string
  b: string
  aWins: number
  bWins: number
  ties: number
  /** Of those, decided by the person's pick (the rest by the checks, then the open findings). */
  byPick: number
}

export interface TrialResults {
  workflows: TrialWorkflowResult[]
  pairs: TrialPair[]
  /** Rounds with at least two ended attempts that count. */
  compared: number
}

/** `lab.get`: the record with what it says. */
export interface TrialView extends TrialRecord {
  results: TrialResults
  /** What the attempts have cost so far (null: none was priced). */
  spentUsd: number | null
  /** The folder "Use by default" writes to for this project (every task is in it); null: tasks in several folders. */
  projectFolder: string | null
}

/** `lab.list`: one line per trial, newest first. */
export interface TrialLine {
  trialId: string
  name: string
  createdAt: number
  state: TrialState
  workflows: TrialWorkflow[]
  tasks: number
  repeats: number
  attempts: number
  ended: number
  stop?: TrialRecord['stop']
}

/** `lab.pastRuns` lists at most this many runs. */
export const PAST_RUNS_MAX = 20

/** `lab.pastRuns`: past runs a trial can replay from where they began, newest first, and the ones suggested. */
export interface TrialPastRuns {
  runs: BatchPlanItem[]
  /** The batch chooser's pick: one of each kind of task where there is one, up to the task limit. */
  suggested: string[]
}

/** `lab.setDefaultFromTrial`: make one of the trial's workflows (or the Built-in) the one runs use. */
export interface TrialSetDefaultRequest {
  trialId: string
  /** One of the trial's workflows, or `builtin`. */
  workflow: string
  scope: 'user' | 'project'
}

/** `lab.pick`: the person's pick in one round (null: none of them). */
export interface TrialPickRequest {
  trialId: string
  task: number
  repeat: number
  attemptId: string | null
}

export const LAB_TEXT = {
  notApplied:
    'A trial attempt is not applied: it is there to be compared. Open it, preview it, or save it as a patch.',
  replayNote:
    'The original run’s answers and research are carried over, so every attempt starts from the same inputs.',
  workflowsCount: `A trial compares ${TRIAL_WORKFLOWS_MIN} to ${TRIAL_WORKFLOWS_MAX} workflows.`,
  workflowsTwice: 'A trial names each workflow once.',
  tasksCount: `A trial needs 1 to ${TRIAL_TASKS_MAX} tasks.`,
  repeats: `Repeats go from ${TRIAL_REPEATS_MIN} to ${TRIAL_REPEATS_MAX}.`,
  budget: 'A budget is a positive number, or no limit.',
  noTask: 'A new task needs a folder and some words.',
  unknownWorkflow: (id: string): string => `There is no workflow "${id}".`,
  brokenWorkflow: (name: string, why: string): string => `The workflow "${name}" cannot run: ${why}`,
  notFound: 'That trial is not here any more.',
  notRunning: 'This trial is not running.',
  stoppedByPerson: 'You stopped the trial.',
  overCost: (usd: string): string => `The trial reached its cost budget of ${usd}.`,
  nextOverCost: (usd: string): string =>
    `The next round would go over the trial's cost budget of ${usd}, so it was not started.`,
  overTime: (minutes: number): string => `The trial reached its time budget of ${minutes} minutes.`,
  skippedStop: 'Not run: the trial stopped first.',
  notCounted: 'Not counted: the trial stopped it before it finished',
  removedFromQueue: 'Not run: it was taken out of the queue.',
  notStarted: (why: string): string => `Could not start. ${why}`,
  pickNotEnded: 'Every attempt in that round has to end before you pick.',
  pickNotInRound: 'That attempt is not in that round.',
  pickNotCounted: 'The trial stopped that attempt before it finished, so it cannot be picked.',
  defaultNotInTrial: 'That workflow is not one of this trial’s.',
  defaultNoProject: 'This trial’s tasks are in several folders, so there is no one project to set it for.',
  unattended:
    'Attempts ask no questions and skip the plan approval, and findings go straight to Fix. A step that still needs you (a research choice, a trust ask) waits for you as in any queued run.',
  throughQueue:
    'Attempts go through each folder’s queue, one round at a time: tasks already waiting there run first, and the queue’s own limits and schedule apply.',
  noPrice: 'Some tasks have no price yet, so the total leaves them out.',
  fewRepeats: `With fewer than ${TRIAL_ENOUGH_REPEATS} repeats, a difference between workflows is likely chance.`,
} as const

// ---- scoring and aggregation (pure) ------------------------------------------------------------------------------

/** The share of an attempt's checks that passed; null when none ran. */
export function checkRate(s: Pick<AttemptScore, 'checks'>): number | null {
  return s.checks.total > 0 ? s.checks.passed / s.checks.total : null
}

/** The mean, sample standard deviation (null under two values) and range of the values that are numbers. */
export function stat(values: readonly (number | null | undefined)[]): Stat {
  const xs = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  const n = xs.length
  if (n === 0) return { n: 0, mean: null, sd: null, min: null, max: null }
  const mean = xs.reduce((a, b) => a + b, 0) / n
  const sd = n < 2 ? null : Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1))
  return { n, mean, sd, min: Math.min(...xs), max: Math.max(...xs) }
}

/**
 * One attempt against another in the same round, without a pick: a finished run beats one that did not finish; then
 * the higher share of checks passed (an attempt whose checks ran beats one whose checks did not); then fewer open
 * findings. Anything else is a tie. Cost and time are reported, never used to decide.
 */
export function compareScores(a: AttemptScore, b: AttemptScore): 'a' | 'b' | 'tie' {
  if (a.finished !== b.finished) return a.finished ? 'a' : 'b'
  const [ra, rb] = [checkRate(a), checkRate(b)]
  if (ra !== null || rb !== null) {
    if (ra === null) return 'b'
    if (rb === null) return 'a'
    if (Math.abs(ra - rb) > 1e-9) return ra > rb ? 'a' : 'b'
  }
  const [fa, fb] = [a.openFindings, b.openFindings]
  if (fa !== null && fb !== null && fa !== fb) return fa < fb ? 'a' : 'b'
  return 'tie'
}

const roundKey = (task: number, repeat: number): string => `${task}/${repeat}`

/** What the trial's attempts say per workflow, and pair by pair (an attempt the trial stopped is left out). */
export function trialResults(
  rec: Pick<TrialRecord, 'workflows' | 'tasks' | 'attempts' | 'picks'>,
): TrialResults {
  const picks = new Map(rec.picks.map((p) => [roundKey(p.task, p.repeat), p]))
  const scored = rec.attempts.filter(countedAttempt)
  const rounds = new Map<string, (TrialAttempt & { score: AttemptScore })[]>()
  for (const a of scored) {
    const k = roundKey(a.task, a.repeat)
    rounds.set(k, [...(rounds.get(k) ?? []), a])
  }
  const order = rec.workflows.map((w) => w.id)
  const pairs = new Map<string, TrialPair>()
  const record = new Map<
    string,
    { wins: number; losses: number; ties: number; picked: number; judged: number }
  >(order.map((id) => [id, { wins: 0, losses: 0, ties: 0, picked: 0, judged: 0 }]))
  let compared = 0
  for (const [k, list] of rounds) {
    if (list.length < 2) continue
    compared++
    const pick = picks.get(k)
    if (pick !== undefined) {
      for (const a of list) {
        const r = record.get(a.workflow)
        if (r === undefined) continue
        r.judged++
        if (pick.attemptId === a.id) r.picked++
      }
    }
    const sorted = [...list].sort((x, y) => order.indexOf(x.workflow) - order.indexOf(y.workflow))
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const [x, y] = [
          sorted[i] as TrialAttempt & { score: AttemptScore },
          sorted[j] as TrialAttempt & {
            score: AttemptScore
          },
        ]
        const pk = `${x.workflow}\u0000${y.workflow}`
        let p = pairs.get(pk)
        if (p === undefined) {
          p = { a: x.workflow, b: y.workflow, aWins: 0, bWins: 0, ties: 0, byPick: 0 }
          pairs.set(pk, p)
        }
        let w: 'a' | 'b' | 'tie'
        // The person's pick decides a round they picked in: the picked attempt beats every other, and "none of them"
        // leaves the rest tied.
        if (pick !== undefined) {
          p.byPick++
          w = pick.attemptId === x.id ? 'a' : pick.attemptId === y.id ? 'b' : 'tie'
        } else w = compareScores(x.score, y.score)
        const rx = record.get(x.workflow)
        const ry = record.get(y.workflow)
        if (w === 'a') {
          p.aWins++
          if (rx !== undefined) rx.wins++
          if (ry !== undefined) ry.losses++
        } else if (w === 'b') {
          p.bWins++
          if (ry !== undefined) ry.wins++
          if (rx !== undefined) rx.losses++
        } else {
          p.ties++
          if (rx !== undefined) rx.ties++
          if (ry !== undefined) ry.ties++
        }
      }
    }
  }
  const workflows: TrialWorkflowResult[] = rec.workflows.map((w) => {
    const mine = rec.attempts.filter((a) => a.workflow === w.id)
    const ended = mine.filter(countedAttempt)
    const perTask = rec.tasks.map((_t, i) => ended.filter((a) => a.task === i).length)
    const r = record.get(w.id) ?? { wins: 0, losses: 0, ties: 0, picked: 0, judged: 0 }
    return {
      workflow: w.id,
      name: w.name,
      attempts: mine.length,
      ended: ended.length,
      finished: ended.filter((a) => a.score.finished).length,
      cut: mine.filter((a) => a.status === 'ended' && a.cut === true).length,
      checkRate: stat(ended.map((a) => checkRate(a.score))),
      openFindings: stat(ended.map((a) => a.score.openFindings)),
      wrongFindings: stat(ended.map((a) => a.score.wrongFindings)),
      costUsd: stat(ended.map((a) => a.score.costUsd)),
      wallMs: stat(ended.map((a) => a.score.wallMs)),
      picked: r.picked,
      judged: r.judged,
      wins: r.wins,
      losses: r.losses,
      ties: r.ties,
      enough: perTask.length > 0 && perTask.every((n) => n >= TRIAL_ENOUGH_REPEATS),
    }
  })
  return { workflows, pairs: [...pairs.values()], compared }
}

/** What the attempts have cost so far: the ended ones' kept cost and the running ones' cost now. */
export function spentOf(
  attempts: readonly TrialAttempt[],
  live: (runId: string) => number | null,
): number | null {
  let total: number | null = null
  for (const a of attempts) {
    const c = a.status === 'ended' ? (a.score?.costUsd ?? null) : a.runId !== undefined ? live(a.runId) : null
    if (c !== null) total = (total ?? 0) + c
  }
  return total === null ? null : Math.round(total * 10_000) / 10_000
}
