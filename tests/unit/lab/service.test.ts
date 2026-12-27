// The Lab's service with fake runs and a fake queue: a trial checks every workflow on every task before anything is
// made, puts one round at a time in the queue, scores attempts as they end, and stops for its cost or time budget, a
// person, or an attempt that cannot start. Picks, the default's target and the scoreboard's attempts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DimFactoryError } from '@core/errors.ts'
import { homePaths } from '@core/home.ts'
import { LabService } from '@core/lab/service.ts'
import type { LabDeps } from '@core/lab/service.ts'
import { readTrial } from '@core/lab/store.ts'
import { silentLogger } from '@core/log.ts'
import type { FlowRunState } from '@core/flow/types.ts'
import type { LabRun } from '@core/lab/service.ts'
import type { PlannedAttempt } from '@core/match/rematch.ts'
import type { RunState } from '@core/supervisor/types.ts'
import type { QueueTask } from '@shared/factory.ts'
import type { RunStartRequest } from '@shared/ipc.ts'
import { LAB_TEXT } from '@shared/lab.ts'
import type { LabRef, TrialStartRequest } from '@shared/lab.ts'
import type { RunSummary } from '@shared/run.ts'
import { builtinWorkflow } from '@shared/workflow.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const TREE = 'a'.repeat(40)
const COMMIT = 'b'.repeat(40)
const FOLDER = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo'

interface World {
  svc: LabService
  home: string
  now: { t: number }
  planned: { req: RunStartRequest; labOf?: LabRef; tree: string }[]
  queue: Map<string, QueueTask>
  started: string[]
  removed: string[]
  stopped: string[]
  dropped: string[]
  timers: { fn: () => void; at: number }[]
  summaries: Map<string, RunSummary>
  states: Map<string, RunState>
  flowStates: Map<string, FlowRunState>
  /** Plan fails for this workflow. */
  refuse: Set<string>
  /** Make fails (the run cannot be made when its turn comes). */
  failMake: { on: boolean }
  end(runId: string, o?: { costUsd?: number; status?: RunSummary['status']; flow?: boolean }): Promise<void>
}

