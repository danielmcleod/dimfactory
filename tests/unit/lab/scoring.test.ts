// The Workflow Lab's pure parts: an attempt's score from its run, the mean and spread per workflow, paired wins (the
// person's pick first, then finished, checks passed, findings left open), what has been spent, and the trial's plan
// (rounds, workflows taking turns at going first, the trial's layer of settings) and its budget rules.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  attemptChecks,
  attemptScore,
  flowAttemptChecks,
  flowAttemptScore,
  flowClosing,
  flowOpenFindings,
  openFindings,
  wrongFindings,
} from '@core/lab/score.ts'
import type { FlowRunState } from '@core/flow/types.ts'
import {
  committedUsd,
  labOverrides,
  nextRound,
  nextRoundDecision,
  planAttempts,
  roundUsd,
  roundsOf,
  stopNow,
  trialEstimate,
} from '@core/lab/plan.ts'
import type { RunState } from '@core/supervisor/types.ts'
import { LAB_TEXT, checkRate, compareScores, spentOf, stat, trialResults } from '@shared/lab.ts'
import type { AttemptScore, TrialAttempt, TrialRecord } from '@shared/lab.ts'
import type { PreviewSmokeView } from '@shared/preview.ts'

const score = (over: Partial<AttemptScore> = {}): AttemptScore => ({
  finished: true,
  checks: { passed: 3, total: 4 },
  openFindings: 1,
  wrongFindings: 0,
  costUsd: 0.5,
  wallMs: 60_000,
  ...over,
})

const ended = (
  id: string,
  workflow: string,
  task: number,
  repeat: number,
  s: Partial<AttemptScore> = {},
): TrialAttempt => ({ id, workflow, task, repeat, round: 0, status: 'ended', score: score(s) })

const trial = (
  attempts: TrialAttempt[],
  picks: TrialRecord['picks'] = [],
): Parameters<typeof trialResults>[0] => ({
  workflows: [
    { id: 'builtin', name: 'Built-in', engine: 'classic' },
    { id: 'plain', name: 'Plain close', engine: 'classic' },
  ],
  tasks: [{ kind: 'prompt', folder: 'C:\\work', task: 'add a flag', title: 'add a flag' }],
  attempts,
  picks,
})

describe('the mean and spread', () => {
  it('is the mean, the sample standard deviation and the range of the numbers there are', () => {
    expect(stat([])).toEqual({ n: 0, mean: null, sd: null, min: null, max: null })
    expect(stat([null, undefined])).toMatchObject({ n: 0, mean: null })
    expect(stat([2])).toEqual({ n: 1, mean: 2, sd: null, min: 2, max: 2 })
    const s = stat([1, 2, 3, null])
    expect(s).toMatchObject({ n: 3, mean: 2, min: 1, max: 3 })
    expect(s.sd).toBeCloseTo(1, 10)
  })

  it('a check rate is the share passed, or nothing when no check ran', () => {
    expect(checkRate(score())).toBe(0.75)
    expect(checkRate(score({ checks: { passed: 0, total: 0 } }))).toBeNull()
  })
})

describe('one attempt against another', () => {
  it('finished first, then the share of checks passed, then fewer open findings; cost never decides', () => {
    expect(compareScores(score(), score({ finished: false }))).toBe('a')
    expect(compareScores(score({ checks: { passed: 1, total: 4 } }), score())).toBe('b')
    expect(compareScores(score(), score({ checks: { passed: 0, total: 0 } }))).toBe('a')
    expect(compareScores(score({ openFindings: 0 }), score({ openFindings: 2 }))).toBe('a')
    expect(compareScores(score({ costUsd: 0.1 }), score({ costUsd: 9 }))).toBe('tie')
    expect(compareScores(score({ openFindings: null }), score({ openFindings: 3 }))).toBe('tie')
  })
})

