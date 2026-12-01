// Workflows: the Built-in (in code, never a file; locked) and the user's and the folder's copies,
// `<home>/workflows/<id>.json` and `<folder>/.dimfactory/workflows/<id>.json` (a project file replaces the user file of
// its id; a file that is not a workflow is an issue, never fatal). Each one is listed with its problems (from the
// validator, with the folder's agents) and its engine: Classic with the settings it compiles to, or Flow with the
// reasons. Saves validate first; duplicates record `basedOn`; rename changes the name; only copies are deleted.
import { join } from 'node:path'
import type { ZodError } from 'zod'
import type { ConfigScope } from '../../shared/config-schema.ts'
import {
  BUILTIN_WORKFLOW_ID,
  SPLIT_EXAMPLE_ID,
  WORKFLOW_LABEL_MAX,
  WorkflowZ,
  builtinWorkflow,
  orderWarnings,
  splitExampleWorkflow,
  classify,
  copyName,
  uniqueId,
  validateWorkflow,
} from '../../shared/workflow.ts'
import type {
  Agent,
  Workflow,
  WorkflowCheck,
  WorkflowFileIssue,
  WorkflowIssue,
  WorkflowLayer,
  WorkflowView,
  WorkflowsList,
} from '../../shared/workflow.ts'
import { DimFactoryError } from '../errors.ts'
import { suggestName } from '../prompts/template.ts'
import { loadAgents } from './agents.ts'
import type { AgentPlace } from './agents.ts'
import {
  isFile,
  jsonText,
  parseJsonFile,
  projectDir,
  readLayer,
  removeFile,
  scopeDir,
  sha256,
  userDir,
  writeLayerFile,
} from './files.ts'
import type { LayerPlace, ParsedFile } from './files.ts'

/** Parse one workflow file's text; its file name must be its id, and `builtin` is taken. */
export function parseWorkflowText(raw: string, stem: string): ParsedFile<Workflow> {
  const r = parseJsonFile(raw, stem, 'workflow', (json) => WorkflowZ.safeParse(json))
  if (r.ok && r.value.id === BUILTIN_WORKFLOW_ID) {
    return {
      ok: false,
      message: `"${BUILTIN_WORKFLOW_ID}" is the Built-in workflow's id; a copy needs an id of its own`,
    }
  }
  return r
}

let builtinSha: string | undefined
/** The sha256 of the Built-in's JSON (it is not a file; this stands in for one). */
let exampleSha: string | undefined

export function builtinWorkflowSha(): string {
  builtinSha ??= sha256(jsonText(builtinWorkflow()))
  return builtinSha
}

/** A workflow with its problems and engine, for the agents there are. */
export function workflowView(
  workflow: Workflow,
  at: { layer: WorkflowLayer; path: string | null; sha256: string },
  agents: readonly Agent[],
): WorkflowView {
  const issues = validateWorkflow(workflow, { agents, projectLayer: at.layer === 'project' })
  const warnings = orderWarnings(workflow, { agents })
  const c = classify(workflow, agents)
  return {
    workflow,
    layer: at.layer,
    path: at.path,
    sha256: at.sha256,
    locked: at.layer === 'builtin',
    issues,
    ...(warnings.length > 0 ? { warnings } : {}),
    engine: c.engine,
    reasons: c.engine === 'flow' ? c.reasons : [],
    ...(c.engine === 'classic'
      ? { compiled: { layer: c.layer, ...(c.testFirst !== undefined ? { testFirst: c.testFirst } : {}) } }
      : {}),
  }
}

/** `workflows.list` without the default (the config files say that). */
export type WorkflowsLoaded = Omit<WorkflowsList, 'default'>

