// Limits and memory on Flow runs, through a real core and the fake Claude:
//   - the queue's per-run cost limit stops a Flow task, and the queue says why
//   - the run's own cost limit stops it, recorded in limit-stop.json
//   - a Flow task that completes leaves the queue finished: with commits off nothing is said about them, with commits on
//     the queue says that they are not made
//   - a Flow run that ended leaves memory a while later, still read from its files; removing one drops its controller
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import { readLimitStop } from '../../../src/core/factory/run-limits.ts'
import type { FlowRunState } from '../../../src/core/flow/types.ts'
import type { FolderQueueView } from '../../../src/shared/factory.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import { cleanup, hermeticEnv } from '../run/scenario.ts'
import { flowWorld, makeFlowScenario, workflowOf, writeAgent, writeWorkflowFile } from './flow-scenario.ts'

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

const over = (s: FlowRunState): boolean =>
  s.status === 'completed' || s.status === 'cancelled' || s.status === 'failed'

async function until<T>(get: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> {
  const end = Date.now() + 90_000
  for (;;) {
    const v = await get()
    if (v !== undefined) return v
    if (Date.now() > end) throw new Error(`never: ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

const QUIET = { gates: { afterPlan: false, beforeFix: false }, verify: { enabled: false } }

/** A writer, then a reviewer that takes `reviewMs` (time to be stopped in). */
async function boot(
  reviewMs: number,
  settings: Record<string, unknown> = {},
  o: { unloadFinishedAfterMs?: number; project?: Record<string, unknown> } = {},
): Promise<{ core: Core; home: string; folder: string }> {
  const sc = await makeFlowScenario({
    edit: [{ when: 'MARK-WRITER', write: { path: 'notes.txt', content: 'hello\n' }, text: 'WROTE' }],
    read: [{ when: 'MARK-REVIEWER', text: 'NO FINDINGS', sleepMs: reviewMs }],
  })
  const { home, folder } = await flowWorld(
    sc,
    o.project !== undefined ? { '.dimfactory/dimfactory.json': JSON.stringify(o.project) } : {},
  )
  dirs.push(sc.dir, home, folder)
  writeAgent(home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
  writeAgent(home, { id: 'reviewer', name: 'Reviewer', role: 'review' }, 'MARK-REVIEWER\n\n{{task}}\n')
  writeWorkflowFile(
    home,
    workflowOf(
      'two-steps',
      [
        { id: 'start', kind: 'start' },
        { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
        { id: 'reviewer', kind: 'agent', agent: 'reviewer', state: 'auto', output: 'none' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'writer'],
        ['writer', 'reviewer'],
        ['reviewer', 'end'],
      ],
    ),
  )
  // Added to the home's own settings, which name the fake CLI: without them a real one would be found and probed.
  const file = join(home, 'dimfactory.json')
  const own = JSON.parse(readFileSync(file, 'utf8')) as { vendors?: { claude?: { path?: string } } }
  if (own.vendors?.claude?.path === undefined) throw new Error('the home does not name the fake CLI')
  writeFileSync(
    file,
    JSON.stringify({ ...own, ...QUIET, profile: 'claude-only', workflow: 'two-steps', ...settings }),
  )
  const core = await createCore({
    home,
    host: { kind: 'app' },
    env: hermeticEnv(),
    unloadFinishedAfterMs: o.unloadFinishedAfterMs ?? 600_000,
  })
  cores.push(core)
  return { core, home, folder }
}

/** Queue one task and wait for the folder's queue to be as asked. */
async function queueOne(
  w: { core: Core; folder: string },
  as: (q: FolderQueueView) => boolean,
  what: string,
): Promise<FolderQueueView> {
  value(await w.core.invoke('queue.add', { folder: w.folder, tasks: [{ task: 'add a flag' }] }))
  value(await w.core.invoke('queue.start', { folders: [w.folder] }))
  return until(async () => {
    const q = value(await w.core.invoke('queue.get', undefined)).folders[0]
    return q !== undefined && as(q) ? q : undefined
  }, what)
}

const ended = (q: FolderQueueView): boolean =>
  q.tasks[0]?.runId !== undefined && !['pending', 'running', 'waiting'].includes(q.tasks[0].status)

describe('limits on Flow runs', () => {
  it('the queue’s cost limit stops a Flow task, and the queue says why', async () => {
    const w = await boot(60_000, { factory: { maxCostPerRunUsd: 0.000001 } })
    const q = await queueOne(w, (x) => ended(x) && x.state === 'paused', 'the task stopped at its limit')
    expect(q.pause?.reason).toBe('run-budget')
    const runId = q.tasks[0]?.runId as string
    expect(w.core.summary(runId)?.status).toBe('cancelled')
  }, 120_000)

  it('the run’s own cost limit stops it, and is recorded', async () => {
    const w = await boot(60_000)
    const { runId } = value(
      await w.core.invoke('runs.start', {
        folder: w.folder,
        task: 'add a flag',
        overrides: { limits: { maxCostUsd: 0.000001 } },
      }),
    )
    const s = await w.core.flowController(runId)?.waitFor(over, 60_000)
    expect(s?.status).toBe('cancelled')
    expect(await readLimitStop(join(w.home, 'runs', runId, 'limit-stop.json'))).toMatchObject({
      kind: 'cost',
    })
  }, 120_000)
})

describe('a queued Flow task’s changes', () => {
  it('commits off: the queue finishes without a word about them', async () => {
    const w = await boot(0)
    const q = await queueOne(w, ended, 'the task ended')
    expect(q.tasks[0]).toMatchObject({ status: 'done', outcome: 'clean' })
    // What the commit after the task would say comes with a later queue event.
    await new Promise((r) => setTimeout(r, 500))
    const after = value(await w.core.invoke('queue.get', undefined)).folders[0]
    expect(after).toMatchObject({ state: 'idle' })
    expect(after?.pause).toBeUndefined()
  }, 120_000)

  it('commits on: the queue says they are not committed', async () => {
    const w = await boot(0, {}, { project: { git: { commit: true } } })
    const q = await queueOne(w, (x) => x.state === 'paused', 'the queue paused')
    expect(q.pause?.reason, q.pause?.text).toBe('git')
    expect(q.pause?.text).toContain('Dim Factory cannot commit the changes of a Flow workflow yet.')
  }, 120_000)
})

describe('Flow runs in memory', () => {
  it('a run that ended is unloaded, reads the same from its files, and one that works stays', async () => {
    const w = await boot(0, {}, { unloadFinishedAfterMs: 1_500 })
    const { runId } = value(await w.core.invoke('runs.start', { folder: w.folder, task: 'add a flag' }))
    const c = w.core.flowController(runId)
    if (c === undefined) throw new Error('no Flow controller')
    await c.waitFor(over, 60_000)
    await c.settle(15_000)
    const loaded = value(await w.core.invoke('runs.get', { runId }))
    await until(
      () => (w.core.flowController(runId) === undefined && !w.core.bus.isOpen(runId) ? true : undefined),
      'the ended run unloaded',
    )
    expect(c.closed).toBe(true)
    const unloaded = value(await w.core.invoke('runs.get', { runId }))
    expect(unloaded.summary).toEqual(loaded.summary)
    expect(unloaded.lastSeq).toBe(loaded.lastSeq)
    expect(unloaded.flow).toEqual(loaded.flow)
    expect(w.core.summary(runId)).toEqual(loaded.summary)
  }, 120_000)

  it('a removed run leaves no controller behind', async () => {
    const w = await boot(0)
    const { runId } = value(await w.core.invoke('runs.start', { folder: w.folder, task: 'add a flag' }))
    const c = w.core.flowController(runId)
    await c?.waitFor(over, 60_000)
    await c?.settle(15_000)
    value(await w.core.invoke('runs.remove', { runIds: [runId] }))
    // Its folder is deleted once the Undo's ten seconds are over, its controller first.
    const dir = join(w.home, 'runs', runId)
    await until(() => (!existsSync(dir) ? true : undefined), 'the run folder deleted')
    expect(w.core.flowController(runId) === undefined).toBe(true)
    expect(c?.closed).toBe(true)
    expect(value(await w.core.invoke('runs.list', {})).items.map((r) => r.runId)).not.toContain(runId)
  }, 120_000)
})