describe('what the attempts say per workflow', () => {
  it('means and spreads across repeats, paired wins, and too few tries said plainly', () => {
    const r = trialResults(
      trial([
        ended('a1', 'builtin', 0, 1, { checks: { passed: 2, total: 4 }, costUsd: 1 }),
        ended('a2', 'plain', 0, 1, { checks: { passed: 4, total: 4 }, costUsd: 2 }),
        ended('a3', 'plain', 0, 2, { checks: { passed: 4, total: 4 }, costUsd: 3 }),
        ended('a4', 'builtin', 0, 2, { checks: { passed: 4, total: 4 }, costUsd: 1 }),
      ]),
    )
    const [b, p] = r.workflows
    expect(b).toMatchObject({
      workflow: 'builtin',
      attempts: 2,
      ended: 2,
      finished: 2,
      wins: 0,
      losses: 1,
      ties: 1,
    })
    expect(p).toMatchObject({ workflow: 'plain', wins: 1, losses: 0, ties: 1, enough: false })
    expect(b?.checkRate.mean).toBe(0.75)
    expect(b?.checkRate.sd).toBeCloseTo(Math.sqrt(0.125), 10)
    expect(p?.costUsd).toMatchObject({ mean: 2.5, min: 2, max: 3 })
    expect(r.pairs).toEqual([{ a: 'builtin', b: 'plain', aWins: 0, bWins: 1, ties: 1, byPick: 0 }])
    expect(r.compared).toBe(2)
  })

  it('the person’s pick decides the round they picked in; "none of them" leaves it tied', () => {
    const attempts = [
      ended('a1', 'builtin', 0, 1, { checks: { passed: 0, total: 4 } }),
      ended('a2', 'plain', 0, 1),
      ended('a3', 'builtin', 0, 2),
      ended('a4', 'plain', 0, 2),
    ]
    const r = trialResults(
      trial(attempts, [
        { task: 0, repeat: 1, attemptId: 'a1', at: 1 },
        { task: 0, repeat: 2, attemptId: null, at: 2 },
      ]),
    )
    expect(r.pairs[0]).toMatchObject({ aWins: 1, bWins: 0, ties: 1, byPick: 2 })
    expect(r.workflows[0]).toMatchObject({ picked: 1, judged: 2 })
    expect(r.workflows[1]).toMatchObject({ picked: 0, judged: 2 })
  })

  it('a round with one ended attempt compares nothing, and skipped attempts count as attempts only', () => {
    const r = trialResults(
      trial([
        ended('a1', 'builtin', 0, 1),
        { id: 'a2', workflow: 'plain', task: 0, repeat: 1, round: 0, status: 'skipped', reason: 'budget' },
      ]),
    )
    expect(r.pairs).toEqual([])
    expect(r.compared).toBe(0)
    expect(r.workflows[1]).toMatchObject({ attempts: 1, ended: 0, checkRate: { n: 0, mean: null } })
  })

  it('an attempt the trial stopped is in no comparison and no average, and is counted apart', () => {
    const r = trialResults(
      trial([
        ended('a1', 'builtin', 0, 1),
        { ...ended('a2', 'plain', 0, 1, { finished: false, costUsd: 9 }), cut: true },
        ended('a3', 'plain', 0, 2, { costUsd: 1 }),
      ]),
    )
    expect(r.pairs).toEqual([])
    expect(r.compared).toBe(0)
    expect(r.workflows[0]).toMatchObject({ wins: 0, losses: 0, cut: 0 })
    expect(r.workflows[1]).toMatchObject({ attempts: 2, ended: 1, finished: 1, losses: 0, cut: 1 })
    expect(r.workflows[1]?.costUsd).toMatchObject({ n: 1, mean: 1 })
    // What it cost was still spent.
    expect(spentOf([{ ...ended('a2', 'plain', 0, 1, { costUsd: 9 }), cut: true }], () => null)).toBe(9)
  })

  it('three repeats of every task are enough to tell', () => {
    const attempts = [1, 2, 3].flatMap((rep) => [
      ended(`b${rep}`, 'builtin', 0, rep),
      ended(`p${rep}`, 'plain', 0, rep),
    ])
    expect(trialResults(trial(attempts)).workflows.every((w) => w.enough)).toBe(true)
  })

  it('spent is the ended attempts’ kept cost plus the running ones’ cost now', () => {
    const attempts: TrialAttempt[] = [
      ended('a1', 'builtin', 0, 1, { costUsd: 0.25 }),
      { id: 'a2', workflow: 'plain', task: 0, repeat: 1, round: 0, status: 'running', runId: 'r2' },
      { id: 'a3', workflow: 'plain', task: 0, repeat: 2, round: 1, status: 'waiting' },
    ]
    expect(spentOf(attempts, () => 0.5)).toBe(0.75)
    expect(spentOf([attempts[2] as TrialAttempt], () => 1)).toBeNull()
  })
})

