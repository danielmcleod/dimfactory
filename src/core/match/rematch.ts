// A rematch's side that is built now: the original run's own settings as it recorded them (resolved.json: the same
// pipeline, checks, Brief and recipe, never resolved again), with the side's builder on the building steps, in an
// isolated copy written from the original's starting snapshot. The original's Clarify answers and its research are
// carried over, so the side asks nothing and plans from the same inputs. Its result is never applied (MatchRef.rematch).
//
// A challenger that names a workflow is the exception: the workflow is the very settings being compared, so that side
// is resolved now, through runs.start's own path, from the original's task, recipe, Brief and run settings with the
// workflow (planWorkflowReplay), still in a copy of the original's start and with its answers and research carried.
// The Workflow Lab replays past runs the same way.
import { copyFile } from 'node:fs/promises'
import { RunOverridesZ } from '../../shared/config-schema.ts'
import type { ResolvedConfig, RunOverrides } from '../../shared/config-schema.ts'
import type { RunStartRequest } from '../../shared/ipc.ts'
import type { LabRef } from '../../shared/lab.ts'
import { MATCH_BUILD_PASSES, MATCH_TEXT } from '../../shared/match.ts'
import type { MatchContestant, MatchRef } from '../../shared/match.ts'
import { DimFactoryError } from '../errors.ts'
import type { RunPaths } from '../home.ts'
import { recordedSettings } from '../rerun.ts'
import type { CreatedRun, RerunHost } from '../rerun.ts'
import type { RunInit, RunState, SnapshotCopySource } from '../supervisor/types.ts'
import type { PlannedRun } from './service.ts'
import { initSharedSide } from './shared.ts'
import { sideOverrides } from './sides.ts'

/** The run folder's files that go with the carried steps. */
const CARRIED_FILES = ['clarify', 'research', 'research.json'] as const

/**
 * The recorded settings with the side's builder: Plan, Implement and Fix on its vendor, model and effort; Clarify and
 * Research off (their results are carried); an isolated copy with no branch that never applies itself.
 */
export function sideConfig(config: ResolvedConfig, c: MatchContestant): ResolvedConfig {
  const next = structuredClone(config)
  for (const p of MATCH_BUILD_PASSES) {
    const pass = next.passes[p]
    pass.vendor = c.vendor
    pass.model = c.model ?? null
    pass.effort = c.effort ?? null
  }
  next.passes.plan.clarify = false
  next.passes.plan.research = false
  next.isolation = {
    ...next.isolation,
    mode: 'worktree',
    branch: 'none',
    worktree: { ...next.isolation.worktree, autoApply: false },
  }
  return next
}

/**
 * The side checked and ready to be made (the authoritative preflight with its settings, for a copy made from a
 * snapshot). Throws what a re-run throws: NOT_FOUND, STORAGE, VALIDATION, PREFLIGHT_BLOCKED with the report.
 */
export async function planRematchSide(
  host: Pick<RerunHost, 'paths' | 'log' | 'readDoc' | 'readResolved' | 'preflight' | 'createRun'>,
  runId: string,
  c: MatchContestant,
): Promise<PlannedRun> {
  const doc = await host.readDoc(runId)
  if (doc === null) throw new DimFactoryError('NOT_FOUND', `Run ${runId} not found.`)
  const src = doc.state
  const rec = await recordedSettings(host, src)
  const config = sideConfig(rec.config, c)
  const report = await host.preflight(
    src.folder,
    config,
    rec.runLayer,
    rec.brief?.testFirst,
    undefined,
    rec.recipe,
    true,
  )
  if (!report.ok) {
    const first = report.blocking[0]
    throw new DimFactoryError(
      'PREFLIGHT_BLOCKED',
      first !== undefined ? `${first.title}: ${first.detail}` : 'Preflight blocked the run.',
      { details: report },
    )
  }
  return {
    create: (extra) =>
      host.createRun({
        folder: src.folder,
        task: src.task,
        config,
        report,
        resolvedMeta: rec.resolvedMeta,
        ...(rec.brief !== undefined ? { brief: rec.brief } : {}),
        ...(rec.recipe !== undefined ? { recipe: rec.recipe } : {}),
        ...(rec.depth !== undefined ? { depth: rec.depth } : {}),
        matchOf: extra.matchOf,
        copyFrom: extra.copyFrom,
        initState: (init) =>
          initSharedSide({ ...init, title: src.title }, src, { note: MATCH_TEXT.rematchNote }),
        prepare: async (_runId, run) => {
          const from = host.paths.run(src.runId)
          for (const f of CARRIED_FILES) await copyFile(from.output(f), run.output(f)).catch(() => undefined)
        },
      }),
  }
}