function world(o: { estimateUsd?: number | null } = {}): World {
  const home = mkdtempSync(join(tmpdir(), 'dim-lab-unit-'))
  dirs.push(home)
  // A copy of the Built-in with one change, as a user workflow.
  mkdirSync(join(home, 'workflows'), { recursive: true })
  const plain = { ...builtinWorkflow(), id: 'plain', name: 'Plain close', basedOn: 'builtin' }
  writeFileSync(join(home, 'workflows', 'plain.json'), JSON.stringify(plain, null, 2))
  // A workflow only the Flow engine runs: a custom agent between start and end.
  mkdirSync(join(home, 'agents'), { recursive: true })
  mkdirSync(join(home, 'prompts'), { recursive: true })
  writeFileSync(
    join(home, 'agents', 'writer.json'),
    JSON.stringify({
      id: 'writer',
      name: 'Writer',
      role: 'implement',
      version: 1,
      promptTemplate: 'agent-writer',
    }),
  )
  writeFileSync(join(home, 'prompts', 'agent-writer.md'), 'MARK-WRITER\n\n{{task}}\n')
  const notes = {
    id: 'notes',
    version: 1,
    name: 'Notes flow',
    nodes: [
      { id: 'start', kind: 'start', position: { x: 0, y: 0 } },
      {
        id: 'writer',
        kind: 'agent',
        agent: 'writer',
        state: 'auto',
        output: 'none',
        position: { x: 200, y: 0 },
      },
      { id: 'end', kind: 'end', position: { x: 400, y: 0 } },
    ],
    edges: [
      { id: 'e0', from: 'start', to: 'writer' },
      { id: 'e1', from: 'writer', to: 'end' },
    ],
  }
  writeFileSync(join(home, 'workflows', 'notes.json'), JSON.stringify(notes, null, 2))
  const w: Omit<World, 'svc' | 'end'> = {
    home,
    now: { t: 1_800_000_000_000 },
    planned: [],
    queue: new Map(),
    started: [],
    removed: [],
    stopped: [],
    dropped: [],
    timers: [],
    summaries: new Map(),
    states: new Map(),
    flowStates: new Map(),
    refuse: new Set(),
    failMake: { on: false },
  }
  let runNo = 0
  let taskNo = 0
  const summary = (runId: string, over: Partial<RunSummary> = {}): RunSummary => ({
    runId,
    displayNo: Number(runId.slice(-2)),
    folder: FOLDER,
    folderKey: 'k',
    title: 't',
    status: 'running',
    phase: 'implementing',
    profile: 'balanced',
    auto: false,
    isolation: 'worktree',
    pinned: false,
    createdAt: w.now.t,
    progress: { tokens: 1, costUsd: 0, filesChanged: 1 },
    findings: { must: 0, should: 0 },
    steps: [],
    ...over,
  })
  const deps: LabDeps = {
    paths: homePaths(home),
    now: () => w.now.t,
    log: silentLogger,
    planRun: (req) => {
      if (w.refuse.has(req.workflow ?? '')) {
        return Promise.reject(new DimFactoryError('PREFLIGHT_BLOCKED', 'Codex is not signed in.'))
      }
      const planned: PlannedAttempt<LabRun> = {
        create: (extra) => {
          if (w.failMake.on) return Promise.reject(new Error('the folder is gone'))
          runNo++
          const runId = `20261129T1200${String(runNo).padStart(2, '0')}Z-00${String(runNo).padStart(2, '0')}`
          w.planned.push({
            req,
            ...(extra.labOf !== undefined ? { labOf: extra.labOf } : {}),
            tree: extra.copyFrom.tree,
          })
          const s = summary(runId, { labOf: extra.labOf as LabRef })
          w.summaries.set(runId, s)
          return Promise.resolve({
            runId,
            displayNo: s.displayNo,
            controller: { enqueue: () => Promise.resolve() } as never,
          })
        },
      }
      return Promise.resolve(planned)
    },
    planReplay: () => Promise.reject(new Error('no replays here')),
    snapshot: () => Promise.resolve({ tree: TREE, commit: COMMIT, folderKey: 'f'.repeat(16) }),
    dropStartRef: (_k, id) => {
      w.dropped.push(id)
      return Promise.resolve()
    },
    hasStart: () => Promise.resolve(true),
    runExists: () => Promise.resolve(false),
    summary: (runId) => w.summaries.get(runId),
    state: (runId) => Promise.resolve(w.states.get(runId)),
    flowState: (runId) => Promise.resolve(w.flowStates.get(runId)),
    smoke: () => Promise.resolve(null),
    estimate: () => Promise.resolve({ costUsd: o.estimateUsd === undefined ? 1 : o.estimateUsd, ms: 60_000 }),
    stopRun: (runId) => {
      w.stopped.push(runId)
      return Promise.resolve()
    },
    pin: () => Promise.resolve(),
    runs: () => [...w.summaries.values()],
    queue: {
      add: (folder, items) => {
        for (const i of items) {
          taskNo++
          const id = `t${String(taskNo).padStart(12, '0')}`
          w.queue.set(id, {
            id,
            task: i.task,
            title: i.task,
            lab: i.lab,
            source: { kind: 'manual' },
            addedAt: 0,
            status: 'pending',
          })
        }
        return Promise.resolve({
          folders: [{ folder, state: 'idle', tasks: [...w.queue.values()] }],
        } as never)
      },
      remove: (_f, id) => {
        w.removed.push(id)
        w.queue.delete(id)
        return Promise.resolve()
      },
      start: (folder) => {
        w.started.push(folder)
        return Promise.resolve()
      },
      task: (_f, id) => w.queue.get(id),
    },
    changed: () => undefined,
    setTimer: (fn, at) => {
      const t = { fn, at }
      w.timers.push(t)
      return () => {
        const i = w.timers.indexOf(t)
        if (i >= 0) w.timers.splice(i, 1)
      }
    },
    autoAdvance: true,
  }
  const svc = new LabService(deps)
  const end = async (
    runId: string,
    e: { costUsd?: number; status?: RunSummary['status']; flow?: boolean } = {},
  ): Promise<void> => {
    const s = w.summaries.get(runId)
    if (s === undefined) throw new Error(`no run ${runId}`)
    w.now.t += 60_000
    const done = {
      ...s,
      status: e.status ?? 'completed',
      endedAt: w.now.t,
      progress: { ...s.progress, costUsd: e.costUsd ?? 1 },
    }
    w.summaries.set(runId, done)
    if (e.flow === true) {
      // A Flow run: no classic state, its Flow state instead (a writer node, a passing check, two findings left).
      w.flowStates.set(runId, {
        runId,
        status: done.status,
        createdAt: s.createdAt,
        endedAt: w.now.t,
        folder: FOLDER,
        spentUsd: done.progress.costUsd,
        config: { agents: { writer: { step: 'implement' } } },
        order: ['writer#1'],
        insts: {
          'writer#1': {
            id: 'writer#1',
            node: 'writer',
            kind: 'agent',
            status: 'done',
            result: `Wrote ${runId}.`,
          },
        },
        findings: { bySource: { review: [] }, resolved: [], list: [{ id: 'F1' }, { id: 'F2' }] },
        verified: { commit: 'c', passed: true, results: [{ status: 'pass' }, { status: 'pass' }] },
      } as unknown as FlowRunState)
      svc.onSummary(done)
      await svc.settled()
      return
    }
    w.states.set(runId, {
      runId,
      status: done.status,
      createdAt: s.createdAt,
      endedAt: w.now.t,
      folder: FOLDER,
      steps: {
        implement: { status: 'done', activeMs: 1, result: `Built by ${runId}.` },
        fix: { status: 'skipped', activeMs: 0 },
        'verify:1': {
          status: 'done',
          activeMs: 1,
          verify: { phase: 'done', commands: [{ status: 'pass' }] },
        },
      },
    } as unknown as RunState)
    svc.onSummary(done)
    await svc.settled()
  }
  return { ...w, svc, end }
}

