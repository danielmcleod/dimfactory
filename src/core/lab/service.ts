// The Workflow Lab: trials that compare 2 to 4 workflows on a few tasks, each task tried a few times per workflow.
//
// Starting one: every workflow is checked on every task first, exactly as runs.start would check the run (the same
// preflight, for an isolated copy made from a snapshot), and nothing is made unless all pass. A new prompt's attempts
// all start from one snapshot of its folder taken now (held by a ref named for it); a replayed run's start from that
// run's own starting snapshot (the run is pinned so it stays), with its answers and research carried over.
//
// Running: the attempts go through the folders' queues one round at a time (one repeat of one task, one attempt per
// workflow), so the queue's limits, schedule and day budget apply, and the trial's own budget is checked before each
// round: a round starts only when it fits, and spending past the budget or the time running out stops what is running.
// Each attempt is an ordinary isolated run that is never applied and never committed (`labOf`); its score is kept in
// the record when it ends, so the results outlive the runs. A Flow workflow's attempt is a Flow run working in its own
// copy of the same snapshot (app-core's createFlowRun), scored from its Flow state.
import { RUN_ID_PATTERN, newRunId } from '../../shared/ids.ts'
import type { RunStartRequest, RunStarted } from '../../shared/ipc.ts'
import type { QueueLabAttempt, QueueTask, QueueView } from '../../shared/factory.ts'
import {
  LAB_TEXT,
  PAST_RUNS_MAX,
  TRIAL_NAME_MAX,
  TRIAL_REPEATS_DEFAULT,
  TRIAL_REPEATS_MAX,
  TRIAL_REPEATS_MIN,
  TRIAL_TASKS_MAX,
  TRIAL_WORKFLOWS_MAX,
  TRIAL_WORKFLOWS_MIN,
  countedAttempt,
  spentOf,
  trialResults,
} from '../../shared/lab.ts'
import type {
  AttemptEstimate,
  LabRef,
  TrialAttempt,
  TrialBudget,
  TrialEstimate,
  TrialLine,
  TrialPastRuns,
  TrialPickRequest,
  TrialRecord,
  TrialStartRequest,
  TrialStopReason,
  TrialTask,
  TrialView,
  TrialWorkflow,
} from '../../shared/lab.ts'
import type { BatchPlanItem } from '../../shared/match.ts'
import type { PreviewSmokeView } from '../../shared/preview.ts'
import type { RunOverrides } from '../../shared/config-schema.ts'
import type { RunSummary } from '../../shared/run.ts'
import type { WorkflowScoredAttempt } from '../../shared/scoreboard.ts'
import { BUILTIN_WORKFLOW_ID } from '../../shared/workflow.ts'
import { deepMerge } from '../config/merge.ts'
import { DimFactoryError, errorMessage } from '../errors.ts'
import type { HomePaths } from '../home.ts'
import type { Logger } from '../log.ts'
import { chooseBatch } from '../match/batch.ts'
import { rematchUnavailable, startGoneText, startSnapOf } from '../match/eligible.ts'
import type { PlanStart, PlannedAttempt } from '../match/rematch.ts'
import { samePath } from '../real-path.ts'
import type { FlowRunState } from '../flow/types.ts'
import type { RunState } from '../supervisor/types.ts'
import { loadWorkflows } from '../workflows/workflows.ts'
import {
  committedUsd,
  labOverrides,
  nextRound,
  nextRoundDecision,
  planAttempts,
  roundUsd,
  stopNow,
  trialEstimate,
} from './plan.ts'
import { attemptScore, flowAttemptScore } from './score.ts'
import { listTrialIds, readTrial, writeTrial } from './store.ts'

/** A trial attempt's run as made: a classic run, or a Flow run in its own copy. `created` starts it. */
export interface LabRun {
  runId: string
  displayNo: number
  controller: { enqueue(body: { t: 'created' }): Promise<unknown> }
}

