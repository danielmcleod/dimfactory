// A Flow run's state as it is made: each agent node's vendor, model, effort, mode, extensions and template (a setting
// the node leaves `auto` takes the run's resolved pass config for its role, so a Flow run honours the profile, recipe
// and settings like a classic one), each node's on or off (`auto` as the settings say), each loop's cap and the
// depth. Pure over the resolved config.
import type { ResolvedConfig } from '../../shared/config-schema.ts'
import { FIX_ROUNDS_MAX } from '../../shared/run.ts'
import type { AgentStep, Mode } from '../../shared/run.ts'
import type { ResearchRunConfig } from '../../shared/research.ts'
import { LAB_TEXT } from '../../shared/lab.ts'
import type { LabRef } from '../../shared/lab.ts'
import { LOOP_ROUNDS_MAX, agentTemplateKind, isReadonlyRole } from '../../shared/workflow.ts'
import type {
  Agent,
  AgentNode,
  AgentRole,
  BestOfNode,
  RunWorkflow,
  SplitNode,
  Workflow,
  WorkflowNode,
} from '../../shared/workflow.ts'
import { passCfg, runConfigFromResolved, titleFromTask } from '../supervisor/machine.ts'
import type { FlowAgentConfig, FlowRunConfig, FlowRunState, FlowSideConfig } from './types.ts'

export interface FlowInit {
  runId: string
  displayNo: number
  folder: string
  folderKey: string
  task: string
  createdAt: number
  brief?: string
  memory?: string
  workflow: RunWorkflow
  graph: Pick<Workflow, 'nodes' | 'edges'>
  config: ResolvedConfig
  /** Every agent a node may name (the built-in ones included). */
  agents: ReadonlyMap<string, Agent>
  /** An agent's resolved prompt template file. */
  templateOf: (agent: Agent) => string
  /** The depth Adaptive depth decided for the run (the depth branch's `auto`). */
  depth?: 'direct' | 'full'
  research?: ResearchRunConfig
  /** A Lab attempt: its trial and attempt, and the copy it works in. */
  labOf?: LabRef
  copy?: { path: string; tree: string }
}

const stepOfRole = (role: AgentRole): AgentStep => (role === 'direct' ? 'implement' : role)

const flag = (v: unknown): boolean => v === true

/** Whether a node left `auto` runs, as the run's settings say. */
export function autoEnabled(n: WorkflowNode, c: ResolvedConfig): boolean {
  const p = c.passes as unknown as Record<string, Record<string, unknown>>
  switch (n.kind) {
    case 'agent':
      switch (n.role) {
        case undefined:
          return true
        case 'plan':
        case 'review':
        case 'critic':
        case 'security':
        case 'fix':
          return flag(p[n.role]?.['enabled'])
        case 'clarify':
          return flag(p['plan']?.['clarify'])
        case 'research':
          return flag(p['plan']?.['research'])
        case 'explain':
          return flag(p['plan']?.['explain'])
        case 'acceptance':
          return flag(p['review']?.['acceptance'])
        case 'deploy':
          return flag(p['implement']?.['deploy'])
        case 'recheck':
          return p['fix']?.['recheck'] !== false
        case 'tests':
          return false
        case 'implement':
        case 'direct':
          return true
      }
      return true
    case 'check':
      if (n.check === 'scan') return true
      if (n.check === 'verify-red') return false
      return c.verify.enabled
    case 'gate':
      if (c.auto) return false
      if (n.role === 'gate-plan') return c.gates.afterPlan
      if (n.role === 'gate-fix') return c.gates.beforeFix
      return true
    case 'start':
    case 'end':
    case 'branch':
    case 'join':
    case 'loop':
    case 'bestOf':
    case 'split':
      return true
  }
}

/** A Split node's planner and merge agent, beside the builder under the node's own id. */
export const splitPlannerKey = (node: string): string => `${node}~planner`
export const splitMergerKey = (node: string): string => `${node}~merger`

function agentConfig(
  node: AgentNode | BestOfNode | SplitNode,
  agent: Agent,
  i: FlowInit,
  rc: ReturnType<typeof runConfigFromResolved>,
): FlowAgentConfig {
  const role = agent.role
  const step = stepOfRole(role)
  const pc = passCfg({ config: rc }, step)
  const d = agent.defaults ?? {}
  const own = node.kind === 'agent' ? node : undefined
  const vendor = own?.vendor ?? d.vendor ?? pc.vendor
  const same = vendor === pc.vendor
  const model =
    own?.model !== undefined ? own.model : d.model !== undefined ? d.model : same ? pc.model : null
  const effort = own?.effort ?? d.effort ?? (same ? (pc.effort ?? undefined) : undefined)
  const mode: Mode = isReadonlyRole(role) ? 'readonly' : (own?.mode ?? d.mode ?? pc.mode)
  const extensions = own?.extensions ?? d.extensions ?? pc.extensions
  const s = own?.session
  return {
    agent: agent.id,
    agentName: agent.name,
    role,
    step,
    templateKind: agentTemplateKind(role),
    template: i.templateOf(agent),
    vendor,
    model,
    ...(effort !== undefined && effort !== null ? { effort } : {}),
    mode,
    ...(extensions !== undefined ? { extensions } : {}),
    output: own?.output ?? 'none',
    session: s !== undefined && typeof s === 'object' && 'continue' in s ? { continue: s.continue } : 'fresh',
  }
}

