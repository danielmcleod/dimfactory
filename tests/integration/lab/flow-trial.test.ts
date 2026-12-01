// A Workflow Lab trial of the Built-in against a Flow workflow through a real core (the fake Claude for the passes):
// one new task, one repeat. The Flow workflow's attempt is a Flow run made in its own copy of the trial's snapshot,
// recorded with its attempt (`labOf`) and never applied: the folder is untouched, its checks run in the copy, and it is
// scored like the Built-in's (finished, checks, cost, wall time), so the round compares the two and the Scoreboard
// groups both by workflow.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import { grantTrust } from '../../../src/core/config/trust.ts'
import type { RunOverrides } from '../../../src/shared/config-schema.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import { LAB_TEXT } from '../../../src/shared/lab.ts'
import type { TrialView } from '../../../src/shared/lab.ts'
import { workflowOf, writeAgent, writeWorkflowFile } from '../flow/flow-scenario.ts'
import { cleanup, hermeticEnv, makeHome, makeSandbox, makeScenario } from '../run/scenario.ts'
import { CHECK_SCRIPT } from '../verify/helpers.ts'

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

const write = { path: 'src/version.ts', content: 'export const version = "1.0.0"\n' }

const overrides: RunOverrides = {
  profile: 'claude-only',
  isolation: { worktree: { install: 'never' } },
  verify: { enabled: true, commands: [{ name: 'check', run: ['node', 'check.mjs'] }] },
}

describe('A Workflow Lab trial with a Flow workflow (core + fake Claude)', () => {
  it('the Built-in against a Flow workflow: each in its own copy, never applied, both scored and compared', async () => {
    // Both builders take an editing pass's script (the Built-in's Implement, the Flow writer): each writes the file
    // the check wants. Reviewers find nothing, so Fix never runs.
    const sc = await makeScenario({
      plan: { recording: 'C06-plan-native-host' },
      implement: [
        { recording: 'C08a-session-id-implement', write },
        { recording: 'C08a-session-id-implement', write },
      ],
    })
    const { home } = await makeHome(sc)
    writeAgent(home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
    writeWorkflowFile(home, {
      ...workflowOf(
        'notes-flow',
        [
          { id: 'start', kind: 'start' },
          { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
          { id: 'test', kind: 'check', check: 'verify', state: 'on' },
          { id: 'end', kind: 'end' },
        ],
        [
          ['start', 'writer'],
          ['writer', 'test'],
          ['test', 'end'],
        ],
      ),
      name: 'Notes flow',
    })
    const folder = makeSandbox({ git: false })
    writeFileSync(join(folder, 'check.mjs'), CHECK_SCRIPT)
    dirs.push(home, sc.dir, folder)
    await grantTrust(
      folder,
      { kind: 'command', command: { kind: 'verify', argv: ['node', 'check.mjs'], cwdRel: '.' } },
      { home },
    )
    const core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
    cores.push(core)
    const list = value(await core.invoke('workflows.list', { folder }))
    expect(list.workflows.find((w) => w.workflow.id === 'notes-flow')?.engine).toBe('flow')

    const req = {
      workflows: ['builtin', 'notes-flow'],
      tasks: [{ kind: 'prompt' as const, folder, task: 'add a --version flag' }],
      repeats: 1,
      budget: { maxCostUsd: null, maxMinutes: 60 },
      overrides,
    }
    // The Flow workflow is no longer refused: the estimate and the start take it.
    expect(value(await core.invoke('lab.estimate', req))).toMatchObject({ attempts: 2, rounds: 1 })
    const started = value(await core.invoke('lab.start', req))
    expect(started).toMatchObject({ state: 'running', name: 'Built-in against Notes flow' })
    expect(started.workflows).toEqual([
      { id: 'builtin', name: 'Built-in', engine: 'classic' },
      { id: 'notes-flow', name: 'Notes flow', engine: 'flow' },
    ])

    let view: TrialView = started
    for (let i = 0; i < 1500 && view.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 200))
      view = value(await core.invoke('lab.get', { trialId: started.trialId }))
    }
    expect(view.state, JSON.stringify(view.attempts)).toBe('done')
    expect(view.attempts.map((a) => [a.id, a.workflow, a.status])).toEqual([
      ['a1', 'builtin', 'ended'],
      ['a2', 'notes-flow', 'ended'],
    ])
    for (const a of view.attempts) {
      const s = core.summary(a.runId ?? '')
      expect(s?.labOf).toEqual({ trialId: started.trialId, attemptId: a.id })
      expect(s?.workflow?.id).toBe(a.workflow)
      expect(s?.isolation).toBe('worktree')
      // Scored alike: finished, the check passed in its copy, a cost and a wall time.
      expect(a.score, a.reason).toMatchObject({ finished: true, checks: { passed: 1, total: 1 } })
      expect(a.score?.wallMs).toBeGreaterThanOrEqual(0)
      expect(a.score?.costUsd).not.toBeUndefined()
    }

    // The Flow attempt: a Flow run in its own copy, which holds the change; the folder never does.
    const flowRun = view.attempts[1]?.runId ?? ''
    expect(core.summary(flowRun)?.workflow?.engine).toBe('flow')
    const fs = core.flowController(flowRun)?.state
    expect(fs?.labOf).toEqual({ trialId: started.trialId, attemptId: 'a2' })
    expect(fs?.notes).toContain(LAB_TEXT.notApplied)
    const copy = fs?.copy?.path ?? ''
    expect(copy).toBe(join(home, 'worktrees', flowRun))
    expect(readFileSync(join(copy, 'src', 'version.ts'), 'utf8')).toBe(write.content)
    expect(existsSync(join(folder, 'src', 'version.ts'))).toBe(false)
    expect(view.attempts[1]?.score?.closing).toBeDefined()
    expect(view.cleanedAt).toBeDefined()

    // ---- results, a pick, the scoreboard ----
    expect(view.results.workflows.map((w) => [w.workflow, w.ended, w.finished])).toEqual([
      ['builtin', 1, 1],
      ['notes-flow', 1, 1],
    ])
    expect(view.results.compared).toBe(1)
    expect(view.results.pairs).toHaveLength(1)
    const picked = value(
      await core.invoke('lab.pick', { trialId: started.trialId, task: 0, repeat: 1, attemptId: 'a2' }),
    )
    expect(picked.results.pairs[0]).toMatchObject({ a: 'builtin', b: 'notes-flow', bWins: 1, byPick: 1 })
    const board = value(await core.invoke('matches.scoreboard'))
    expect(board.workflows?.map((r) => [r.workflow, r.attempts, r.judged, r.picked])).toEqual(
      expect.arrayContaining([
        ['builtin', 1, 1, 0],
        ['notes-flow', 1, 1, 1],
      ]),
    )
  }, 400_000)
})