export interface LabDeps {
  paths: HomePaths
  now: () => number
  log: Logger
  /** runs.start up to its preflight, for a run whose copy is made from a snapshot (a Flow workflow's too). */
  planRun: PlanStart<LabRun>
  /** A finished run replayed on a workflow with `layer` over its own run settings (rematch.ts planWorkflowReplay). */
  planReplay: (
    runId: string,
    workflow: string,
    layer: (base: RunOverrides | undefined) => RunOverrides,
  ) => Promise<PlannedAttempt<LabRun>>
  /** A snapshot of the folder as it is now, held by a ref named `id` in the folder's shadow. */
  snapshot: (folder: string, id: string) => Promise<{ tree: string; commit: string; folderKey: string }>
  /** Drop that ref. */
  dropStartRef: (folderKey: string, id: string) => Promise<void>
  /** The run's starting snapshot is still in its folder's shadow. */
  hasStart: (src: RunState, commit: string) => Promise<boolean>
  /** Whether an id is taken by a run (the starting refs share the runs' namespace). */
  runExists: (id: string) => Promise<boolean>
  summary: (runId: string) => RunSummary | undefined
  /** A classic run's state (undefined for a Flow run). */
  state: (runId: string) => Promise<RunState | undefined>
  /** A Flow run's state (undefined for a classic run); an attempt of a Flow workflow is scored from it. */
  flowState?: (runId: string) => Promise<FlowRunState | undefined>
  /** The run's own page-load check, when one ran. */
  smoke: (runId: string) => Promise<PreviewSmokeView | null>
  /** One attempt's estimate as runs.start would run it. */
  estimate: (req: RunStartRequest) => Promise<AttemptEstimate>
  stopRun: (runId: string) => Promise<void>
  pin: (runId: string) => Promise<void>
  /** Every run in the history. */
  runs: () => RunSummary[]
  queue: {
    add: (folder: string, items: { task: string; lab: QueueLabAttempt }[]) => Promise<QueueView>
    remove: (folder: string, taskId: string) => Promise<void>
    /** Start the folder's queue (it may be idle or paused). */
    start: (folder: string) => Promise<void>
    task: (folder: string, taskId: string) => QueueTask | undefined
  }
  /** A trial's record changed: views read it again. */
  changed: (trialId: string) => void
  /** Call `fn` at the clock time `at`; answers how to cancel it. */
  setTimer: (fn: () => void, at: number) => () => void
  /** Go on with running trials as their attempts end (the app does; a command-line process does not). */
  autoAdvance: boolean
}

interface Resolved {
  workflows: TrialWorkflow[]
  tasks: TrialTask[]
  repeats: number
  budget: TrialBudget
  overrides?: RunOverrides
  name: string
  /** A replay's run state, by task index. */
  sources: Map<number, RunState>
}

const titleOf = (task: string): string => {
  const line = task.split('\n').find((l) => l.trim() !== '') ?? ''
  return line.trim().slice(0, 120)
}

const money = (usd: number): string => `$${usd.toFixed(2)}`

export class LabService {
  readonly #d: LabDeps
  /** One chain of changes per trial, so an ending attempt and a starting one never write over each other. */
  readonly #chains = new Map<string, Promise<unknown>>()
  readonly #timers = new Map<string, () => void>()
  /**
   * Work on the queue, done outside every trial's chain: the queue starts an attempt from inside its own edits
   * (startAttempt joins the trial's chain), so a chain that waited on the queue would wait on itself.
   */
  #after: Promise<void> = Promise.resolve()

  constructor(deps: LabDeps) {
    this.#d = deps
  }

  #detach(what: string, fn: () => Promise<void>): void {
    this.#after = this.#after
      .then(fn)
      .catch((err: unknown) => this.#d.log.warn(`lab: ${what} failed`, { err }))
  }