describe('an attempt’s score from its run', () => {
  const st = (o: object = {}): object => ({ status: 'done', activeMs: 1000, ...o })
  const base = (o: object = {}): RunState =>
    ({
      runId: 'r1',
      status: 'completed',
      outcome: 'clean',
      createdAt: 1000,
      endedAt: 61_000,
      folder: 'C:\\work',
      steps: {
        implement: st({ vendor: 'claude', result: 'Added the flag.' }),
        fix: st({ status: 'skipped', activeMs: 0 }),
        'verify:1': st({ verify: { phase: 'done', commands: [{ status: 'pass' }, { status: 'fail' }] } }),
      },
      ...o,
    }) as unknown as RunState
  const smoke = (o: Partial<PreviewSmokeView> = {}): PreviewSmokeView => ({
    sessionId: 's',
    runId: 'r1',
    at: 1,
    url: 'http://127.0.0.1:1',
    loaded: true,
    consoleErrors: [],
    failedLoads: [],
    thumbnail: null,
    screenshotPath: null,
    findings: [],
    ...o,
  })

  it('checks: the last Verify round, the page-load check and the acceptance verdicts it judged', () => {
    const s = base({
      acceptance: {
        criteria: [],
        results: { AC1: { status: 'met' }, AC2: { status: 'not-met' }, AC3: { status: 'unknown' } },
      },
    })
    expect(attemptChecks(s, smoke())).toEqual({
      passed: 3,
      total: 5,
      verify: { passed: 1, failed: 1 },
      pageLoad: true,
      acceptance: { met: 1, total: 2 },
    })
    // A page that loaded with console errors fails the check; another run's check is not this one's.
    expect(attemptChecks(base(), smoke({ consoleErrors: [{ text: 'x' } as never] })).pageLoad).toBe(false)
    expect(attemptChecks(base(), smoke({ runId: 'other' })).pageLoad).toBeUndefined()
  })

  it('open findings: the last Fix round’s, what the gate left out of one Fix, or every finding without Fix', () => {
    const f = (id: string, severity = 'must'): object => ({ id, severity })
    expect(openFindings(base())).toBeNull()
    const findings = { list: [f('x'), f('y', 'should'), f('z')], selected: ['x'], sources: {}, notes: [] }
    expect(openFindings(base({ findings }))).toBe(3)
    const fixed = base({ findings, steps: { ...base().steps, fix: st() } })
    expect(openFindings(fixed)).toBe(2)
    const wrong = { ...findings, wrong: { disputed: ['z'], wrong: ['z'] } }
    expect(openFindings(base({ findings: wrong, steps: { ...base().steps, fix: st() } }))).toBe(1)
    const looped = base({
      findings,
      fixLoop: {
        round: 2,
        rounds: [
          { status: 'done', open: [] },
          { status: 'done', open: [3] },
        ],
      },
    })
    expect(openFindings(looped)).toBe(1)
    expect(wrongFindings(base())).toBeNull()
    expect(wrongFindings(base({ findings: wrong, steps: { ...base().steps, fix: st() } }))).toBe(1)
  })

  it('the whole score: finished, cost, time on the clock and the closing words', () => {
    const s = attemptScore(
      base(),
      {
        status: 'completed',
        outcome: 'clean',
        progress: { tokens: 1, costUsd: 0.42, filesChanged: 1 },
        createdAt: 1000,
        endedAt: 61_000,
      },
      null,
    )
    expect(s).toEqual({
      finished: true,
      outcome: 'clean',
      checks: { passed: 1, total: 2, verify: { passed: 1, failed: 1 } },
      openFindings: null,
      wrongFindings: null,
      costUsd: 0.42,
      wallMs: 60_000,
      closing: 'Added the flag.',
    })
    expect(attemptScore(base({ status: 'cancelled' }), undefined, null)).toMatchObject({
      finished: false,
      costUsd: null,
    })
  })
})

