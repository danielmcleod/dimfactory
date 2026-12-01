// Agents: the built-in ones (in code, one per built-in prompt; locked) and the user's and the folder's copies,
// `<home>/agents/<id>.json` and `<folder>/.dimfactory/agents/<id>.json` (a project file replaces the user file of its
// id; a broken file is an issue). A copy's prompt is a normal prompt template in the same layer, `agent-<id>.md` under
// `prompts/`, so prompt lookup, provenance and Re-run treat it like any other template. The store writes and removes
// the agent file and its prompt together; built-in agents are never written, and the internal re-check agent cannot
// be duplicated.
import { join } from 'node:path'
import type { ConfigScope } from '../../shared/config-schema.ts'
import {
  AGENT_NAME_MAX,
  AgentZ,
  BUILTIN_AGENTS,
  INTERNAL_AGENT_IDS,
  agentTemplateKind,
  agentTemplateName,
  copyName,
  isBuiltinAgentId,
  uniqueId,
  validateAgent,
} from '../../shared/workflow.ts'
import type { Agent, AgentDetail, AgentView, AgentsList, WorkflowFileIssue } from '../../shared/workflow.ts'
import { DimFactoryError } from '../errors.ts'
import { resolvePromptTemplate } from '../prompts/resolve.ts'
import {
  TEMPLATE_SPECS,
  formatIssue,
  normalizeText,
  suggestName,
  validateTemplate,
} from '../prompts/template.ts'
import {
  isFile,
  jsonText,
  parseJsonFile,
  projectDir,
  readLayer,
  removeFile,
  scopeDir,
  userDir,
  writeLayerFile,
} from './files.ts'
import type { LayerPlace, ParsedFile } from './files.ts'

export interface AgentPlace extends LayerPlace {
  /** Test seam for the built-in prompt directory. */
  builtinDir?: string
}

/** Parse one agent file's text; its file name must be its id, and a built-in agent's id is taken. */
export function parseAgentText(raw: string, stem: string): ParsedFile<Agent> {
  const r = parseJsonFile(raw, stem, 'agent', (json) => AgentZ.safeParse(json))
  if (r.ok && isBuiltinAgentId(r.value.id)) {
    return { ok: false, message: `"${r.value.id}" is a built-in agent's id; a copy needs an id of its own` }
  }
  return r
}

const builtinView = (a: Agent): AgentView => ({
  agent: structuredClone(a),
  layer: 'builtin',
  path: null,
  locked: true,
  internal: INTERNAL_AGENT_IDS.includes(a.id),
  issues: [],
})

/** Every agent: the built-in ones in their fixed order, then the copies by id (project beats user per id). */
export async function loadAgents(o: AgentPlace): Promise<AgentsList> {
  const issues: WorkflowFileIssue[] = []
  const byId = new Map<string, AgentView>()
  const user = userDir(o.home, 'agents')
  const project = o.folder !== undefined ? projectDir(o.folder, 'agents') : null
  for (const f of await readLayer(user, 'user', issues, parseAgentText)) byId.set(f.value.id, fileView(f))
  if (project !== null) {
    for (const f of await readLayer(project, 'project', issues, parseAgentText))
      byId.set(f.value.id, fileView(f))
  }
  const copies = [...byId.keys()].sort().map((id) => byId.get(id) as AgentView)
  return { agents: [...BUILTIN_AGENTS.map(builtinView), ...copies], issues, dirs: { user, project } }
}

function fileView(f: { value: Agent; layer: AgentView['layer']; path: string }): AgentView {
  return {
    agent: f.value,
    layer: f.layer,
    path: f.path,
    locked: false,
    internal: false,
    issues: validateAgent(f.value),
  }
}

/** The agent of `id`, or VALIDATION naming the agents there are (with a did-you-mean). */
export function agentById(list: Pick<AgentsList, 'agents'>, id: string): AgentView {
  const hit = list.agents.find((v) => v.agent.id === id)
  if (hit !== undefined) return hit
  const ids = list.agents.map((v) => v.agent.id)
  const hint = suggestName(id, ids)
  throw new DimFactoryError(
    'VALIDATION',
    `Unknown agent "${id}"${hint !== undefined ? ` (did you mean "${hint}"?)` : ''}.`,
  )
}

/** An agent with its prompt as it resolves for the folder (project, then user, then built in). */
export function agentDetail(v: AgentView, o: AgentPlace): AgentDetail {
  const kind = agentTemplateKind(v.agent.role)
  const found = resolvePromptTemplate(v.agent.promptTemplate, {
    pass: kind,
    home: o.home,
    ...(o.folder !== undefined ? { folder: o.folder } : {}),
    ...(o.builtinDir !== undefined ? { builtinDir: o.builtinDir } : {}),
  })
  // An agent's prompt may read other nodes' outputs (`{{output.<node>}}`, a Flow run's).
  const check = validateTemplate(found.text, kind, { planEnabled: true, outputs: true })
  const issues: AgentDetail['prompt']['issues'] = check.issues.map((i) => ({
    severity: i.severity,
    message: i.message,
    ...(i.line !== undefined ? { line: i.line } : {}),
    ...(i.col !== undefined ? { col: i.col } : {}),
  }))
  if (found.fellBack) {
    issues.unshift({
      severity: 'error',
      message: `The prompt file ${v.agent.promptTemplate}.md is missing; the built-in ${kind} prompt is shown`,
    })
  }
  return {
    ...v,
    prompt: {
      name: v.agent.promptTemplate,
      text: found.text,
      layer: found.layer,
      path: found.path,
      issues,
      allowed: [...TEMPLATE_SPECS[kind].allowed],
    },
  }
}