  /** Everything started so far has settled (the queue work included). For tests and shutdown. */
  async settled(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const after = this.#after
      await Promise.all([after, ...this.#chains.values()])
      if (after === this.#after && this.#chains.size === 0) return
    }
  }

  #serial<T>(trialId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#chains.get(trialId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => undefined)
    this.#chains.set(trialId, tail)
    void tail.then(() => {
      if (this.#chains.get(trialId) === tail) this.#chains.delete(trialId)
    })
    return next
  }

  async #record(trialId: string): Promise<TrialRecord> {
    const rec = RUN_ID_PATTERN.test(trialId) ? await readTrial(this.#d.paths, trialId) : null
    if (rec === null) throw new DimFactoryError('NOT_FOUND', LAB_TEXT.notFound)
    return rec
  }

  async #write(rec: TrialRecord): Promise<void> {
    await writeTrial(this.#d.paths, rec)
    this.#d.changed(rec.trialId)
  }

  // ---- what is asked for -------------------------------------------------------------------------------------------

  async #resolve(req: TrialStartRequest): Promise<Resolved> {
    const d = this.#d
    const ids = Array.isArray(req.workflows) ? req.workflows : []
    if (ids.length < TRIAL_WORKFLOWS_MIN || ids.length > TRIAL_WORKFLOWS_MAX) {
      throw new DimFactoryError('VALIDATION', LAB_TEXT.workflowsCount)
    }
    if (new Set(ids).size !== ids.length) throw new DimFactoryError('VALIDATION', LAB_TEXT.workflowsTwice)
    const asked = Array.isArray(req.tasks) ? req.tasks : []
    if (asked.length < 1 || asked.length > TRIAL_TASKS_MAX) {
      throw new DimFactoryError('VALIDATION', LAB_TEXT.tasksCount)
    }
    const repeats = req.repeats ?? TRIAL_REPEATS_DEFAULT
    if (!Number.isInteger(repeats) || repeats < TRIAL_REPEATS_MIN || repeats > TRIAL_REPEATS_MAX) {
      throw new DimFactoryError('VALIDATION', LAB_TEXT.repeats)
    }
    const positive = (v: number | null | undefined): boolean =>
      v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0)
    if (!positive(req.budget?.maxCostUsd) || !positive(req.budget?.maxMinutes)) {
      throw new DimFactoryError('VALIDATION', LAB_TEXT.budget)
    }
    const tasks: TrialTask[] = []
    const sources = new Map<number, RunState>()
    for (const t of asked) {
      if (t.kind === 'prompt') {
        if (typeof t.folder !== 'string' || t.folder.trim() === '' || t.task.trim() === '') {
          throw new DimFactoryError('VALIDATION', LAB_TEXT.noTask)
        }
        const task = t.task.replace(/\r\n?/g, '\n')
        tasks.push({
          kind: 'prompt',
          folder: t.folder,
          task,
          title: titleOf(task),
          ...(t.recipe !== undefined ? { recipe: t.recipe } : {}),
        })
        continue
      }
      const src = await d.state(t.runId).catch(() => undefined)
      if (src === undefined) throw new DimFactoryError('NOT_FOUND', `Run ${t.runId} is not here any more.`)
      const why = rematchUnavailable(src)
      if (why !== undefined) throw new DimFactoryError('VALIDATION', why)
      const start = startSnapOf(src)
      if (start === undefined || !(await d.hasStart(src, start.commit).catch(() => false))) {
        throw new DimFactoryError('VALIDATION', startGoneText(src))
      }
      sources.set(tasks.length, src)
      tasks.push({
        kind: 'replay',
        folder: src.folder,
        task: src.task,
        title: src.title !== '' ? src.title : titleOf(src.task),
        runId: src.runId,
        displayNo: src.displayNo,
      })
    }
    // Each workflow has to be there for every task's folder (a project's own copies are only in that folder).
    const workflows: TrialWorkflow[] = []
    const lists = new Map<string, Awaited<ReturnType<typeof loadWorkflows>>>()
    for (const t of tasks) {
      if (!lists.has(t.folder))
        lists.set(t.folder, await loadWorkflows({ home: d.paths.home, folder: t.folder }))
    }
    for (const id of ids) {
      let found: TrialWorkflow | undefined
      for (const list of lists.values()) {
        const v = list.workflows.find((w) => w.workflow.id === id)
        if (v === undefined) throw new DimFactoryError('VALIDATION', LAB_TEXT.unknownWorkflow(id))
        if (v.issues.length > 0) {
          throw new DimFactoryError(
            'VALIDATION',
            LAB_TEXT.brokenWorkflow(v.workflow.name, v.issues[0]?.message ?? 'it has problems'),
          )
        }
        found ??= { id, name: v.workflow.name, engine: v.engine }
      }
      if (found !== undefined) workflows.push(found)
    }
    const name =
      typeof req.name === 'string' && req.name.trim() !== ''
        ? req.name.trim().slice(0, TRIAL_NAME_MAX)
        : workflows.map((w) => w.name).join(' against ')
    return {
      workflows,
      tasks,
      repeats,
      budget: { maxCostUsd: req.budget.maxCostUsd ?? null, maxMinutes: req.budget.maxMinutes ?? null },
      ...(req.overrides !== undefined ? { overrides: req.overrides } : {}),
      name,
      sources,
    }
  }