/** Every workflow: the Built-in first, then the copies by id (project beats user per id). */
export async function loadWorkflows(o: AgentPlace): Promise<WorkflowsLoaded> {
  const agentList = await loadAgents(o)
  const agents = agentList.agents.map((v) => v.agent)
  const issues: WorkflowFileIssue[] = []
  const user = userDir(o.home, 'workflows')
  const project = o.folder !== undefined ? projectDir(o.folder, 'workflows') : null
  const byId = new Map<string, WorkflowView>()
  for (const f of await readLayer(user, 'user', issues, parseWorkflowText)) {
    byId.set(f.value.id, workflowView(f.value, f, agents))
  }
  if (project !== null) {
    for (const f of await readLayer(project, 'project', issues, parseWorkflowText)) {
      byId.set(f.value.id, workflowView(f.value, f, agents))
    }
  }
  const builtin = workflowView(
    builtinWorkflow(),
    { layer: 'builtin', path: null, sha256: builtinWorkflowSha() },
    agents,
  )
  // The Split builder example ships beside it, locked; a copy of the user's with its id takes its place.
  const example = byId.has(SPLIT_EXAMPLE_ID)
    ? []
    : [
        workflowView(
          splitExampleWorkflow(),
          { layer: 'builtin', path: null, sha256: (exampleSha ??= sha256(jsonText(splitExampleWorkflow()))) },
          agents,
        ),
      ]
  const copies = [...byId.keys()].sort().map((id) => byId.get(id) as WorkflowView)
  return { workflows: [builtin, ...example, ...copies], issues, dirs: { user, project } }
}

/** The workflow of `id`, or VALIDATION naming the workflows there are (with a did-you-mean). */
export function workflowById(list: Pick<WorkflowsList, 'workflows'>, id: string): WorkflowView {
  const hit = list.workflows.find((v) => v.workflow.id === id)
  if (hit !== undefined) return hit
  const ids = list.workflows.map((v) => v.workflow.id)
  const hint = suggestName(id, ids)
  throw new DimFactoryError(
    'VALIDATION',
    `Unknown workflow "${id}"${hint !== undefined ? ` (did you mean "${hint}"?)` : ''}. Workflows: ${ids.join(', ')}.`,
  )
}

export async function getWorkflow(o: AgentPlace & { id: string }): Promise<WorkflowView> {
  return workflowById(await loadWorkflows(o), o.id)
}

function workflowPath(scope: ConfigScope, id: string, o: LayerPlace): string {
  return join(scopeDir(scope, 'workflows', o), `${id}.json`)
}

function refuseBuiltin(id: string, what: string): void {
  if (id === BUILTIN_WORKFLOW_ID) {
    throw new DimFactoryError(
      'VALIDATION',
      `The Built-in workflow cannot be ${what}: duplicate it to make your own`,
    )
  }
}

const issuesError = (name: string, issues: readonly WorkflowIssue[]): DimFactoryError =>
  new DimFactoryError(
    'VALIDATION',
    `The workflow "${name}" has ${issues.length === 1 ? 'a problem' : `${issues.length} problems`}: ` +
      issues
        .slice(0, 3)
        .map((i) => i.message)
        .join('; '),
    { details: { issues } },
  )

/** What a write returns: the workflow as the list now shows it for the folder. */
async function viewAfterWrite(o: AgentPlace, id: string): Promise<WorkflowView> {
  return getWorkflow({ ...o, id })
}

/** Save a copy to a scope, after the validator finds nothing wrong with it (VALIDATION with the issues). */
export async function saveWorkflow(
  req: AgentPlace & { scope: ConfigScope; workflow: Workflow },
): Promise<WorkflowView> {
  const parsed = WorkflowZ.safeParse(req.workflow)
  if (!parsed.success)
    throw new DimFactoryError('VALIDATION', `Not a valid workflow: ${parsed.error.message}`)
  const wf = parsed.data
  refuseBuiltin(wf.id, 'changed')
  const agents = (await loadAgents(req)).agents.map((v) => v.agent)
  const issues = validateWorkflow(wf, { agents, projectLayer: req.scope === 'project' })
  if (issues.length > 0) throw issuesError(wf.name, issues)
  await writeLayerFile(req.scope, workflowPath(req.scope, wf.id, req), jsonText(wf))
  return viewAfterWrite(req, wf.id)
}