export async function getAgent(o: AgentPlace & { id: string }): Promise<AgentDetail> {
  return agentDetail(agentById(await loadAgents(o), o.id), o)
}

/** The agent file and prompt file of `id` in a scope. */
function agentPaths(scope: ConfigScope, id: string, o: LayerPlace): { json: string; prompt: string } {
  return {
    json: join(scopeDir(scope, 'agents', o), `${id}.json`),
    prompt: join(scopeDir(scope, 'prompts', o), `${agentTemplateName(id)}.md`),
  }
}

function refuseBuiltin(id: string, what: string): void {
  if (isBuiltinAgentId(id)) {
    throw new DimFactoryError(
      'VALIDATION',
      `Built-in agents cannot be ${what}: duplicate it to make your own`,
    )
  }
}

export interface SaveAgentRequest extends AgentPlace {
  scope: ConfigScope
  agent: Agent
  /** The prompt's text (written to `agent-<id>.md` in the same layer). */
  prompt: string
}

/**
 * Save a copy: its file and its prompt, both in the scope's layer. The agent is checked (its own rules) and so is the
 * prompt for its role's placeholders (an error refuses the save; a missing required placeholder does not).
 */
export async function saveAgent(req: SaveAgentRequest): Promise<AgentDetail> {
  const parsed = AgentZ.safeParse(req.agent)
  if (!parsed.success) throw new DimFactoryError('VALIDATION', `Not a valid agent: ${parsed.error.message}`)
  refuseBuiltin(parsed.data.id, 'changed')
  const agent: Agent = { ...parsed.data, promptTemplate: agentTemplateName(parsed.data.id) }
  const problems = validateAgent(agent)
  if (problems.length > 0) throw new DimFactoryError('VALIDATION', problems.join('; '), { details: problems })
  const text = normalizeText(req.prompt)
  const kind = agentTemplateKind(agent.role)
  const errors = validateTemplate(text, kind, { planEnabled: true, outputs: true }).issues.filter(
    (i) => i.severity === 'error',
  )
  if (errors.length > 0) {
    throw new DimFactoryError(
      'VALIDATION',
      `The prompt has ${errors.length === 1 ? 'an error' : `${errors.length} errors`}: ` +
        errors
          .slice(0, 3)
          .map((i) => formatIssue(i))
          .join('; '),
      { details: errors },
    )
  }
  await writeAgent(req.scope, agent, text, req)
  return getAgent({ ...placeOf(req), id: agent.id })
}

async function writeAgent(scope: ConfigScope, agent: Agent, prompt: string, o: LayerPlace): Promise<void> {
  const p = agentPaths(scope, agent.id, o)
  await writeLayerFile(scope, p.prompt, prompt)
  await writeLayerFile(scope, p.json, jsonText(agent))
}

const placeOf = (o: AgentPlace): AgentPlace => ({
  home: o.home,
  ...(o.folder !== undefined ? { folder: o.folder } : {}),
  ...(o.builtinDir !== undefined ? { builtinDir: o.builtinDir } : {}),
})

export interface DuplicateAgentRequest extends AgentPlace {
  scope: ConfigScope
  /** The agent to copy (any layer). */
  id: string
  /** The copy's id (default `<id>-copy`, made unique). */
  newId?: string
  /** The copy's name (default "<name> copy"). */
  name?: string
}

/**
 * Duplicate an agent into a scope: its settings, `basedOn` the source, and the source's prompt text as it resolves for
 * the folder, written to the copy's own `agent-<newId>.md` in that layer.
 */
export async function duplicateAgent(req: DuplicateAgentRequest): Promise<AgentDetail> {
  const list = await loadAgents(req)
  const src = agentById(list, req.id)
  if (src.internal) {
    throw new DimFactoryError(
      'VALIDATION',
      `${src.agent.name} is internal to Dim Factory: it cannot be duplicated`,
    )
  }
  const taken = new Set(list.agents.map((v) => v.agent.id))
  const id = req.newId ?? uniqueId(`${src.agent.id}-copy`, taken)
  refuseBuiltin(id, 'replaced')
  if (await isFile(agentPaths(req.scope, id, req).json)) {
    throw new DimFactoryError('CONFLICT', `An agent "${id}" already exists there`)
  }
  const detail = agentDetail(src, req)
  const agent: Agent = {
    id,
    version: 1,
    name: req.name ?? copyName(src.agent.name, AGENT_NAME_MAX),
    ...(src.agent.description !== undefined ? { description: src.agent.description } : {}),
    role: src.agent.role,
    basedOn: src.agent.id,
    promptTemplate: agentTemplateName(id),
    ...(src.agent.defaults !== undefined ? { defaults: structuredClone(src.agent.defaults) } : {}),
  }
  const parsed = AgentZ.safeParse(agent)
  if (!parsed.success) throw new DimFactoryError('VALIDATION', `Not a valid agent: ${parsed.error.message}`)
  await writeAgent(req.scope, parsed.data, detail.prompt.text, req)
  return getAgent({ ...placeOf(req), id })
}

/** Delete a copy and its prompt from a scope (never a built-in agent). NOT_FOUND when that layer has no such file. */
export async function deleteAgent(req: AgentPlace & { scope: ConfigScope; id: string }): Promise<void> {
  refuseBuiltin(req.id, 'deleted')
  const p = agentPaths(req.scope, req.id, req)
  if (!(await isFile(p.json))) {
    throw new DimFactoryError('NOT_FOUND', `There is no agent "${req.id}" in the ${req.scope} files`)
  }
  await removeFile(p.json)
  await removeFile(p.prompt)
}