const prompt = (o: Partial<TrialStartRequest> = {}): TrialStartRequest => ({
  workflows: ['builtin', 'plain'],
  tasks: [{ kind: 'prompt', folder: FOLDER, task: 'add a --version flag' }],
  repeats: 2,
  budget: { maxCostUsd: null, maxMinutes: null },
  ...o,
})

/** The queue starts every pending Lab item it holds, in order. */
async function runQueue(w: World): Promise<string[]> {
  const runs: string[] = []
  for (const t of [...w.queue.values()]) {
    if (t.status !== 'pending' || t.lab === undefined) continue
    const r = await w.svc.startAttempt(t.lab)
    w.queue.set(t.id, { ...t, status: 'running', runId: r.runId })
    runs.push(r.runId)
  }
  return runs
}

describe('a trial', () => {
  it('checks every workflow on every task first, then runs one round at a time through the queue to the end', async () => {
    const w = world()
    const view = await w.svc.start(prompt())
    await w.svc.settled()
    expect(view).toMatchObject({ state: 'running', repeats: 2, name: 'Built-in against Plain close' })
    expect(view.workflows.map((x) => x.id)).toEqual(['builtin', 'plain'])
    expect(view.estimate).toMatchObject({ attempts: 4, rounds: 2, totalUsd: 4 })
    // Each workflow was planned on the task before anything was made, with the trial's layer and the workflow.
    expect(w.planned).toEqual([])
    // Round 1 is in the folder's queue, and the queue was started.
    expect([...w.queue.values()].map((t) => t.lab?.attemptId)).toEqual(['a1', 'a2'])
    expect(w.started).toEqual([FOLDER])
    let rec = await readTrial(homePaths(w.home), view.trialId)
    expect(rec?.attempts.map((a) => [a.id, a.status, a.queueTaskId !== undefined])).toEqual([
      ['a1', 'queued', true],
      ['a2', 'queued', true],
      ['a3', 'waiting', false],
      ['a4', 'waiting', false],
    ])

    const [r1, r2] = await runQueue(w)
    expect(w.planned.map((p) => [p.req.workflow, p.labOf?.attemptId, p.tree])).toEqual([
      ['builtin', 'a1', TREE],
      ['plain', 'a2', TREE],
    ])
    expect(w.planned[0]?.req.overrides).toMatchObject({
      passes: { plan: { clarify: false } },
      gates: { afterPlan: false, beforeFix: false },
      isolation: { mode: 'worktree', branch: 'none', worktree: { autoApply: false } },
    })
    await w.end(r1 as string, { costUsd: 0.5 })
    // The round is not over: the next one waits.
    expect(w.queue.size).toBe(2)
    await w.end(r2 as string, { costUsd: 0.7 })
    expect([...w.queue.values()].map((t) => t.lab?.attemptId)).toEqual(['a1', 'a2', 'a3', 'a4'])
    rec = await readTrial(homePaths(w.home), view.trialId)
    expect(rec?.attempts[0]).toMatchObject({
      status: 'ended',
      runId: r1,
      score: { finished: true, costUsd: 0.5, checks: { passed: 1, total: 1 }, closing: `Built by ${r1}.` },
    })

    const [r3, r4] = await runQueue(w)
    await w.end(r3 as string)
    await w.end(r4 as string, { status: 'failed' })
    const done = await w.svc.get(view.trialId)
    expect(done.state).toBe('done')
    expect(done.spentUsd).toBe(3.2)
    // The starting ref goes once the trial has ended.
    expect(w.dropped).toHaveLength(1)
    expect(done.cleanedAt).toBeDefined()
    // The second round went first to the other workflow: its second attempt (the Built-in's) failed.
    expect(done.attempts.map((a) => a.workflow)).toEqual(['builtin', 'plain', 'plain', 'builtin'])
    const builtinRow = done.results.workflows.find((r) => r.workflow === 'builtin')
    expect(builtinRow).toMatchObject({ attempts: 2, ended: 2, finished: 1, enough: false })
    expect(done.results.pairs).toEqual([{ a: 'builtin', b: 'plain', aWins: 0, bWins: 1, ties: 1, byPick: 0 }])
    expect(done.projectFolder).toBe(FOLDER)
    expect((await w.svc.list()).map((l) => [l.trialId, l.state, l.ended, l.attempts])).toEqual([
      [view.trialId, 'done', 4, 4],
    ])

    // The person's pick, once a round has ended, decides it.
    const picked = await w.svc.pick({ trialId: view.trialId, task: 0, repeat: 2, attemptId: 'a4' })
    expect(picked.results.pairs[0]).toMatchObject({ aWins: 1, bWins: 0, ties: 1, byPick: 1 })
    const scored = await w.svc.scoredAttempts()
    expect(scored).toHaveLength(4)
    expect(scored.filter((x) => x.judged).map((x) => [x.workflow.id, x.picked])).toEqual([
      ['plain', false],
      ['builtin', true],
    ])
  })

  it('refuses what is not a trial, and makes nothing when one workflow cannot run a task', async () => {
    const w = world()
    await expect(w.svc.start(prompt({ workflows: ['builtin'] }))).rejects.toThrow(LAB_TEXT.workflowsCount)
    await expect(w.svc.start(prompt({ workflows: ['builtin', 'builtin'] }))).rejects.toThrow(
      LAB_TEXT.workflowsTwice,
    )
    await expect(w.svc.start(prompt({ workflows: ['builtin', 'nope'] }))).rejects.toThrow(
      LAB_TEXT.unknownWorkflow('nope'),
    )
    await expect(w.svc.start(prompt({ repeats: 6 }))).rejects.toThrow(LAB_TEXT.repeats)
    await expect(w.svc.start(prompt({ budget: { maxCostUsd: 0, maxMinutes: null } }))).rejects.toThrow(
      LAB_TEXT.budget,
    )
    w.refuse.add('plain')
    await expect(w.svc.start(prompt())).rejects.toThrow('Plain close cannot run "add a --version flag"')
    expect(await w.svc.list()).toEqual([])
    expect(w.queue.size).toBe(0)
  })

  it('stops before a round that would go over the cost budget, and leaves the rest out', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ budget: { maxCostUsd: 3, maxMinutes: null } }))
    await w.svc.settled()
    const [r1, r2] = await runQueue(w)
    await w.end(r1 as string, { costUsd: 1 })
    await w.end(r2 as string, { costUsd: 1 })
    const v = await w.svc.get(view.trialId)
    expect(v.state).toBe('stopped')
    expect(v.stop).toMatchObject({ reason: 'cost', text: LAB_TEXT.nextOverCost('$3.00') })
    expect(v.attempts.map((a) => a.status)).toEqual(['ended', 'ended', 'skipped', 'skipped'])
    expect(v.attempts[2]?.reason).toBe(LAB_TEXT.skippedStop)
    expect(w.queue.size).toBe(2)
  })

  it('spending past the budget mid-round stops the attempts that are running', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ budget: { maxCostUsd: 2, maxMinutes: null } }))
    await w.svc.settled()
    const [r1, r2] = await runQueue(w)
    const s = w.summaries.get(r1 as string) as RunSummary
    const pricey = { ...s, progress: { ...s.progress, costUsd: 2.5 } }
    w.summaries.set(r1 as string, pricey)
    w.svc.onSummary(pricey)
    await w.svc.settled()
    expect(w.stopped.sort()).toEqual([r1, r2].sort())
    const v = await w.svc.get(view.trialId)
    expect(v.stop?.reason).toBe('cost')
    // The stopped runs still end, and are scored as not finished.
    await w.end(r1 as string, { status: 'cancelled', costUsd: 2.5 })
    expect((await w.svc.get(view.trialId)).attempts[0]?.score?.finished).toBe(false)
    // ...but the trial stopped it, so it is no loss: the attempt that finished before the Stop reached it wins nothing.
    await w.end(r2 as string, { costUsd: 1 })
    const done = await w.svc.get(view.trialId)
    expect(done.attempts.slice(0, 2).map((a) => a.cut)).toEqual([true, undefined])
    expect(done.results).toMatchObject({ pairs: [], compared: 0 })
    expect(done.results.workflows.map((r) => [r.workflow, r.ended, r.cut, r.wins, r.losses])).toEqual([
      ['builtin', 0, 1, 0, 0],
      ['plain', 1, 0, 0, 0],
    ])
    expect((await w.svc.scoredAttempts()).map((a) => a.workflow.id)).toEqual(['plain'])
    await expect(w.svc.pick({ trialId: view.trialId, task: 0, repeat: 1, attemptId: 'a1' })).rejects.toThrow(
      LAB_TEXT.pickNotCounted,
    )
  })

  it('the time budget stops it when it runs out', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ budget: { maxCostUsd: null, maxMinutes: 10 } }))
    await w.svc.settled()
    expect(w.timers).toHaveLength(1)
    expect(w.timers[0]?.at).toBe(view.createdAt + 10 * 60_000)
    const [r1] = await runQueue(w)
    w.now.t = view.createdAt + 10 * 60_000
    w.timers[0]?.fn()
    await w.svc.settled()
    const v = await w.svc.get(view.trialId)
    expect(v.stop).toMatchObject({ reason: 'time', text: LAB_TEXT.overTime(10) })
    expect(w.stopped).toContain(r1)
  })

  it('a person stops it: queued attempts leave the queue, running ones stop', async () => {
    const w = world()
    const view = await w.svc.start(prompt())
    await w.svc.settled()
    const first = [...w.queue.values()][0] as QueueTask
    const r = await w.svc.startAttempt(first.lab as LabRef)
    const v = await w.svc.stop(view.trialId)
    await w.svc.settled()
    expect(v.stop).toMatchObject({ reason: 'person', text: LAB_TEXT.stoppedByPerson })
    expect(w.stopped).toEqual([r.runId])
    expect(w.removed).toHaveLength(1)
    expect(v.attempts.map((a) => a.status)).toEqual(['running', 'skipped', 'skipped', 'skipped'])
    await expect(w.svc.stop(view.trialId)).rejects.toThrow(LAB_TEXT.notRunning)
    // Nothing more starts.
    await expect(w.svc.startAttempt({ trialId: view.trialId, attemptId: 'a2' })).rejects.toThrow(
      LAB_TEXT.notRunning,
    )
  })

  it('an attempt that cannot be made when its turn comes stops the trial with why', async () => {
    const w = world()
    const view = await w.svc.start(prompt())
    await w.svc.settled()
    w.failMake.on = true
    const first = [...w.queue.values()][0] as QueueTask
    await expect(w.svc.startAttempt(first.lab as LabRef)).rejects.toThrow('the folder is gone')
    await w.svc.settled()
    const v = await w.svc.get(view.trialId)
    expect(v.state).toBe('stopped')
    expect(v.stop?.reason).toBe('error')
    expect(v.attempts[0]).toMatchObject({
      status: 'skipped',
      reason: LAB_TEXT.notStarted('the folder is gone'),
    })
  })

  it('a queued attempt taken out of the queue by hand is left out, and the trial goes on', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ repeats: 1 }))
    await w.svc.settled()
    const [a1, a2] = [...w.queue.values()] as [QueueTask, QueueTask]
    const r = await w.svc.startAttempt(a1.lab as LabRef)
    w.queue.delete(a2.id)
    await w.end(r.runId)
    const v = await w.svc.get(view.trialId)
    expect(v.attempts.map((a) => a.status)).toEqual(['ended', 'skipped'])
    expect(v.attempts[1]?.reason).toBe(LAB_TEXT.removedFromQueue)
    expect(v.state).toBe('done')
  })

  it('picks only in a round that has ended, and only its own attempts', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ repeats: 1 }))
    await w.svc.settled()
    await expect(w.svc.pick({ trialId: view.trialId, task: 0, repeat: 1, attemptId: 'a1' })).rejects.toThrow(
      LAB_TEXT.pickNotEnded,
    )
    const [r1, r2] = await runQueue(w)
    await w.end(r1 as string)
    await w.end(r2 as string)
    await expect(w.svc.pick({ trialId: view.trialId, task: 0, repeat: 1, attemptId: 'a9' })).rejects.toThrow(
      LAB_TEXT.pickNotInRound,
    )
    const v = await w.svc.pick({ trialId: view.trialId, task: 0, repeat: 1, attemptId: null })
    expect(v.picks).toEqual([{ task: 0, repeat: 1, attemptId: null, at: w.now.t }])
  })

  it('"Use by default" sets one of its workflows or the Built-in, for every project or the trial’s own', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ repeats: 1 }))
    await expect(w.svc.defaultTarget(view.trialId, 'plain', 'user')).resolves.toEqual({
      id: 'plain',
      scope: 'user',
    })
    await expect(w.svc.defaultTarget(view.trialId, 'plain', 'project')).resolves.toEqual({
      id: 'plain',
      scope: 'project',
      folder: FOLDER,
    })
    await expect(w.svc.defaultTarget(view.trialId, 'builtin', 'user')).resolves.toEqual({
      id: null,
      scope: 'user',
    })
    await expect(w.svc.defaultTarget(view.trialId, 'other', 'user')).rejects.toThrow(
      LAB_TEXT.defaultNotInTrial,
    )
  })

  it('takes a Flow workflow: its attempts are planned, made in their copies and scored from their Flow state', async () => {
    const w = world()
    const view = await w.svc.start(prompt({ workflows: ['builtin', 'notes'], repeats: 1 }))
    await w.svc.settled()
    expect(view.workflows).toEqual([
      { id: 'builtin', name: 'Built-in', engine: 'classic' },
      { id: 'notes', name: 'Notes flow', engine: 'flow' },
    ])
    expect(view.name).toBe('Built-in against Notes flow')
    const [r1, r2] = await runQueue(w)
    // Both made from the trial's one snapshot, each with its attempt and the trial's layer (an isolated copy).
    expect(w.planned.map((p) => [p.req.workflow, p.labOf?.attemptId, p.tree])).toEqual([
      ['builtin', 'a1', TREE],
      ['notes', 'a2', TREE],
    ])
    expect(w.planned[1]?.req.overrides).toMatchObject({
      isolation: { mode: 'worktree', worktree: { autoApply: false } },
    })
    await w.end(r1 as string, { costUsd: 0.5 })
    await w.end(r2 as string, { costUsd: 0.3, flow: true })
    const done = await w.svc.get(view.trialId)
    expect(done.state).toBe('done')
    expect(done.attempts[1]).toMatchObject({
      workflow: 'notes',
      status: 'ended',
      runId: r2,
      score: {
        finished: true,
        costUsd: 0.3,
        checks: { passed: 2, total: 2, verify: { passed: 2, failed: 0 } },
        openFindings: 2,
        wrongFindings: null,
        closing: `Wrote ${r2}.`,
      },
    })
    expect(done.spentUsd).toBe(0.8)
    // The round compares the two, and the person's pick decides it.
    expect(done.results.compared).toBe(1)
    expect(done.results.pairs).toHaveLength(1)
    expect(done.results.workflows.map((r) => [r.workflow, r.ended, r.finished])).toEqual([
      ['builtin', 1, 1],
      ['notes', 1, 1],
    ])
    const picked = await w.svc.pick({ trialId: view.trialId, task: 0, repeat: 1, attemptId: 'a2' })
    expect(picked.results.pairs[0]).toMatchObject({ a: 'builtin', b: 'notes', bWins: 1, byPick: 1 })
    expect((await w.svc.scoredAttempts()).map((x) => [x.workflow.id, x.picked])).toEqual([
      ['builtin', false],
      ['notes', true],
    ])
  })

  it('what it would cost, before anything starts', async () => {
    const w = world({ estimateUsd: 0.5 })
    const e = await w.svc.estimate(prompt({ repeats: 3, budget: { maxCostUsd: 2, maxMinutes: null } }))
    expect(e).toMatchObject({ attempts: 6, rounds: 3, totalUsd: 3, roundsInBudget: 2 })
    expect(w.queue.size).toBe(0)
    expect(await w.svc.list()).toEqual([])
  })
})