describe('a Flow run’s attempt score', () => {
  const root = process.platform === 'win32' ? 'C:\\' : '/'
  const copy = join(root, 'home', 'worktrees', 'r1')
  const inst = (id: string, node: string, o: object = {}): object => ({
    id,
    node,
    n: 1,
    round: 1,
    kind: 'agent',
    status: 'done',
    retried: false,
    ...o,
  })
  const flow = (o: Partial<FlowRunState> = {}): FlowRunState =>
    ({
      runId: 'r1',
      status: 'completed',
      outcome: 'clean',
      createdAt: 1000,
      endedAt: 31_000,
      folder: join(root, 'work'),
      copy: { path: copy, tree: 'a'.repeat(40) },
      spentUsd: 0.3,
      config: {
        agents: {
          writer: { step: 'implement' },
          fixer: { step: 'fix' },
          reviewer: { step: 'review' },
        },
      },
      order: ['writer#1', 'reviewer#1', 'fixer#1', 'test#1'],
      insts: {
        'writer#1': inst('writer#1', 'writer', { result: 'Wrote it.' }),
        'reviewer#1': inst('reviewer#1', 'reviewer', { result: 'Looks fine.' }),
        'fixer#1': inst('fixer#1', 'fixer', { result: `Fixed ${join(copy, 'a.ts')}.` }),
        'test#1': inst('test#1', 'test', { kind: 'check' }),
      },
      findings: { bySource: {}, resolved: [], list: [] },
      verified: {
        commit: 'c',
        passed: false,
        results: [{ status: 'pass' }, { status: 'fail' }, { status: 'skipped' }],
      },
      ...o,
    }) as unknown as FlowRunState

  it('checks: its last verify round and the page-load check; open findings: its merged list, or none ran', () => {
    expect(flowAttemptChecks(flow(), null)).toEqual({ passed: 1, total: 2, verify: { passed: 1, failed: 1 } })
    expect(flowAttemptChecks(flow({ verified: undefined } as never), null)).toEqual({ passed: 0, total: 0 })
    expect(flowOpenFindings(flow())).toBeNull()
    const findings = { bySource: { reviewer: [] }, resolved: [], list: [{ id: 'F1' }, { id: 'F2' }] }
    expect(flowOpenFindings(flow({ findings } as never))).toBe(2)
    expect(
      flowOpenFindings(flow({ findings: { bySource: { reviewer: [] }, resolved: ['x'], list: [] } })),
    ).toBe(0)
  })

  it('the closing words are its last builder’s, paths made relative to its copy', () => {
    expect(flowClosing(flow())).toBe('Fixed a.ts.')
    const noFix = flow({ order: ['writer#1', 'reviewer#1'] })
    expect(flowClosing(noFix)).toBe('Wrote it.')
    expect(flowClosing(flow({ order: ['reviewer#1'] }))).toBeUndefined()
  })

  it('the whole score, as a classic run’s is read: no finding is ever judged wrong', () => {
    const s = flowAttemptScore(
      flow(),
      {
        status: 'completed',
        outcome: 'clean',
        progress: { tokens: 1, costUsd: 0.25, filesChanged: 1 },
        createdAt: 1000,
        endedAt: 31_000,
      },
      null,
    )
    expect(s).toEqual({
      finished: true,
      outcome: 'clean',
      checks: { passed: 1, total: 2, verify: { passed: 1, failed: 1 } },
      openFindings: null,
      wrongFindings: null,
      costUsd: 0.25,
      wallMs: 30_000,
      closing: 'Fixed a.ts.',
    })
    // Without a summary: the run's own status and spend.
    expect(flowAttemptScore(flow({ status: 'failed' }), undefined, null)).toMatchObject({
      finished: false,
      costUsd: 0.3,
    })
  })
})

describe('the trial’s plan', () => {
  it('rounds of one repeat of one task, every first repeat before a second, first place rotating', () => {
    const a = planAttempts(['w1', 'w2', 'w3'], 2, 2)
    expect(a).toHaveLength(12)
    expect(a.map((x) => x.id)).toEqual(Array.from({ length: 12 }, (_, i) => `a${i + 1}`))
    expect(a.map((x) => [x.round, x.task, x.repeat])).toEqual([
      [0, 0, 1],
      [0, 0, 1],
      [0, 0, 1],
      [1, 1, 1],
      [1, 1, 1],
      [1, 1, 1],
      [2, 0, 2],
      [2, 0, 2],
      [2, 0, 2],
      [3, 1, 2],
      [3, 1, 2],
      [3, 1, 2],
    ])
    expect(a.filter((x) => x.round === 0).map((x) => x.workflow)).toEqual(['w1', 'w2', 'w3'])
    expect(a.filter((x) => x.round === 1).map((x) => x.workflow)).toEqual(['w2', 'w3', 'w1'])
    expect(a.every((x) => x.status === 'waiting')).toBe(true)
    expect(roundsOf(a)).toBe(4)
  })

  it('the trial’s layer: an isolated copy that never applies, no questions, no gates; the workflow key is not kept', () => {
    expect(labOverrides({ profile: 'claude-only', workflow: 'x', gates: { afterPlan: true } })).toEqual({
      profile: 'claude-only',
      passes: { plan: { clarify: false } },
      gates: { afterPlan: false, beforeFix: false },
      isolation: { mode: 'worktree', branch: 'none', worktree: { autoApply: false } },
    })
  })

  it('the next round waits for the one going, and there is none once every attempt has its place', () => {
    const a = planAttempts(['w1', 'w2'], 1, 2)
    expect(nextRound(a)).toBe(0)
    const going = a.map((x, i) => (i === 0 ? { ...x, status: 'running' as const } : x))
    expect(nextRound(going)).toBe('busy')
    expect(nextRound(a.map((x) => ({ ...x, status: 'ended' as const })))).toBe('none')
    const half = a.map((x) => (x.round === 0 ? { ...x, status: 'ended' as const } : x))
    expect(nextRound(half)).toBe(1)
  })
})