/** Duplicate a workflow (the Built-in or a copy) into a scope, `basedOn` the source. */
export async function duplicateWorkflow(
  req: AgentPlace & { scope: ConfigScope; id: string; newId?: string; name?: string },
): Promise<WorkflowView> {
  const list = await loadWorkflows(req)
  const src = workflowById(list, req.id)
  const taken = new Set(list.workflows.map((v) => v.workflow.id))
  const id =
    req.newId ??
    uniqueId(src.workflow.id === BUILTIN_WORKFLOW_ID ? 'my-workflow' : `${src.workflow.id}-copy`, taken)
  refuseBuiltin(id, 'replaced')
  const path = workflowPath(req.scope, id, req)
  if (await isFile(path)) throw new DimFactoryError('CONFLICT', `A workflow "${id}" already exists there`)
  const copy: Workflow = {
    ...structuredClone(src.workflow),
    id,
    name: req.name ?? copyName(src.workflow.name, WORKFLOW_LABEL_MAX),
    basedOn: src.workflow.id,
  }
  const parsed = WorkflowZ.safeParse(copy)
  if (!parsed.success)
    throw new DimFactoryError('VALIDATION', `Not a valid workflow: ${parsed.error.message}`)
  await writeLayerFile(req.scope, path, jsonText(parsed.data))
  return viewAfterWrite(req, id)
}

/** Rename a copy in a scope (its name; the id, which is its file name and what settings name, stays). */
export async function renameWorkflow(
  req: AgentPlace & { scope: ConfigScope; id: string; name: string },
): Promise<WorkflowView> {
  refuseBuiltin(req.id, 'renamed')
  const path = workflowPath(req.scope, req.id, req)
  const cur = (await loadWorkflows(req)).workflows.find((v) => v.workflow.id === req.id && v.path === path)
  if (cur === undefined) {
    throw new DimFactoryError('NOT_FOUND', `There is no workflow "${req.id}" in the ${req.scope} files`)
  }
  const next = WorkflowZ.safeParse({ ...cur.workflow, name: req.name })
  if (!next.success) throw new DimFactoryError('VALIDATION', `Not a valid name: ${next.error.message}`)
  await writeLayerFile(req.scope, path, jsonText(next.data))
  return viewAfterWrite(req, req.id)
}

/** Delete a copy from a scope (never the Built-in). NOT_FOUND when that layer has no such file. */
export async function deleteWorkflow(req: LayerPlace & { scope: ConfigScope; id: string }): Promise<void> {
  refuseBuiltin(req.id, 'deleted')
  const path = workflowPath(req.scope, req.id, req)
  if (!(await isFile(path))) {
    throw new DimFactoryError('NOT_FOUND', `There is no workflow "${req.id}" in the ${req.scope} files`)
  }
  await removeFile(path)
}

function zodIssues(err: ZodError, raw: unknown): WorkflowIssue[] {
  const nodes = typeof raw === 'object' && raw !== null ? (raw as { nodes?: unknown }).nodes : undefined
  const edges = typeof raw === 'object' && raw !== null ? (raw as { edges?: unknown }).edges : undefined
  const idAt = (list: unknown, i: unknown): string | undefined => {
    if (!Array.isArray(list) || typeof i !== 'number') return undefined
    const item: unknown = list[i]
    const id = typeof item === 'object' && item !== null ? (item as { id?: unknown }).id : undefined
    return typeof id === 'string' ? id : undefined
  }
  return err.issues.slice(0, 50).map((i) => {
    const [top, index, ...rest] = i.path
    const where = rest.length > 0 ? `${rest.map(String).join('.')}: ` : ''
    if (top === 'nodes') {
      const nodeId = idAt(nodes, index)
      return { ...(nodeId !== undefined ? { nodeId } : {}), message: `${where}${i.message}` }
    }
    if (top === 'edges') {
      const edgeId = idAt(edges, index)
      return { ...(edgeId !== undefined ? { edgeId } : {}), message: `${where}${i.message}` }
    }
    return { message: i.path.length > 0 ? `${i.path.map(String).join('.')}: ${i.message}` : i.message }
  })
}

/** `workflows.validate`: the editor's workflow as it is now, checked against the folder's agents. */
export async function checkWorkflow(
  raw: unknown,
  o: AgentPlace & { scope?: ConfigScope },
): Promise<WorkflowCheck> {
  const parsed = WorkflowZ.safeParse(raw)
  if (!parsed.success) return { issues: zodIssues(parsed.error, raw), engine: null, reasons: [] }
  const agents = (await loadAgents(o)).agents.map((v) => v.agent)
  const issues = validateWorkflow(parsed.data, { agents, projectLayer: o.scope === 'project' })
  const warnings = orderWarnings(parsed.data, { agents })
  const c = classify(parsed.data, agents)
  return {
    issues,
    ...(warnings.length > 0 ? { warnings } : {}),
    engine: c.engine,
    reasons: c.engine === 'flow' ? c.reasons : [],
  }
}
