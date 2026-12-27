// A trial's plan and its budget (pure). The attempts are laid out in rounds, one repeat of one task per round with one
// attempt per workflow: every task's first repeat comes before any second one, so a trial stopped early still has the
// same number of tries for each workflow. Within a round the workflows take turns at going first.
//
// The budget is checked before each round goes into the queue: a round starts only when what is spent and still
// expected, plus what the round is expected to cost, fits. Spending past the budget, or the time budget running out,
// stops the attempts that are running too.
import type { RunOverrides } from '../../shared/config-schema.ts'
import { LAB_TEXT } from '../../shared/lab.ts'
import type {
  AttemptEstimate,
  TrialAttempt,
  TrialBudget,
  TrialEstimate,
  TrialStopReason,
} from '../../shared/lab.ts'
import { deepMerge } from '../config/merge.ts'

/** The attempts of a trial, in the order they go into the queue. */
export function planAttempts(workflows: readonly string[], tasks: number, repeats: number): TrialAttempt[] {
  const out: TrialAttempt[] = []
  const k = workflows.length
  let round = 0
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (let task = 0; task < tasks; task++) {
      for (let i = 0; i < k; i++) {
        const workflow = workflows[(i + round) % k] as string
        out.push({ id: `a${out.length + 1}`, workflow, task, repeat, round, status: 'waiting' })
      }
      round++
    }
  }
  return out
}

/**
 * The trial's layer over each attempt's own settings: an isolated copy with no branch that never applies itself, no
 * questions (every attempt starts from the same words), no plan approval and no findings gate, so a trial runs while
 * nobody watches. Everything else is the workflow's.
 */
export function labOverrides(base: RunOverrides | undefined): RunOverrides {
  const layer: RunOverrides = {
    passes: { plan: { clarify: false } },
    gates: { afterPlan: false, beforeFix: false },
    isolation: { mode: 'worktree', branch: 'none', worktree: { autoApply: false } },
  }
  const { workflow: _w, ...rest } = base ?? {}
  void _w
  return deepMerge<RunOverrides>(rest, layer)
}

const money = (usd: number): string => `$${usd.toFixed(2)}`

/** The rounds' count. */
export function roundsOf(attempts: readonly TrialAttempt[]): number {
  return attempts.reduce((n, a) => Math.max(n, a.round + 1), 0)
}

/** One attempt's estimate (its task's). */
const estOf = (perTask: readonly AttemptEstimate[], a: TrialAttempt): AttemptEstimate =>
  perTask[a.task] ?? { costUsd: null, ms: null }

/** What a round is expected to cost; null when none of its tasks has a price. */
export function roundUsd(
  attempts: readonly TrialAttempt[],
  round: number,
  perTask: readonly AttemptEstimate[],
): number | null {
  let total: number | null = null
  for (const a of attempts) {
    if (a.round !== round) continue
    const c = estOf(perTask, a).costUsd
    if (c !== null) total = (total ?? 0) + c
  }
  return total
}

/**
 * What the attempts that started are spending: an ended one's cost, and for one still going the larger of what it has
 * spent and what it was expected to.
 */
export function committedUsd(
  attempts: readonly TrialAttempt[],
  perTask: readonly AttemptEstimate[],
  live: (runId: string) => number | null,
): number {
  let total = 0
  for (const a of attempts) {
    if (a.status === 'ended') total += a.score?.costUsd ?? 0
    else if (a.status === 'running' || a.status === 'queued') {
      const now = a.runId !== undefined ? (live(a.runId) ?? 0) : 0
      total += Math.max(now, estOf(perTask, a).costUsd ?? 0)
    }
  }
  return total
}

export type BudgetDecision = { go: true } | { go: false; reason: TrialStopReason; text: string }

/** May the next round start? (`spentUsd`: committedUsd; `nextUsd`: the round's estimate.) */
export function nextRoundDecision(o: {
  budget: TrialBudget
  startedAt: number
  now: number
  spentUsd: number
  nextUsd: number | null
}): BudgetDecision {
  const { budget } = o
  if (budget.maxMinutes !== null && o.now - o.startedAt >= budget.maxMinutes * 60_000) {
    return { go: false, reason: 'time', text: LAB_TEXT.overTime(budget.maxMinutes) }
  }
  if (budget.maxCostUsd !== null) {
    if (o.spentUsd >= budget.maxCostUsd) {
      return { go: false, reason: 'cost', text: LAB_TEXT.overCost(money(budget.maxCostUsd)) }
    }
    if (o.nextUsd !== null && o.spentUsd + o.nextUsd > budget.maxCostUsd) {
      return { go: false, reason: 'cost', text: LAB_TEXT.nextOverCost(money(budget.maxCostUsd)) }
    }
  }
  return { go: true }
}

/** Must the attempts that are running stop now? (`spentUsd`: what has actually been spent.) */
export function stopNow(o: {
  budget: TrialBudget
  startedAt: number
  now: number
  spentUsd: number | null
}): BudgetDecision {
  const { budget } = o
  if (budget.maxMinutes !== null && o.now - o.startedAt >= budget.maxMinutes * 60_000) {
    return { go: false, reason: 'time', text: LAB_TEXT.overTime(budget.maxMinutes) }
  }
  if (budget.maxCostUsd !== null && o.spentUsd !== null && o.spentUsd >= budget.maxCostUsd) {
    return { go: false, reason: 'cost', text: LAB_TEXT.overCost(money(budget.maxCostUsd)) }
  }
  return { go: true }
}

/** The estimate the setup shows before anything starts, from one attempt's estimate per task. */
export function trialEstimate(o: {
  workflows: number
  repeats: number
  perTask: readonly AttemptEstimate[]
  budget: TrialBudget
}): TrialEstimate {
  const attempts = planAttempts(
    Array.from({ length: o.workflows }, (_, i) => `w${i}`),
    o.perTask.length,
    o.repeats,
  )
  const rounds = roundsOf(attempts)
  let usd: number | null = null
  let ms: number | null = null
  let unpriced = false
  for (const a of attempts) {
    const e = estOf(o.perTask, a)
    if (e.costUsd !== null) usd = (usd ?? 0) + e.costUsd
    else unpriced = true
    if (e.ms !== null) ms = (ms ?? 0) + e.ms
  }
  let roundsInBudget: number | null = null
  if (o.budget.maxCostUsd !== null && usd !== null) {
    let spent = 0
    roundsInBudget = 0
    for (let r = 0; r < rounds; r++) {
      const next = roundUsd(attempts, r, o.perTask) ?? 0
      if (spent + next > o.budget.maxCostUsd) break
      spent += next
      roundsInBudget++
    }
  }
  const notes: string[] = [LAB_TEXT.unattended, LAB_TEXT.throughQueue]
  if (unpriced) notes.push(LAB_TEXT.noPrice)
  if (o.repeats < 3) notes.push(LAB_TEXT.fewRepeats)
  return {
    attempts: attempts.length,
    rounds,
    perTask: o.perTask.map((e) => ({ ...e })),
    totalUsd: usd === null ? null : Math.round(usd * 100) / 100,
    totalMs: ms,
    roundsInBudget,
    notes,
  }
}

/** The round that goes next: the first with an attempt still waiting, once none is queued or running. */
export function nextRound(attempts: readonly TrialAttempt[]): number | 'busy' | 'none' {
  if (attempts.some((a) => a.status === 'queued' || a.status === 'running')) return 'busy'
  const waiting = attempts.filter((a) => a.status === 'waiting')
  if (waiting.length === 0) return 'none'
  return Math.min(...waiting.map((a) => a.round))
}