  /** The request a new prompt's attempt is planned with. */
  #promptRequest(
    t: Extract<TrialTask, { kind: 'prompt' }>,
    workflow: string,
    overrides?: RunOverrides,
  ): RunStartRequest {
    return {
      folder: t.folder,
      task: t.task,
      workflow,
      overrides: labOverrides(overrides),
      ...(t.recipe !== undefined ? { recipe: t.recipe } : {}),
    }
  }

  /** A replay's layer: the trial's over the run's own settings, and no research (it is carried over). */
  #replayLayer(overrides?: RunOverrides): (base: RunOverrides | undefined) => RunOverrides {
    return (base) =>
      deepMerge<RunOverrides>(labOverrides(deepMerge<RunOverrides>(base ?? {}, overrides ?? {})), {
        passes: { plan: { research: false } },
      })
  }

  async #plan(
    r: Pick<Resolved, 'tasks' | 'overrides'>,
    task: number,
    workflow: string,
  ): Promise<PlannedAttempt<LabRun>> {
    const t = r.tasks[task] as TrialTask
    if (t.kind === 'prompt') return this.#d.planRun(this.#promptRequest(t, workflow, r.overrides))
    return this.#d.planReplay(t.runId, workflow, this.#replayLayer(r.overrides))
  }

  async #perTask(r: Resolved): Promise<AttemptEstimate[]> {
    const out: AttemptEstimate[] = []
    for (let i = 0; i < r.tasks.length; i++) {
      const t = r.tasks[i] as TrialTask
      if (t.kind === 'prompt') {
        const first = r.workflows[0]?.id ?? BUILTIN_WORKFLOW_ID
        out.push(
          await this.#d
            .estimate(this.#promptRequest(t, first, r.overrides))
            .catch(() => ({ costUsd: null, ms: null })),
        )
      } else {
        // What the original cost and took: a replay does the same task again.
        const s = this.#d.summary(t.runId)
        const src = r.sources.get(i)
        out.push({
          costUsd: s?.progress.costUsd ?? null,
          ms:
            s?.endedAt !== undefined
              ? s.endedAt - s.createdAt
              : src?.endedAt !== undefined
                ? src.endedAt - src.createdAt
                : null,
        })
      }
    }
    return out
  }

  /** What a trial would run and cost, before anything starts. */
  async estimate(req: TrialStartRequest): Promise<TrialEstimate> {
    const r = await this.#resolve(req)
    return trialEstimate({
      workflows: r.workflows.length,
      repeats: r.repeats,
      perTask: await this.#perTask(r),
      budget: r.budget,
    })
  }

  async #newId(taken: readonly string[]): Promise<string> {
    const d = this.#d
    for (let i = 0; i < 16; i++) {
      const id = newRunId(new Date(d.now()))
      if (taken.includes(id)) continue
      if (!(await d.runExists(id)) && (await readTrial(d.paths, id)) === null) return id
    }
    throw new DimFactoryError('INTERNAL', 'Dim Factory could not name the trial.')
  }

  /** Start a trial: every workflow checked on every task, the starting points, the record, and the first round. */
  async start(req: TrialStartRequest): Promise<TrialView> {
    const d = this.#d
    const r = await this.#resolve(req)
    // Nothing is made unless every attempt could start: a trial missing a workflow on one task compares nothing there.
    for (let t = 0; t < r.tasks.length; t++) {
      for (const w of r.workflows) {
        try {
          await this.#plan(r, t, w.id)
        } catch (err) {
          const task = r.tasks[t] as TrialTask
          throw new DimFactoryError(
            err instanceof DimFactoryError ? err.code : 'INTERNAL',
            `${w.name} cannot run "${task.title}": ${errorMessage(err)}`,
            ...(err instanceof DimFactoryError && err.details !== undefined
              ? [{ details: err.details }]
              : []),
          )
        }
      }
    }
    const perTask = await this.#perTask(r)
    const trialId = await this.#newId([])
    const taken = [trialId]
    const starts: TrialRecord['starts'] = []
    const refs: { folderKey: string; ref: string }[] = []
    try {
      for (let t = 0; t < r.tasks.length; t++) {
        const task = r.tasks[t] as TrialTask
        if (task.kind === 'prompt') {
          const ref = await this.#newId(taken)
          taken.push(ref)
          const snap = await d.snapshot(task.folder, ref)
          refs.push({ folderKey: snap.folderKey, ref })
          starts.push({ tree: snap.tree, commit: snap.commit, folderKey: snap.folderKey, ref })
        } else {
          const src = r.sources.get(t) as RunState
          const snap = startSnapOf(src)
          if (snap === undefined) throw new DimFactoryError('CONFLICT', startGoneText(src))
          starts.push({ tree: snap.tree, commit: snap.commit, folderKey: src.folderKey })
        }
      }
    } catch (err) {
      for (const x of refs) await d.dropStartRef(x.folderKey, x.ref).catch(() => undefined)
      throw err
    }
    for (const t of r.tasks) {
      if (t.kind === 'replay') {
        await d.pin(t.runId).catch((err: unknown) => d.log.warn('lab: a run could not be pinned', { err }))
      }
    }
    const rec: TrialRecord = {
      schemaVersion: 1,
      trialId,
      name: r.name,
      createdAt: d.now(),
      state: 'running',
      workflows: r.workflows,
      tasks: r.tasks,
      repeats: r.repeats,
      budget: r.budget,
      ...(r.overrides !== undefined ? { overrides: r.overrides } : {}),
      starts,
      estimate: trialEstimate({
        workflows: r.workflows.length,
        repeats: r.repeats,
        perTask,
        budget: r.budget,
      }),
      attempts: planAttempts(
        r.workflows.map((w) => w.id),
        r.tasks.length,
        r.repeats,
      ),
      picks: [],
    }
    await this.#write(rec)
    d.log.info('trial started', { trialId, workflows: r.workflows.map((w) => w.id), tasks: r.tasks.length })
    await this.#serial(trialId, () => this.#advance(trialId))
    this.#armTimer(rec)
    return this.get(trialId)
  }

  // ---- reading -----------------------------------------------------------------------------------------------------

  /**
   * Past runs a trial could replay, newest first, and the few the batch chooser would take (one of each kind of task
   * where there is one, cheapest first): runs that completed in the folder itself and whose start is still kept.
   */
  async pastRuns(): Promise<TrialPastRuns> {
    const d = this.#d
    const ended = d
      .runs()
      .filter((s) => s.status === 'completed' && s.endedAt !== undefined && s.matchOf === undefined)
      .filter((s) => s.labOf === undefined && s.isolation !== 'worktree')
      .sort((a, b) => b.createdAt - a.createdAt)
    const runs: BatchPlanItem[] = []
    for (const s of ended.slice(0, 60)) {
      if (runs.length >= PAST_RUNS_MAX) break
      const state = await d.state(s.runId).catch(() => undefined)
      if (state === undefined || rematchUnavailable(state) !== undefined) continue
      const start = startSnapOf(state)
      if (start === undefined || !(await d.hasStart(state, start.commit).catch(() => false))) continue
      runs.push({
        runId: s.runId,
        displayNo: s.displayNo,
        title: s.title,
        folder: s.folder,
        category: state.category ?? 'software',
        costUsd: s.progress.costUsd,
      })
    }
    return { runs, suggested: chooseBatch(runs, TRIAL_TASKS_MAX).map((i) => i.runId) }
  }

  #view(rec: TrialRecord): TrialView {
    const first = rec.tasks[0]?.folder
    const one = first !== undefined && rec.tasks.every((t) => samePath(t.folder, first))
    return {
      ...rec,
      results: trialResults(rec),
      spentUsd: spentOf(rec.attempts, (runId) => this.#d.summary(runId)?.progress.costUsd ?? null),
      projectFolder: one ? (first ?? null) : null,
    }
  }

  async get(trialId: string): Promise<TrialView> {
    return this.#view(await this.#record(trialId))
  }

  /** Every trial, newest first. */
  async list(): Promise<TrialLine[]> {
    const out: TrialLine[] = []
    for (const id of await listTrialIds(this.#d.paths)) {
      const rec = await readTrial(this.#d.paths, id)
      if (rec === null) continue
      out.push({
        trialId: rec.trialId,
        name: rec.name,
        createdAt: rec.createdAt,
        state: rec.state,
        workflows: rec.workflows,
        tasks: rec.tasks.length,
        repeats: rec.repeats,
        attempts: rec.attempts.length,
        ended: rec.attempts.filter((a) => a.status === 'ended').length,
        ...(rec.stop !== undefined ? { stop: rec.stop } : {}),
      })
    }
    return out
  }

  /** Every ended attempt of every trial that counts, for the Scoreboard's grouping by workflow. */
  async scoredAttempts(): Promise<WorkflowScoredAttempt[]> {
    const out: WorkflowScoredAttempt[] = []
    for (const id of await listTrialIds(this.#d.paths)) {
      const rec = await readTrial(this.#d.paths, id)
      if (rec === null) continue
      for (const a of rec.attempts) {
        if (!countedAttempt(a)) continue
        const pick = rec.picks.find((p) => p.task === a.task && p.repeat === a.repeat)
        out.push({
          trialId: rec.trialId,
          workflow: {
            id: a.workflow,
            name: rec.workflows.find((w) => w.id === a.workflow)?.name ?? a.workflow,
          },
          finished: a.score.finished,
          checks: { passed: a.score.checks.passed, total: a.score.checks.total },
          costUsd: a.score.costUsd,
          ms: a.score.wallMs,
          judged: pick !== undefined,
          picked: pick?.attemptId === a.id,
        })
      }
    }
    return out
  }

  /** The workflow "Use by default" sets, and where: the user's file, or the one project every task is in. */
  async defaultTarget(
    trialId: string,
    workflow: string,
    scope: 'user' | 'project',
  ): Promise<{ id: string | null; scope: 'user' | 'project'; folder?: string }> {
    const view = await this.get(trialId)
    if (workflow !== BUILTIN_WORKFLOW_ID && !view.workflows.some((w) => w.id === workflow)) {
      throw new DimFactoryError('VALIDATION', LAB_TEXT.defaultNotInTrial)
    }
    const id = workflow === BUILTIN_WORKFLOW_ID ? null : workflow
    if (scope === 'user') return { id, scope }
    if (view.projectFolder === null) throw new DimFactoryError('VALIDATION', LAB_TEXT.defaultNoProject)
    return { id, scope, folder: view.projectFolder }
  }

  // ---- the person -------------------------------------------------------------------------------------------------

  /** The person's pick in one round, once every attempt in it has ended (null: none of them). */
  pick(req: TrialPickRequest): Promise<TrialView> {
    return this.#serial(req.trialId, async () => {
      const rec = await this.#record(req.trialId)
      const round = rec.attempts.filter((a) => a.task === req.task && a.repeat === req.repeat)
      if (round.length === 0) throw new DimFactoryError('VALIDATION', LAB_TEXT.pickNotInRound)
      if (round.some((a) => a.status !== 'ended' && a.status !== 'skipped')) {
        throw new DimFactoryError('CONFLICT', LAB_TEXT.pickNotEnded)
      }
      if (req.attemptId !== null && !round.some((a) => a.id === req.attemptId && a.status === 'ended')) {
        throw new DimFactoryError('VALIDATION', LAB_TEXT.pickNotInRound)
      }
      if (round.some((a) => a.id === req.attemptId && a.cut === true)) {
        throw new DimFactoryError('VALIDATION', LAB_TEXT.pickNotCounted)
      }
      const picks = rec.picks.filter((p) => !(p.task === req.task && p.repeat === req.repeat))
      picks.push({ task: req.task, repeat: req.repeat, attemptId: req.attemptId, at: this.#d.now() })
      const next = { ...rec, picks }
      await this.#write(next)
      return this.#view(next)
    })
  }

  /** Stop a running trial: nothing more starts, and the attempts working now are stopped. */
  stop(trialId: string): Promise<TrialView> {
    return this.#serial(trialId, async () => {
      const rec = await this.#record(trialId)
      if (rec.state !== 'running') throw new DimFactoryError('CONFLICT', LAB_TEXT.notRunning)
      return this.#view(await this.#stop(rec, 'person', LAB_TEXT.stoppedByPerson))
    })
  }

  async #stop(rec: TrialRecord, reason: TrialStopReason, text: string): Promise<TrialRecord> {
    const d = this.#d
    const now = d.now()
    const attempts: TrialAttempt[] = []
    for (const a of rec.attempts) {
      const folder = rec.tasks[a.task]?.folder
      if (a.status === 'waiting') {
        attempts.push({ ...a, status: 'skipped', reason: LAB_TEXT.skippedStop })
      } else if (a.status === 'queued' && a.runId === undefined) {
        const taskId = a.queueTaskId
        if (folder !== undefined && taskId !== undefined) {
          this.#detach('removing a queued attempt', () => d.queue.remove(folder, taskId))
        }
        attempts.push({ ...a, status: 'skipped', reason: LAB_TEXT.skippedStop })
      } else {
        if (a.status === 'running' && a.runId !== undefined) {
          await d
            .stopRun(a.runId)
            .catch((err: unknown) => d.log.warn('lab: an attempt could not be stopped', { err }))
          // Marked now, kept when the run then ends as stopped (#ended): one that finished anyway counts.
          attempts.push({ ...a, cut: true })
        } else attempts.push(a)
      }
    }
    const next = await this.#cleaned({
      ...rec,
      state: 'stopped',
      stop: { reason, text, at: now },
      attempts,
      endedAt: now,
    })
    await this.#write(next)
    this.#disarm(rec.trialId)
    d.log.info('trial stopped', { trialId: rec.trialId, reason })
    return next
  }

  // ---- the queue and the runs ------------------------------------------------------------------------------------

  /** What a queued attempt is expected to cost (its task's estimate). */
  async estimateAttempt(l: QueueLabAttempt): Promise<number | null> {
    const rec = await readTrial(this.#d.paths, l.trialId)
    const a = rec?.attempts.find((x) => x.id === l.attemptId)
    return a !== undefined ? (rec?.estimate.perTask[a.task]?.costUsd ?? null) : null
  }

  /** The queue starts an attempt: its run is made in its own copy and started. */
  startAttempt(l: QueueLabAttempt): Promise<RunStarted> {
    return this.#serial(l.trialId, async () => {
      const d = this.#d
      const rec = await this.#record(l.trialId)
      const a = rec.attempts.find((x) => x.id === l.attemptId)
      if (a === undefined) throw new DimFactoryError('NOT_FOUND', LAB_TEXT.notFound)
      if (rec.state !== 'running' || a.status !== 'queued') {
        throw new DimFactoryError('CONFLICT', LAB_TEXT.notRunning)
      }
      const start = rec.starts[a.task]
      const labOf: LabRef = { trialId: rec.trialId, attemptId: a.id }
      let made
      try {
        if (start === undefined) throw new DimFactoryError('INTERNAL', 'The attempt has no starting point.')
        const planned = await this.#plan(rec, a.task, a.workflow)
        made = await planned.create({ labOf, copyFrom: { tree: start.tree } })
      } catch (err) {
        // An attempt that cannot start now (a vendor signed out, a folder gone) would not start in the next round
        // either: the trial stops and says why.
        const why = LAB_TEXT.notStarted(errorMessage(err))
        const skipped: TrialRecord = {
          ...rec,
          attempts: rec.attempts.map((x) => (x.id === a.id ? { ...x, status: 'skipped', reason: why } : x)),
        }
        await this.#stop(
          skipped,
          'error',
          `${rec.workflows.find((w) => w.id === a.workflow)?.name ?? a.workflow}: ${why}`,
        )
        throw err
      }
      const next: TrialRecord = {
        ...rec,
        attempts: rec.attempts.map((x) =>
          x.id === a.id
            ? { ...x, status: 'running', runId: made.runId, displayNo: made.displayNo, startedAt: d.now() }
            : x,
        ),
      }
      await this.#write(next)
      await made.controller.enqueue({ t: 'created' })
      d.log.info('trial attempt started', { trialId: rec.trialId, attempt: a.id, runId: made.runId })
      return { runId: made.runId, displayNo: made.displayNo }
    })
  }

  /** A run's summary changed: an attempt may have ended, or spent past the budget. */
  onSummary(s: RunSummary): void {
    const l = s.labOf
    if (!this.#d.autoAdvance || l === undefined) return
    void this.#serial(l.trialId, () => this.#onAttempt(l, s)).catch((err: unknown) =>
      this.#d.log.warn('lab: following an attempt failed', { trialId: l.trialId, err }),
    )
  }

  async #ended(rec: TrialRecord, marked: TrialAttempt, s: RunSummary | undefined): Promise<TrialAttempt> {
    // The trial's Stop reached the run only when it ended as stopped: a run that finished or failed first counts.
    const { cut, ...rest } = marked
    const a: TrialAttempt = cut === true && s?.status === 'cancelled' ? { ...rest, cut } : rest
    const runId = a.runId ?? s?.runId
    const state = runId !== undefined ? await this.#d.state(runId).catch(() => undefined) : undefined
    const flow =
      state === undefined && runId !== undefined
        ? await this.#d.flowState?.(runId).catch(() => undefined)
        : undefined
    if (state === undefined && flow === undefined) {
      return { ...a, status: 'ended', endedAt: s?.endedAt ?? this.#d.now() }
    }
    const smoke = runId !== undefined ? await this.#d.smoke(runId).catch(() => null) : null
    return {
      ...a,
      status: 'ended',
      ...(runId !== undefined ? { runId } : {}),
      ...(s?.displayNo !== undefined && a.displayNo === undefined ? { displayNo: s.displayNo } : {}),
      endedAt: s?.endedAt ?? state?.endedAt ?? flow?.endedAt ?? this.#d.now(),
      score:
        state !== undefined
          ? attemptScore(state, s, smoke)
          : flowAttemptScore(flow as FlowRunState, s, smoke),
    }
  }

  async #onAttempt(l: LabRef, s: RunSummary): Promise<void> {
    const rec = await readTrial(this.#d.paths, l.trialId)
    if (rec === null) return
    const a = rec.attempts.find((x) => x.id === l.attemptId)
    if (a === undefined || a.status === 'ended' || a.status === 'skipped') return
    if (s.endedAt === undefined) {
      // Still going: spending past the budget stops it and the rest.
      if (rec.state !== 'running') return
      const live = (runId: string): number | null =>
        runId === s.runId ? s.progress.costUsd : (this.#d.summary(runId)?.progress.costUsd ?? null)
      const hit = stopNow({
        budget: rec.budget,
        startedAt: rec.createdAt,
        now: this.#d.now(),
        spentUsd: spentOf(rec.attempts, live),
      })
      if (!hit.go) await this.#stop(rec, hit.reason, hit.text)
      return
    }
    const ended = await this.#ended(rec, a, s)
    const next: TrialRecord = { ...rec, attempts: rec.attempts.map((x) => (x.id === a.id ? ended : x)) }
    await this.#write(next)
    if (next.state === 'running') await this.#advance(next.trialId)
    else await this.#tidy(next)
  }

  /** Queued attempts the queue no longer has (taken out by hand, or it could not start them) are skipped. */
  #reconcile(rec: TrialRecord): TrialRecord {
    let changed = false
    const attempts = rec.attempts.map((a) => {
      if (a.status !== 'queued' || a.queueTaskId === undefined || a.runId !== undefined) return a
      const folder = rec.tasks[a.task]?.folder
      const t = folder !== undefined ? this.#d.queue.task(folder, a.queueTaskId) : undefined
      if (t !== undefined && t.status === 'pending') return a
      if (t !== undefined && t.runId !== undefined) return a
      changed = true
      return {
        ...a,
        status: 'skipped' as const,
        reason: t?.reason !== undefined ? LAB_TEXT.notStarted(t.reason) : LAB_TEXT.removedFromQueue,
      }
    })
    return changed ? { ...rec, attempts } : rec
  }

  /** Put the next round in the queue, finish the trial, or stop it for its budget. */
  async #advance(trialId: string): Promise<void> {
    const d = this.#d
    let rec = await this.#record(trialId)
    if (rec.state !== 'running') return
    const reconciled = this.#reconcile(rec)
    if (reconciled !== rec) {
      rec = reconciled
      await this.#write(rec)
    }
    const live = (runId: string): number | null => d.summary(runId)?.progress.costUsd ?? null
    const hit = stopNow({
      budget: rec.budget,
      startedAt: rec.createdAt,
      now: d.now(),
      spentUsd: spentOf(rec.attempts, live),
    })
    if (!hit.go) {
      await this.#stop(rec, hit.reason, hit.text)
      return
    }
    const round = nextRound(rec.attempts)
    if (round === 'busy') return
    if (round === 'none') {
      await this.#write(await this.#cleaned({ ...rec, state: 'done', endedAt: d.now() }))
      this.#disarm(trialId)
      d.log.info('trial done', { trialId })
      return
    }
    const decision = nextRoundDecision({
      budget: rec.budget,
      startedAt: rec.createdAt,
      now: d.now(),
      spentUsd: committedUsd(rec.attempts, rec.estimate.perTask, live),
      nextUsd: roundUsd(rec.attempts, round, rec.estimate.perTask),
    })
    if (!decision.go) {
      await this.#stop(rec, decision.reason, decision.text)
      return
    }
    // The round goes into its task's folder's queue (a round is one task, so one folder).
    const members = rec.attempts.filter((a) => a.round === round && a.status === 'waiting')
    const task = rec.tasks[members[0]?.task ?? -1]
    if (task === undefined) return
    const name = (id: string): string => rec.workflows.find((w) => w.id === id)?.name ?? id
    const items = members.map((a) => ({
      task: `Trial "${rec.name}": ${name(a.workflow)} on "${task.title}" (try ${a.repeat} of ${rec.repeats})`,
      lab: { trialId, attemptId: a.id },
    }))
    // Marked queued first: the queue may start the first of them before add() returns.
    const queued: TrialRecord = {
      ...rec,
      attempts: rec.attempts.map((a) => (members.includes(a) ? { ...a, status: 'queued' as const } : a)),
    }
    await this.#write(queued)
    const folder = task.folder
    this.#detach('queueing a round', () => this.#queueRound(trialId, folder, round, items))
  }

  /** Put a round's attempts in the folder's queue, note the items they are, and start the queue. */
  async #queueRound(
    trialId: string,
    folder: string,
    round: number,
    items: { task: string; lab: QueueLabAttempt }[],
  ): Promise<void> {
    const d = this.#d
    let view: QueueView
    try {
      view = await d.queue.add(folder, items)
    } catch (err) {
      await this.#serial(trialId, async () => {
        const rec = await this.#record(trialId)
        if (rec.state !== 'running') return
        const back = rec.attempts.map((a) =>
          a.round === round && a.status === 'queued' && a.runId === undefined
            ? { ...a, status: 'waiting' as const }
            : a,
        )
        await this.#stop({ ...rec, attempts: back }, 'error', LAB_TEXT.notStarted(errorMessage(err)))
      })
      return
    }
    const ids = new Map<string, string>()
    for (const f of view.folders) {
      for (const t of f.tasks) if (t.lab?.trialId === trialId) ids.set(t.lab.attemptId, t.id)
    }
    await this.#serial(trialId, async () => {
      // An attempt may have started meanwhile: read the record again before naming the items.
      const rec = await this.#record(trialId)
      await this.#write({
        ...rec,
        attempts: rec.attempts.map((a) => {
          const id = ids.get(a.id)
          return id !== undefined && a.queueTaskId === undefined ? { ...a, queueTaskId: id } : a
        }),
      })
    })
    await d.queue.start(folder)
  }

  /**
   * A trial that has ended drops its starting refs once none of its attempts is still running (a running attempt's
   * copy is made, but the record is kept simple: the refs go when the last one ends). Answers the record as it then
   * is, not written.
   */
  async #cleaned(rec: TrialRecord): Promise<TrialRecord> {
    if (rec.state === 'running' || rec.cleanedAt !== undefined) return rec
    if (rec.attempts.some((a) => a.status === 'running' && a.runId !== undefined)) return rec
    for (const s of rec.starts) {
      if (s.ref === undefined) continue
      await this.#d
        .dropStartRef(s.folderKey, s.ref)
        .catch((err: unknown) => this.#d.log.warn('lab: a starting ref could not be dropped', { err }))
    }
    return { ...rec, cleanedAt: this.#d.now() }
  }

  /** #cleaned, written when it changed anything. */
  async #tidy(rec: TrialRecord): Promise<TrialRecord> {
    const next = await this.#cleaned(rec)
    if (next !== rec) await this.#write(next)
    return next
  }

  // ---- the time budget, and after a restart -------------------------------------------------------------------------

  #armTimer(rec: TrialRecord): void {
    if (!this.#d.autoAdvance || rec.state !== 'running' || rec.budget.maxMinutes === null) return
    if (this.#timers.has(rec.trialId)) return
    const at = rec.createdAt + rec.budget.maxMinutes * 60_000
    const cancel = this.#d.setTimer(() => {
      this.#timers.delete(rec.trialId)
      void this.#serial(rec.trialId, () => this.#advance(rec.trialId)).catch((err: unknown) =>
        this.#d.log.warn('lab: the time budget check failed', { err }),
      )
    }, at)
    this.#timers.set(rec.trialId, cancel)
  }

  #disarm(trialId: string): void {
    this.#timers.get(trialId)?.()
    this.#timers.delete(trialId)
  }

  /** Boot: attempts whose runs ended while the app was closed are scored, and running trials go on. */
  async sweep(): Promise<void> {
    const d = this.#d
    for (const id of await listTrialIds(d.paths)) {
      await this.#serial(id, async () => {
        const rec = await readTrial(d.paths, id)
        if (rec === null) return
        let changed = false
        const attempts: TrialAttempt[] = []
        for (const a of rec.attempts) {
          if (a.status !== 'running' || a.runId === undefined) {
            attempts.push(a)
            continue
          }
          const s = d.summary(a.runId)
          if (s?.endedAt !== undefined) {
            attempts.push(await this.#ended(rec, a, s))
            changed = true
          } else if (s === undefined && !(await d.runExists(a.runId))) {
            attempts.push({ ...a, status: 'ended', endedAt: d.now() })
            changed = true
          } else attempts.push(a)
        }
        const next = changed ? { ...rec, attempts } : rec
        if (changed) await this.#write(next)
        if (next.state === 'running') {
          if (d.autoAdvance) await this.#advance(id)
          this.#armTimer(next)
        } else await this.#tidy(next)
      }).catch((err: unknown) => d.log.warn('lab sweep: a trial was left as it is', { trialId: id, err }))
    }
  }

  close(): void {
    for (const cancel of this.#timers.values()) cancel()
    this.#timers.clear()
  }
}

export { money as labMoney }
