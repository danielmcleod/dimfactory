// A Workflow Lab trial through a real core (the fake Claude for the passes): two classic workflows (the Built-in and a
// copy of it) on one new task, two repeats each. The trial puts one round at a time in the folder's queue, the queue
// starts each attempt as an isolated run made from one snapshot of the folder, every run records its workflow and its
// attempt, none is applied (Apply is refused), the folder is untouched, and the results, the person's pick, the
// Scoreboard's grouping by workflow and "Use by default" (and back to the Built-in) work on what came out.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import type { RunOverrides } from '../../../src/shared/config-schema.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import { LAB_TEXT } from '../../../src/shared/lab.ts'
import type { TrialView } from '../../../src/shared/lab.ts'
import { builtinWorkflow } from '../../../src/shared/workflow.ts'
import { cleanup, hermeticEnv, makeHome, makeSandbox, makeScenario } from '../run/scenario.ts'

const cores: Core[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.shutdown()
  cleanup(...dirs.splice(0))
})

function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  return r.value
}

const VERSION = 'export const version = "1.0.0"\n'
const write = { path: 'src/version.ts', content: VERSION }

const overrides: RunOverrides = {
  profile: 'claude-only',
  isolation: { worktree: { install: 'never' } },
  verify: { enabled: false },
}

describe('A Workflow Lab trial (core + fake Claude)', () => {
  it('2 workflows x 1 task x 2 repeats, through the queue, never applied, then scored, picked and promoted', async () => {
    const four = <T>(x: T): T[] => [x, x, x, x]
    const sc = await makeScenario({
      plan: four({ recording: 'C06-plan-native-host' }),
      implement: four({ recording: 'C08a-session-id-implement', write }),
    })
    const { home } = await makeHome(sc)
    // A copy of the Built-in with one change: Security off.
    const careful = { ...builtinWorkflow(), id: 'careful', name: 'Careful', basedOn: 'builtin' }
    ;(careful.nodes.find((n) => n.id === 'security') as { state: string }).state = 'off'
    mkdirSync(join(home, 'workflows'), { recursive: true })
    writeFileSync(join(home, 'workflows', 'careful.json'), JSON.stringify(careful, null, 2))
    const folder = makeSandbox({ git: false })
    dirs.push(home, sc.dir, folder)
    const core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
    cores.push(core)

    const req = {
      workflows: ['builtin', 'careful'],
      tasks: [{ kind: 'prompt' as const, folder, task: 'add a --version flag' }],
      repeats: 2,
      budget: { maxCostUsd: null, maxMinutes: 60 },
      overrides,
    }
    const estimate = value(await core.invoke('lab.estimate', req))
    expect(estimate).toMatchObject({ attempts: 4, rounds: 2, roundsInBudget: null })
    expect(value(await core.invoke('lab.list'))).toEqual([])

    const started = value(await core.invoke('lab.start', req))
    expect(started).toMatchObject({ state: 'running', name: 'Built-in against Careful' })
    // The first round is in the folder's queue as two Lab items.
    const queue = value(await core.invoke('queue.get'))
    const items = queue.folders.flatMap((f) => f.tasks).filter((t) => t.lab !== undefined)
    expect(items.map((t) => t.lab?.attemptId).slice(0, 2)).toEqual(['a1', 'a2'])

    let view: TrialView = started
    for (let i = 0; i < 1200 && view.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 200))
      view = value(await core.invoke('lab.get', { trialId: started.trialId }))
    }
    expect(view.state, JSON.stringify(view.attempts)).toBe('done')
    expect(view.attempts.map((a) => [a.id, a.workflow, a.status])).toEqual([
      ['a1', 'builtin', 'ended'],
      ['a2', 'careful', 'ended'],
      ['a3', 'careful', 'ended'],
      ['a4', 'builtin', 'ended'],
    ])
    for (const a of view.attempts) {
      expect(a.score?.finished, a.reason).toBe(true)
      const runId = a.runId ?? ''
      const s = core.summary(runId)
      // Each attempt is its own isolated run with its workflow and its place in the trial, and it is not applied.
      expect(s?.labOf).toEqual({ trialId: started.trialId, attemptId: a.id })
      expect(s?.workflow?.id).toBe(a.workflow)
      expect(s?.worktree).toEqual({ state: 'kept', notApplied: true })
      const apply = await core.invoke('worktree.apply', { runId })
      expect(apply.ok).toBe(false)
      if (!apply.ok) expect(apply.error.message).toBe(LAB_TEXT.notApplied)
    }
    // Security ran only on the Built-in's attempts.
    const security = (runId: string): string | undefined =>
      core.summary(runId)?.steps.find((st) => st.key === 'security')?.status
    expect(security(view.attempts[1]?.runId ?? '')).not.toBe('done')
    // The folder was never touched.
    expect(() => readFileSync(join(folder, 'src', 'version.ts'), 'utf8')).toThrow()
    expect(view.cleanedAt).toBeDefined()

    // ---- results, a pick, the scoreboard ----
    expect(view.results.workflows.map((w) => [w.workflow, w.ended, w.finished, w.enough])).toEqual([
      ['builtin', 2, 2, false],
      ['careful', 2, 2, false],
    ])
    expect(view.results.compared).toBe(2)
    expect(view.results.pairs).toHaveLength(1)
    const picked = value(
      await core.invoke('lab.pick', { trialId: started.trialId, task: 0, repeat: 1, attemptId: 'a2' }),
    )
    expect(picked.results.workflows.find((w) => w.workflow === 'careful')).toMatchObject({
      picked: 1,
      judged: 1,
    })
    const board = value(await core.invoke('matches.scoreboard'))
    expect(board.workflows?.map((r) => [r.workflow, r.attempts, r.judged, r.picked])).toEqual(
      expect.arrayContaining([
        ['builtin', 2, 1, 0],
        ['careful', 2, 1, 1],
      ]),
    )
    expect(value(await core.invoke('lab.list')).map((l) => [l.trialId, l.state, l.ended])).toEqual([
      [started.trialId, 'done', 4],
    ])

    // ---- "Use by default", and back to the Built-in in one click ----
    expect(
      value(
        await core.invoke('lab.setDefaultFromTrial', {
          trialId: started.trialId,
          workflow: 'careful',
          scope: 'project',
        }),
      ),
    ).toEqual({ id: 'careful', source: 'project' })
    expect(value(await core.invoke('workflows.list', { folder })).default).toEqual({
      id: 'careful',
      source: 'project',
    })
    expect(
      value(
        await core.invoke('lab.setDefaultFromTrial', {
          trialId: started.trialId,
          workflow: 'builtin',
          scope: 'project',
        }),
      ),
    ).toEqual({ id: 'builtin', source: 'none' })
  }, 400_000)
})