/**
 * A run checked and ready to be made, as a match's side or a trial's attempt (`created` is the caller's to send). `R` is
 * what is made: a classic run, or for a trial's attempt also a Flow run in its own copy (lab/service.ts LabRun), which
 * takes no `initState` or `prepare` (those shape a classic run's state and files).
 */
export interface PlannedAttempt<R = CreatedRun> {
  create(extra: {
    matchOf?: MatchRef
    /** A trial's attempt (lab/service.ts): never applied, like a rematch's side. */
    labOf?: LabRef
    copyFrom: SnapshotCopySource
    initState?: (init: RunInit) => RunState
    prepare?: (runId: string, run: RunPaths) => Promise<void>
  }): Promise<R>
}

/** runs.start up to its preflight, for a run whose copy is made from a snapshot (app-core's planRun). */
export type PlanStart<R = CreatedRun> = (req: RunStartRequest) => Promise<PlannedAttempt<R>>

/**
 * A replay of a finished run on a workflow: the original's task, recipe, Brief and run settings, resolved now with
 * `workflow` (a workflow is the very settings being compared, so they are not taken from the original's record), with
 * `layer` over them, in a copy written from the original's starting snapshot. The original's Clarify answers and
 * research are carried over, so the replay asks nothing and plans from the same inputs. Throws what runs.start throws.
 */
export async function planWorkflowReplay<R = CreatedRun>(
  host: Pick<RerunHost, 'paths' | 'log' | 'readDoc' | 'readResolved'> & { planRun: PlanStart<R> },
  runId: string,
  o: { workflow: string; layer: (base: RunOverrides | undefined) => RunOverrides; note: string },
): Promise<PlannedAttempt<R>> {
  const doc = await host.readDoc(runId)
  if (doc === null) throw new DimFactoryError('NOT_FOUND', `Run ${runId} not found.`)
  const src = doc.state
  const rec = await recordedSettings(host, src)
  const parsed = RunOverridesZ.safeParse(rec.runLayer ?? {})
  const base: RunOverrides | undefined = parsed.success ? parsed.data : undefined
  const { workflow: _w, ...own } = base ?? {}
  void _w
  const planned = await host.planRun({
    folder: src.folder,
    task: src.task,
    workflow: o.workflow,
    overrides: o.layer(own),
    ...(rec.brief !== undefined ? { brief: rec.brief.record.input } : {}),
    ...(src.recipe !== undefined ? { recipe: src.recipe.id } : {}),
  })
  return {
    create: (extra) =>
      planned.create({
        ...(extra.matchOf !== undefined ? { matchOf: extra.matchOf } : {}),
        ...(extra.labOf !== undefined ? { labOf: extra.labOf } : {}),
        copyFrom: extra.copyFrom,
        initState: (init) => initSharedSide({ ...init, title: src.title }, src, { note: o.note }),
        prepare: async (_runId, run) => {
          const from = host.paths.run(src.runId)
          for (const f of CARRIED_FILES) await copyFile(from.output(f), run.output(f)).catch(() => undefined)
        },
      }),
  }
}

/** A rematch's side whose challenger names a workflow (planWorkflowReplay with the side's builder and copy). */
export function planRematchWorkflowSide(
  host: Pick<RerunHost, 'paths' | 'log' | 'readDoc' | 'readResolved'> & { planRun: PlanStart },
  runId: string,
  c: MatchContestant & { workflow: string },
): Promise<PlannedRun> {
  return planWorkflowReplay(host, runId, {
    workflow: c.workflow,
    layer: (base) => sideOverrides(base, c, 'given'),
    note: MATCH_TEXT.rematchNote,
  })
}