describe('the budget', () => {
  const perTask = [{ costUsd: 1, ms: 60_000 }]
  const budget = { maxCostUsd: 3, maxMinutes: 30 }

  it('a round starts only when what is spent and expected, plus the round, fits', () => {
    const a = planAttempts(['w1', 'w2'], 1, 3)
    expect(roundUsd(a, 0, perTask)).toBe(2)
    expect(nextRoundDecision({ budget, startedAt: 0, now: 1, spentUsd: 0, nextUsd: 2 })).toEqual({ go: true })
    expect(nextRoundDecision({ budget, startedAt: 0, now: 1, spentUsd: 2, nextUsd: 2 })).toEqual({
      go: false,
      reason: 'cost',
      text: LAB_TEXT.nextOverCost('$3.00'),
    })
    expect(nextRoundDecision({ budget, startedAt: 0, now: 1, spentUsd: 3, nextUsd: null })).toMatchObject({
      go: false,
      reason: 'cost',
    })
    // No price for the next round: only what was spent can stop it.
    expect(nextRoundDecision({ budget, startedAt: 0, now: 1, spentUsd: 2.5, nextUsd: null })).toEqual({
      go: true,
    })
    expect(
      nextRoundDecision({
        budget: { maxCostUsd: null, maxMinutes: null },
        startedAt: 0,
        now: 1e12,
        spentUsd: 1e6,
        nextUsd: 1e6,
      }),
    ).toEqual({ go: true })
  })

  it('the time budget and spending past the cost budget stop what is running', () => {
    expect(stopNow({ budget, startedAt: 0, now: 30 * 60_000, spentUsd: 0 })).toEqual({
      go: false,
      reason: 'time',
      text: LAB_TEXT.overTime(30),
    })
    expect(stopNow({ budget, startedAt: 0, now: 1, spentUsd: 3.01 })).toMatchObject({
      go: false,
      reason: 'cost',
    })
    expect(stopNow({ budget, startedAt: 0, now: 1, spentUsd: null })).toEqual({ go: true })
  })

  it('what the started attempts are spending: the larger of their cost so far and their estimate', () => {
    const a: TrialAttempt[] = [
      ended('a1', 'w1', 0, 1, { costUsd: 0.5 }),
      { id: 'a2', workflow: 'w2', task: 0, repeat: 1, round: 0, status: 'running', runId: 'r2' },
      { id: 'a3', workflow: 'w1', task: 0, repeat: 2, round: 1, status: 'queued' },
      { id: 'a4', workflow: 'w2', task: 0, repeat: 2, round: 1, status: 'waiting' },
    ]
    expect(committedUsd(a, perTask, () => 1.5)).toBe(0.5 + 1.5 + 1)
    expect(committedUsd(a, perTask, () => 0.1)).toBe(0.5 + 1 + 1)
  })

  it('the estimate before the start: attempts, rounds, totals and how many rounds fit', () => {
    const e = trialEstimate({
      workflows: 2,
      repeats: 3,
      perTask,
      budget: { maxCostUsd: 5, maxMinutes: null },
    })
    expect(e).toMatchObject({ attempts: 6, rounds: 3, totalUsd: 6, totalMs: 360_000, roundsInBudget: 2 })
    expect(e.notes).toContain(LAB_TEXT.unattended)
    const unpriced = trialEstimate({
      workflows: 2,
      repeats: 1,
      perTask: [{ costUsd: null, ms: null }],
      budget: { maxCostUsd: 5, maxMinutes: null },
    })
    expect(unpriced).toMatchObject({ totalUsd: null, totalMs: null, roundsInBudget: null })
    expect(unpriced.notes).toEqual(expect.arrayContaining([LAB_TEXT.noPrice, LAB_TEXT.fewRepeats]))
  })
})
