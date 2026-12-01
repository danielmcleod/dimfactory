// Which workflow a run uses: the run's own choice (runs.start `workflow`, then its overrides' `workflow` key), else
// the `workflow` key of the project file, else the user file's, else the Built-in (null in a file also means the
// Built-in). A chosen workflow must exist (VALIDATION with a did-you-mean) and have no problems. A classic one's
// compiled settings become the run's workflow config layer; a Flow one sets none (its nodes take the run's resolved
// config) and runs on the Flow engine (core/flow).
import type { DimFactoryConfig, RunOverrides } from '../../shared/config-schema.ts'
import { BUILTIN_AGENTS, BUILTIN_WORKFLOW_ID, builtinWorkflow, runWorkflowOf } from '../../shared/workflow.ts'
import type { WorkflowDefault, WorkflowRecord, WorkflowView } from '../../shared/workflow.ts'
import { DimFactoryError } from '../errors.ts'
import type { AgentPlace } from './agents.ts'
import { builtinWorkflowSha, workflowById, loadWorkflows, workflowView } from './workflows.ts'

type FileValue = { value?: DimFactoryConfig | undefined } | null | undefined

/** The `workflow` key as the folder's settings files say it (project beats user; null or absent: the Built-in). */
export function workflowSetting(files: { user?: FileValue; project?: FileValue }): WorkflowDefault {
  for (const source of ['project', 'user'] as const) {
    const v = files[source]?.value?.workflow
    if (v !== undefined) return { id: v ?? BUILTIN_WORKFLOW_ID, source }
  }
  return { id: BUILTIN_WORKFLOW_ID, source: 'none' }
}

/** A run's workflow id: its own choice, then its overrides' key, then the settings files'. `chosen`: one was named. */
export function runWorkflowId(
  requested: string | undefined,
  overrides: RunOverrides | undefined,
  setting: WorkflowDefault,
): { id: string; chosen: boolean } {
  if (requested !== undefined) return { id: requested, chosen: true }
  const key = overrides?.workflow
  if (key !== undefined) return { id: key ?? BUILTIN_WORKFLOW_ID, chosen: true }
  return { id: setting.id, chosen: setting.source !== 'none' }
}

export interface WorkflowChoice {
  view: WorkflowView
  /** A workflow was named by the run or a settings file (false: the Built-in by default). */
  chosen: boolean
  /** The settings it changes (the config layer between the recipe and the run's own overrides; none for Flow). */
  layer: RunOverrides
  /** The engine that runs it. */
  engine: 'classic' | 'flow'
  /** The Tests step on or off, when the workflow says. */
  testFirst?: boolean
}

/** The Built-in's view, without reading any file. */
export function builtinView(): WorkflowView {
  return workflowView(
    builtinWorkflow(),
    { layer: 'builtin', path: null, sha256: builtinWorkflowSha() },
    BUILTIN_AGENTS,
  )
}

/**
 * The workflow of `id` for a run in `folder`, ready to apply: VALIDATION for an unknown id (did-you-mean) or a workflow
 * with problems. A workflow only the Flow engine can run comes back with `engine: 'flow'` and no layer.
 */
export async function chooseWorkflow(
  o: AgentPlace & { id: string; chosen: boolean },
): Promise<WorkflowChoice> {
  const view = o.id === BUILTIN_WORKFLOW_ID ? builtinView() : workflowById(await loadWorkflows(o), o.id)
  if (view.issues.length > 0) {
    throw new DimFactoryError(
      'VALIDATION',
      `The workflow "${view.workflow.name}" has problems: ${view.issues
        .slice(0, 3)
        .map((i) => i.message)
        .join('; ')}`,
      { details: { issues: view.issues } },
    )
  }
  if (view.engine !== 'classic' || view.compiled === undefined) {
    return { view, chosen: o.chosen, layer: {}, engine: 'flow' }
  }
  return {
    view,
    chosen: o.chosen,
    layer: view.compiled.layer,
    engine: 'classic',
    ...(view.compiled.testFirst !== undefined ? { testFirst: view.compiled.testFirst } : {}),
  }
}

/**
 * The workflow the live checks (config.resolve, preflight.run, estimates.get, depth.decide) resolve with: the one a
 * run would use, or undefined when that one could not run now (problems, Flow only, an unknown id), so the checks
 * still answer as with none; the composer says why that workflow cannot run.
 */
export async function liveWorkflow(
  o: AgentPlace & {
    requested?: string | undefined
    overrides?: RunOverrides | undefined
    files: () => Promise<{ user?: FileValue; project?: FileValue } | null>
  },
): Promise<WorkflowChoice | undefined> {
  let setting: WorkflowDefault = { id: BUILTIN_WORKFLOW_ID, source: 'none' }
  if (o.requested === undefined && o.overrides?.workflow === undefined) {
    const files = await o.files().catch(() => null)
    if (files !== null) setting = workflowSetting(files)
  }
  const { id, chosen } = runWorkflowId(o.requested, o.overrides, setting)
  try {
    return await chooseWorkflow({
      home: o.home,
      ...(o.folder !== undefined ? { folder: o.folder } : {}),
      ...(o.builtinDir !== undefined ? { builtinDir: o.builtinDir } : {}),
      id,
      chosen,
    })
  } catch (err) {
    if (err instanceof DimFactoryError && err.code === 'VALIDATION') return undefined
    throw err
  }
}

/** resolved.json `workflow` for a run's choice. */
export function workflowRecord(c: WorkflowChoice): WorkflowRecord {
  return {
    ...runWorkflowOf(c.view),
    path: c.view.path,
    ...(c.testFirst !== undefined ? { testFirst: c.testFirst } : {}),
  }
}