export function flowConfig(i: FlowInit): FlowRunConfig {
  const c = i.config
  const rc = runConfigFromResolved(c)
  const agents: Record<string, FlowAgentConfig> = {}
  const sides: Record<string, FlowSideConfig[]> = {}
  const enabled: Record<string, boolean> = {}
  const loopMax: Record<string, number> = {}
  const fixRounds = (c.passes.fix as unknown as { rounds?: number }).rounds ?? 1
  for (const n of i.graph.nodes) {
    if ('state' in n) enabled[n.id] = n.state === 'auto' ? autoEnabled(n, c) : n.state === 'on'
    if (n.kind === 'agent' || n.kind === 'bestOf') {
      const agent = i.agents.get(n.agent)
      if (agent !== undefined) agents[n.id] = agentConfig(n, agent, i, rc)
    }
    if (n.kind === 'split') {
      const builder = i.agents.get(n.builder)
      const planner = i.agents.get(n.planner)
      const merger = i.agents.get(n.merger ?? n.builder)
      if (builder !== undefined) agents[n.id] = agentConfig(n, builder, i, rc)
      if (planner !== undefined) agents[splitPlannerKey(n.id)] = agentConfig(n, planner, i, rc)
      if (merger !== undefined) agents[splitMergerKey(n.id)] = agentConfig(n, merger, i, rc)
    }
    if (n.kind === 'bestOf') {
      const cfg = agents[n.id]
      sides[n.id] = n.sides.map((x) => ({
        vendor: x.vendor,
        model: x.model ?? (cfg !== undefined && x.vendor === cfg.vendor ? cfg.model : null),
        ...(cfg?.effort !== undefined && cfg.vendor === x.vendor ? { effort: cfg.effort } : {}),
      }))
    }
    if (n.kind === 'loop') {
      const max = n.maxRounds ?? (n.role === 'fix-loop' ? Math.min(FIX_ROUNDS_MAX, fixRounds) : 1)
      loopMax[n.id] = Math.max(1, Math.min(LOOP_ROUNDS_MAX, max))
    }
  }
  return {
    auto: c.auto,
    timeouts: {
      askMs: c.timeouts.askMs,
      hardKillMs: c.timeouts.hardKillMs,
      toolStallMs: c.timeouts.toolStallMs,
    },
    agents,
    sides,
    enabled,
    loopMax,
    depth: i.depth ?? 'full',
    clarifyQuestions: (c.passes.plan as unknown as { clarifyQuestions?: number }).clarifyQuestions ?? 4,
    ...(i.research !== undefined ? { research: i.research } : {}),
  }
}

/** A Flow run before `created`: queued, nothing run. */
export function initFlowState(i: FlowInit): FlowRunState {
  return {
    engine: 'flow',
    schemaVersion: 1,
    runId: i.runId,
    displayNo: i.displayNo,
    folder: i.folder,
    folderKey: i.folderKey,
    title: titleFromTask(i.task),
    task: i.task,
    ...(i.brief !== undefined && i.brief !== '' ? { brief: i.brief } : {}),
    ...(i.memory !== undefined ? { memory: i.memory } : {}),
    profile: i.config.profile,
    createdAt: i.createdAt,
    workflow: { ...i.workflow, graph: structuredClone({ nodes: i.graph.nodes, edges: i.graph.edges }) },
    config: flowConfig(i),
    started: false,
    lock: 'none',
    status: 'queued',
    insts: {},
    order: [],
    loops: {},
    outputs: {},
    findings: { bySource: {}, resolved: [], list: [] },
    checks: {},
    snaps: {},
    sessions: {},
    allowRules: [],
    cards: [],
    requests: {},
    counters: { req: 0, card: 0, spawn: 0, stream: {} },
    timers: {},
    spentUsd: null,
    tokens: 0,
    filesChanged: 0,
    notes: i.labOf !== undefined ? [LAB_TEXT.notApplied] : [],
    ...(i.labOf !== undefined ? { labOf: { trialId: i.labOf.trialId, attemptId: i.labOf.attemptId } } : {}),
    ...(i.copy !== undefined ? { copy: { path: i.copy.path, tree: i.copy.tree } } : {}),
  }
}
