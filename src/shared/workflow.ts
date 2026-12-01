// Workflows: a run's pipeline as a graph of nodes and edges, and agents (a role plus a prompt template). The Built-in
// workflow is built here in code (it is never a file) and draws today's pipeline: a depth branch, Clarify and Research,
// Plan, the plan check, Tests and the red check, Implement or the Quick build, Verify, the secret scan, the acceptance
// review, Review, Critic and Security side by side, the Fix check and Fix until green, Deploy and Explain. User and
// project copies are JSON files core loads and validates (core/workflows/). A copy that keeps the Built-in's shape
// compiles to a config layer of run overrides (the classic engine); any other graph needs the Flow engine.
// Everything here is pure: the schemas, the validator (plain-words issues), the Built-in builder, classify() and the
// classic compile.
import { z } from 'zod'
import {
  EffortZ,
  ExtensionLevelZ,
  FIX_TRIGGERS,
  ModelIdZ,
  TemplateNameZ,
  VendorIdZ,
  WORKFLOW_ID_PATTERN,
  WorkflowIdZ,
} from './config-schema.ts'
import type { ConfigScope, RunOverrides } from './config-schema.ts'
import { DEPTH_SETTINGS } from './depth.ts'
import { FIX_ROUNDS_MAX } from './run.ts'

export { WORKFLOW_ID_PATTERN, WorkflowIdZ }

// ---- ids and limits ---------------------------------------------------------------------------------------------

/** The Built-in workflow's id (reserved: no file may use it). */
export const BUILTIN_WORKFLOW_ID = 'builtin'
/** The example that ships beside the Built-in: the same steps, with Implement built in parts (a Split node). */
export const SPLIT_EXAMPLE_ID = 'split-builder'
/** An agent id, a node id: lower case letters, digits and dashes, up to 40. */
export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/
export const NODE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/
export const EDGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
/** A workflow or agent file larger than this is refused. */
export const WORKFLOW_FILE_MAX_BYTES = 256 * 1024
export const WORKFLOW_NODES_MAX = 60
export const WORKFLOW_EDGES_MAX = 120
export const WORKFLOW_LABEL_MAX = 60
export const WORKFLOW_DESCRIPTION_MAX = 300
export const AGENT_NAME_MAX = 40
/** The most rounds a loop node may run. */
export const LOOP_ROUNDS_MAX = 5
/** How deep predicates may nest. */
export const PREDICATE_DEPTH_MAX = 6

export const AgentIdZ = z
  .string()
  .regex(AGENT_ID_PATTERN, 'Not an agent id (lower case letters, digits and dashes, up to 40)')
export const NodeIdZ = z
  .string()
  .regex(NODE_ID_PATTERN, 'Not a node id (lower case letters, digits and dashes, up to 40)')

// ---- agents -----------------------------------------------------------------------------------------------------

/** What an agent can stand in for. */
export const AGENT_ROLES = [
  'clarify',
  'research',
  'plan',
  'tests',
  'implement',
  'direct',
  'acceptance',
  'review',
  'critic',
  'security',
  'fix',
  'recheck',
  'deploy',
  'explain',
] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

/** Roles that only read: they cannot be given an editing mode. */
export const READONLY_ROLES = [
  'clarify',
  'research',
  'plan',
  'acceptance',
  'review',
  'critic',
  'security',
  'recheck',
  'explain',
] as const satisfies readonly AgentRole[]

export function isReadonlyRole(role: AgentRole): boolean {
  return (READONLY_ROLES as readonly string[]).includes(role)
}

/** The prompt template kind an agent's text is checked as (its placeholders): the role, the Quick build's is Implement's. */
export type AgentTemplateKind = Exclude<AgentRole, 'direct'>
export function agentTemplateKind(role: AgentRole): AgentTemplateKind {
  return role === 'direct' ? 'implement' : role
}

/** Modes a node or an agent may name (`full` is Auto mode's alone). */
export const NODE_MODES = ['readonly', 'autoedit'] as const
export type NodeMode = (typeof NODE_MODES)[number]

export const AgentDefaultsZ = z
  .strictObject({
    vendor: VendorIdZ,
    model: ModelIdZ,
    effort: EffortZ,
    mode: z.enum(NODE_MODES),
    extensions: ExtensionLevelZ,
  })
  .partial()
export type AgentDefaults = z.infer<typeof AgentDefaultsZ>

export const AgentZ = z.strictObject({
  $schema: z.string().max(2048).optional(),
  id: AgentIdZ,
  version: z.literal(1),
  name: z.string().trim().min(1).max(AGENT_NAME_MAX),
  /** For people: what the agent is for (the persona's own words live in its prompt). */
  description: z.string().trim().max(WORKFLOW_DESCRIPTION_MAX).optional(),
  role: z.enum(AGENT_ROLES),
  /** The agent it was duplicated from. */
  basedOn: AgentIdZ.optional(),
  /** Its prompt template: a built-in agent's is its step's own, a copy's is `agent-<id>`. */
  promptTemplate: TemplateNameZ.unwrap(),
  /** Settings a node that uses the agent takes unless it sets its own. */
  defaults: AgentDefaultsZ.optional(),
})
export type Agent = z.infer<typeof AgentZ>

/** A copy's prompt template name. */
export function agentTemplateName(id: string): string {
  return `agent-${id}`
}

const builtinAgent = (
  id: string,
  name: string,
  role: AgentRole,
  promptTemplate: string,
  description: string,
): Agent => ({ id, version: 1, name, description, role, promptTemplate })

/** The built-in agents (locked; Duplicate makes an editable copy), one per built-in prompt. */
export const BUILTIN_AGENTS: readonly Agent[] = [
  builtinAgent('clarifier', 'Clarifier', 'clarify', 'clarify', 'Asks a few questions before planning.'),
  builtinAgent(
    'plain-clarifier',
    'Plain clarifier',
    'clarify',
    'clarify-easy',
    'Asks about the outcome in plain words, never the technology.',
  ),
  builtinAgent(
    'researcher',
    'Researcher',
    'research',
    'research',
    'Studies the problem space, with sources.',
  ),
  builtinAgent('planner', 'Planner', 'plan', 'plan', 'Writes the plan and its acceptance criteria.'),
  builtinAgent('test-writer', 'Test writer', 'tests', 'tests', 'Writes the tests first, before the build.'),
  builtinAgent('builder', 'Builder', 'implement', 'implement', 'Builds the plan.'),
  builtinAgent(
    'direct-builder',
    'Direct builder',
    'direct',
    'direct',
    'Builds a small change in one strong session.',
  ),
  builtinAgent(
    'acceptance-checker',
    'Acceptance checker',
    'acceptance',
    'acceptance',
    "Marks each of the plan's criteria met or not, with evidence.",
  ),
  builtinAgent('reviewer', 'Reviewer', 'review', 'review', 'Reviews the change for problems.'),
  builtinAgent('critic', 'Critic', 'critic', 'critic', 'Questions the approach and what is missing.'),
  builtinAgent(
    'security-reviewer',
    'Security reviewer',
    'security',
    'security',
    'Looks for security problems in the change.',
  ),
  builtinAgent('fixer', 'Fixer', 'fix', 'fix', 'Fixes what the reviewers and checks found.'),
  builtinAgent(
    'rechecker',
    'Re-checker',
    'recheck',
    'recheck',
    'Checks that each fix resolved its finding (internal).',
  ),
  builtinAgent('deployer', 'Deployer', 'deploy', 'deploy', 'Writes the deploy setup the target needs.'),
  builtinAgent('explainer', 'Explainer', 'explain', 'explain', 'Explains the result in plain language.'),
  builtinAgent(
    'plain-explainer',
    'Plain explainer',
    'explain',
    'explain-easy',
    'Explains a document or report in words for anyone.',
  ),
]
export const BUILTIN_AGENT_IDS: readonly string[] = BUILTIN_AGENTS.map((a) => a.id)
/** A built-in agent that is Dim Factory's own: it cannot be duplicated. */
export const INTERNAL_AGENT_IDS: readonly string[] = ['rechecker']

export function isBuiltinAgentId(id: string): boolean {
  return BUILTIN_AGENT_IDS.includes(id)
}

/** The built-in agent each role node of the Built-in workflow uses. */
export const DEFAULT_AGENT_OF: Readonly<Record<AgentRole, string>> = {
  clarify: 'clarifier',
  research: 'researcher',
  plan: 'planner',
  tests: 'test-writer',
  implement: 'builder',
  direct: 'direct-builder',
  acceptance: 'acceptance-checker',
  review: 'reviewer',
  critic: 'critic',
  security: 'security-reviewer',
  fix: 'fixer',
  recheck: 'rechecker',
  deploy: 'deployer',
  explain: 'explainer',
}

/** An agent's own problems (the workflow validator checks how nodes use it). */
export function validateAgent(a: Agent): string[] {
  const out: string[] = []
  if (isReadonlyRole(a.role) && a.defaults?.mode === 'autoedit') {
    out.push(`${ROLE_WORD[a.role]} only reads: the agent cannot be set to edit files`)
  }
  if (a.role === 'recheck' && !isBuiltinAgentId(a.id)) {
    out.push('The re-check is internal: only the built-in Re-checker can do it')
  }
  return out
}

// ---- predicates -------------------------------------------------------------------------------------------------

export const CMPS = ['<', '<=', '==', '>=', '>'] as const
export type Cmp = (typeof CMPS)[number]

export type Predicate =
  | { kind: 'always' }
  | {
      kind: 'findings'
      op: Cmp
      value: number
      severity: 'must' | 'should' | 'any'
      evidence?: boolean | undefined
    }
  | { kind: 'check'; node: string; is: 'passed' | 'failed' }
  | { kind: 'depth'; is: 'direct' | 'full' }
  | { kind: 'changed'; op: Cmp; value: number }
  | { kind: 'cost'; op: Cmp; usd: number }
  | { kind: 'minutes'; op: Cmp; value: number }
  | { kind: 'output'; node: string; path: string; equals: string | number | boolean }
  | { kind: 'text'; node: string; contains: string }
  | { kind: 'all'; of: Predicate[] }
  | { kind: 'any'; of: Predicate[] }
  | { kind: 'not'; of: Predicate }

const CmpZ = z.enum(CMPS)
const PREDICATE_LIST_MAX = 20
export const PredicateZ: z.ZodType<Predicate> = z.lazy(() =>
  z.union([
    z.strictObject({ kind: z.literal('always') }),
    z.strictObject({
      kind: z.literal('findings'),
      op: CmpZ,
      value: z.number().int().min(0).max(1000),
      severity: z.enum(['must', 'should', 'any']),
      evidence: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.literal('check'), node: NodeIdZ, is: z.enum(['passed', 'failed']) }),
    z.strictObject({ kind: z.literal('depth'), is: z.enum(['direct', 'full']) }),
    z.strictObject({ kind: z.literal('changed'), op: CmpZ, value: z.number().int().min(0).max(100_000) }),
    z.strictObject({ kind: z.literal('cost'), op: CmpZ, usd: z.number().min(0).max(10_000) }),
    z.strictObject({ kind: z.literal('minutes'), op: CmpZ, value: z.number().int().min(0).max(1_440) }),
    z.strictObject({
      kind: z.literal('output'),
      node: NodeIdZ,
      path: z.string().regex(/^[A-Za-z0-9_.[\]-]{1,200}$/, 'Not a field path'),
      equals: z.union([z.string().max(500), z.number(), z.boolean()]),
    }),
    z.strictObject({ kind: z.literal('text'), node: NodeIdZ, contains: z.string().min(1).max(500) }),
    z.strictObject({ kind: z.literal('all'), of: z.array(PredicateZ).min(1).max(PREDICATE_LIST_MAX) }),
    z.strictObject({ kind: z.literal('any'), of: z.array(PredicateZ).min(1).max(PREDICATE_LIST_MAX) }),
    z.strictObject({ kind: z.literal('not'), of: PredicateZ }),
  ]),
)

// ---- nodes and edges --------------------------------------------------------------------------------------------

export const NODE_KINDS = [
  'start',
  'end',
  'agent',
  'check',
  'gate',
  'branch',
  'join',
  'loop',
  'bestOf',
  'split',
] as const
export type NodeKind = (typeof NODE_KINDS)[number]
export const NODE_STATES = ['auto', 'on', 'off'] as const
export type NodeState = (typeof NODE_STATES)[number]
export const AGENT_OUTPUTS = [
  'none',
  'plan',
  'findings',
  'questions',
  'research',
  'acceptance',
  'json',
] as const
export type AgentOutput = (typeof AGENT_OUTPUTS)[number]
export const CHECK_ROLES = ['verify-red', 'verify-1', 'verify-2', 'scan'] as const
export const CHECK_KINDS = ['verify', 'verify-red', 'scan'] as const
export const GATE_ROLES = ['gate-plan', 'gate-fix'] as const
export const JOIN_RULES = ['all', 'any', 'first'] as const
export const BEST_OF_PICKS = ['checks', 'ask'] as const
/** Split: what happens to files two parts both changed (a merge agent first, or ask straight away). */
export const SPLIT_ON_CONFLICT = ['merge-agent', 'ask'] as const
/** Split: whether each part's checks run in its copy (one copy at a time: copies share ports and services). */
export const SPLIT_PART_CHECKS = ['off', 'serial'] as const
/** Split: the most parts a planner may make, and the default. */
export const SPLIT_PARTS_MAX = 6
export const SPLIT_PARTS_DEFAULT = 4

const PositionZ = z.strictObject({
  x: z.number().min(-1_000_000).max(1_000_000),
  y: z.number().min(-1_000_000).max(1_000_000),
})
const nodeBase = {
  id: NodeIdZ,
  label: z.string().trim().min(1).max(WORKFLOW_LABEL_MAX).optional(),
  position: PositionZ,
  note: z.string().max(WORKFLOW_DESCRIPTION_MAX).optional(),
}
const NodeStateZ = z.enum(NODE_STATES)
/** Which session an agent node starts from: Dim Factory's choice, a fresh one, or another node's (continued or forked). */
export const NodeSessionZ = z.union([
  z.enum(['auto', 'fresh']),
  z.strictObject({ continue: NodeIdZ }),
  z.strictObject({ fork: NodeIdZ }),
])
export type NodeSession = z.infer<typeof NodeSessionZ>

export const StartNodeZ = z.strictObject({ ...nodeBase, kind: z.literal('start') })
export const EndNodeZ = z.strictObject({ ...nodeBase, kind: z.literal('end') })
export const AgentNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('agent'),
  /** One of the Built-in's steps (absent: a custom node, Flow engine only). */
  role: z.enum(AGENT_ROLES).optional(),
  agent: AgentIdZ,
  state: NodeStateZ,
  vendor: VendorIdZ.optional(),
  model: ModelIdZ.optional(),
  effort: EffortZ.optional(),
  mode: z.enum(NODE_MODES).optional(),
  extensions: ExtensionLevelZ.optional(),
  session: NodeSessionZ.optional(),
  output: z.enum(AGENT_OUTPUTS),
  /** The fix role only: what sends a finding to Fix. */
  fixTrigger: z.enum(FIX_TRIGGERS).optional(),
})
export const CheckNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('check'),
  role: z.enum(CHECK_ROLES).optional(),
  check: z.enum(CHECK_KINDS),
  state: NodeStateZ,
})
export const GateNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('gate'),
  role: z.enum(GATE_ROLES).optional(),
  state: NodeStateZ,
  /** A custom gate's question. */
  question: z.string().trim().min(1).max(WORKFLOW_DESCRIPTION_MAX).optional(),
})
export const BranchNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('branch'),
  role: z.literal('depth').optional(),
  /** The depth branch: decide per run, or always one path. */
  depth: z.enum(DEPTH_SETTINGS).optional(),
  /** A custom branch's condition (`yes` when it holds). */
  when: PredicateZ.optional(),
})
export const JoinNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('join'),
  role: z.literal('reviewers').optional(),
  rule: z.enum(JOIN_RULES),
})
export const LoopNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('loop'),
  role: z.literal('fix-loop').optional(),
  /** The most rounds (Fix until green: absent means as the settings say). */
  maxRounds: z.number().int().min(1).max(LOOP_ROUNDS_MAX).optional(),
  until: PredicateZ,
  maxCostUsd: z.number().positive().max(10_000).optional(),
  maxMinutes: z.number().int().min(1).max(1_440).optional(),
  stopOnNoProgress: z.boolean(),
})
export const BestOfNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('bestOf'),
  agent: AgentIdZ,
  sides: z
    .array(z.strictObject({ vendor: VendorIdZ, model: ModelIdZ.optional() }))
    .min(2)
    .max(3),
  pick: z.enum(BEST_OF_PICKS),
})
/**
 * Split: a read-only planner divides the task into parts; each part is built in its own copy at once; the parts are
 * merged three-way and the result written into the folder (conflicts to a merge agent, then a card).
 */
export const SplitNodeZ = z.strictObject({
  ...nodeBase,
  kind: z.literal('split'),
  planner: AgentIdZ,
  builder: AgentIdZ,
  /** Settles files two parts both changed (absent: the builder's agent does it). */
  merger: AgentIdZ.optional(),
  maxParts: z.number().int().min(2).max(SPLIT_PARTS_MAX),
  /** Parts building at once (absent: all of them). */
  concurrency: z.number().int().min(1).max(SPLIT_PARTS_MAX).optional(),
  partChecks: z.enum(SPLIT_PART_CHECKS),
  onConflict: z.enum(SPLIT_ON_CONFLICT),
  maxCostUsd: z.number().positive().max(10_000).optional(),
})
export const WorkflowNodeZ = z.discriminatedUnion('kind', [
  StartNodeZ,
  EndNodeZ,
  AgentNodeZ,
  CheckNodeZ,
  GateNodeZ,
  BranchNodeZ,
  JoinNodeZ,
  LoopNodeZ,
  BestOfNodeZ,
  SplitNodeZ,
])
export type WorkflowNode = z.infer<typeof WorkflowNodeZ>
export type AgentNode = z.infer<typeof AgentNodeZ>
export type CheckNode = z.infer<typeof CheckNodeZ>
export type GateNode = z.infer<typeof GateNodeZ>
export type BranchNode = z.infer<typeof BranchNodeZ>
export type JoinNode = z.infer<typeof JoinNodeZ>
export type LoopNode = z.infer<typeof LoopNodeZ>
export type BestOfNode = z.infer<typeof BestOfNodeZ>
export type SplitNode = z.infer<typeof SplitNodeZ>

export const WorkflowEdgeZ = z.strictObject({
  id: z.string().regex(EDGE_ID_PATTERN, 'Not an edge id'),
  from: NodeIdZ,
  /** The handle it leaves from (absent: `out`, for nodes with one way out). */
  fromHandle: z
    .string()
    .regex(/^[a-z]{1,20}$/, 'Not a handle name')
    .optional(),
  to: NodeIdZ,
})
export type WorkflowEdge = z.infer<typeof WorkflowEdgeZ>

export const WorkflowZ = z.strictObject({
  $schema: z.string().max(2048).optional(),
  id: WorkflowIdZ,
  version: z.literal(1),
  name: z.string().trim().min(1).max(WORKFLOW_LABEL_MAX),
  description: z.string().trim().max(WORKFLOW_DESCRIPTION_MAX).optional(),
  /** The workflow it was duplicated from. */
  basedOn: WorkflowIdZ.optional(),
  nodes: z.array(WorkflowNodeZ).min(1).max(WORKFLOW_NODES_MAX),
  edges: z.array(WorkflowEdgeZ).max(WORKFLOW_EDGES_MAX),
})
export type Workflow = z.infer<typeof WorkflowZ>

/** A problem with a workflow, in plain words, pinned to a node or an edge when it is about one. */
export interface WorkflowIssue {
  nodeId?: string
  edgeId?: string
  message: string
}

// ---- words ------------------------------------------------------------------------------------------------------

const ROLE_WORD: Readonly<Record<AgentRole, string>> = {
  clarify: 'Clarify',
  research: 'Research',
  plan: 'Plan',
  tests: 'Tests',
  implement: 'Implement',
  direct: 'Quick build',
  acceptance: 'Acceptance review',
  review: 'Review',
  critic: 'Critic',
  security: 'Security review',
  fix: 'Fix',
  recheck: 'Re-check',
  deploy: 'Deploy',
  explain: 'Explain it to me',
}

/** The Built-in's step names, by node id, in words. */
export const STEP_LABEL: Readonly<Record<string, string>> = {
  ...ROLE_WORD,
  start: 'Start',
  end: 'End',
  depth: 'How big is it?',
  'gate-plan': 'Plan check',
  'verify-red': 'Red check',
  'verify-1': 'Verify',
  scan: 'Secret scan',
  reviewers: 'Reviewers',
  'gate-fix': 'Fix check',
  'fix-loop': 'Fix until green',
  'verify-2': 'Verify after Fix',
}

const KIND_WORD: Readonly<Record<NodeKind, string>> = {
  start: 'start',
  end: 'end',
  agent: 'agent',
  check: 'check',
  gate: 'gate',
  branch: 'branch',
  join: 'join',
  loop: 'loop',
  bestOf: 'best of',
  split: 'split',
}

/** A node as people read it: its label, else its step's name, else its id. */
export function nodeName(
  n: Pick<WorkflowNode, 'id'> & { label?: string | undefined; role?: string | undefined },
): string {
  return n.label ?? (n.role !== undefined ? STEP_LABEL[n.role] : undefined) ?? STEP_LABEL[n.id] ?? n.id
}

export const ENGINE_LABEL: Readonly<Record<WorkflowEngine, string>> = { classic: 'Classic', flow: 'Flow' }

// ---- the Built-in workflow --------------------------------------------------------------------------------------

const COL = 240
const ROW = 160
const at = (col: number, row: number): { x: number; y: number } => ({ x: col * COL, y: row * ROW })

/** The fix loop's stop rule: no open [must] finding and Verify after Fix passed. */
export const FIX_LOOP_UNTIL: Predicate = {
  kind: 'all',
  of: [
    { kind: 'findings', op: '==', value: 0, severity: 'must' },
    { kind: 'check', node: 'verify-2', is: 'passed' },
  ],
}

const OUTPUT_OF: Readonly<Record<AgentRole, AgentOutput>> = {
  clarify: 'questions',
  research: 'research',
  plan: 'plan',
  tests: 'none',
  implement: 'none',
  direct: 'none',
  acceptance: 'acceptance',
  review: 'findings',
  critic: 'findings',
  security: 'findings',
  fix: 'none',
  recheck: 'findings',
  deploy: 'none',
  explain: 'none',
}

const agentStep = (role: AgentRole, col: number, row: number): AgentNode => ({
  id: role,
  kind: 'agent',
  role,
  agent: DEFAULT_AGENT_OF[role],
  state: 'auto',
  output: OUTPUT_OF[role],
  position: at(col, row),
})

/**
 * The Built-in workflow: today's pipeline, every step `auto` ("as your settings, profile and recipe say"), so it runs
 * exactly as a run with no workflow does. Node ids equal their roles; positions are fixed, left to right. A fresh
 * copy each call.
 */
export function builtinWorkflow(): Workflow {
  const nodes: WorkflowNode[] = [
    { id: 'start', kind: 'start', position: at(0, 0) },
    { id: 'depth', kind: 'branch', role: 'depth', depth: 'auto', position: at(1, 0) },
    agentStep('clarify', 2, 0),
    agentStep('research', 3, 0),
    agentStep('plan', 4, 0),
    { id: 'gate-plan', kind: 'gate', role: 'gate-plan', state: 'auto', position: at(5, 0) },
    agentStep('tests', 6, 0),
    {
      id: 'verify-red',
      kind: 'check',
      role: 'verify-red',
      check: 'verify-red',
      state: 'auto',
      position: at(7, 0),
    },
    agentStep('implement', 8, 0),
    agentStep('direct', 4, 1),
    { id: 'verify-1', kind: 'check', role: 'verify-1', check: 'verify', state: 'auto', position: at(0, 4) },
    { id: 'scan', kind: 'check', role: 'scan', check: 'scan', state: 'auto', position: at(1, 4) },
    agentStep('acceptance', 2, 4),
    agentStep('review', 3, 3),
    agentStep('critic', 3, 4),
    agentStep('security', 3, 5),
    { id: 'reviewers', kind: 'join', role: 'reviewers', rule: 'all', position: at(4, 4) },
    { id: 'gate-fix', kind: 'gate', role: 'gate-fix', state: 'auto', position: at(5, 4) },
    {
      id: 'fix-loop',
      kind: 'loop',
      role: 'fix-loop',
      until: structuredClone(FIX_LOOP_UNTIL),
      stopOnNoProgress: true,
      position: at(6, 4),
    },
    agentStep('fix', 7, 5),
    { id: 'verify-2', kind: 'check', role: 'verify-2', check: 'verify', state: 'auto', position: at(8, 5) },
    agentStep('recheck', 9, 5),
    agentStep('deploy', 7, 6.5),
    agentStep('explain', 8, 6.5),
    { id: 'end', kind: 'end', position: at(9, 6.5) },
  ]
  return {
    id: BUILTIN_WORKFLOW_ID,
    version: 1,
    name: 'Built-in',
    description: 'How Dim Factory runs a task: plan, build, review and fix, as your settings say.',
    nodes,
    edges: CANONICAL_EDGES.map(([from, to, handle]) => ({
      id: `e-${from}-${to}`,
      from,
      ...(handle !== undefined ? { fromHandle: handle } : {}),
      to,
    })),
  }
}

/**
 * The Split builder example: the Built-in with its Implement step replaced by a Split node (the planner divides, the
 * builder builds each part, a merge agent settles conflicts), so a Lab trial against the Built-in compares only how
 * the build is done. Locked like the Built-in; a fresh copy each call.
 */
export function splitExampleWorkflow(): Workflow {
  const base = builtinWorkflow()
  const swap = (id: string): string => (id === 'implement' ? 'split' : id)
  return {
    ...base,
    id: SPLIT_EXAMPLE_ID,
    name: 'Split builder',
    description:
      'The Built-in, with the build divided into parts that are built at the same time in copies, then merged.',
    nodes: base.nodes.map((n) =>
      n.id === 'implement'
        ? {
            id: 'split',
            kind: 'split',
            label: 'Build in parts',
            planner: 'planner',
            builder: 'builder',
            maxParts: SPLIT_PARTS_DEFAULT,
            partChecks: 'off',
            onConflict: 'merge-agent',
            position: n.position,
          }
        : n,
    ),
    edges: base.edges.map((e) => ({
      ...e,
      id: `e-${swap(e.from)}-${swap(e.to)}`,
      from: swap(e.from),
      to: swap(e.to),
    })),
  }
}

/** The Built-in's edges: [from, to, handle?]. */
const CANONICAL_EDGES: readonly (readonly [string, string, string?])[] = [
  ['start', 'depth'],
  ['depth', 'clarify', 'full'],
  ['clarify', 'research'],
  ['research', 'plan'],
  ['plan', 'gate-plan'],
  ['gate-plan', 'tests'],
  ['tests', 'verify-red'],
  ['verify-red', 'implement'],
  ['implement', 'verify-1'],
  ['depth', 'direct', 'direct'],
  ['direct', 'verify-1'],
  ['verify-1', 'scan'],
  ['scan', 'acceptance'],
  ['acceptance', 'review'],
  ['acceptance', 'critic'],
  ['acceptance', 'security'],
  ['review', 'reviewers'],
  ['critic', 'reviewers'],
  ['security', 'reviewers'],
  ['reviewers', 'gate-fix'],
  ['gate-fix', 'fix-loop'],
  ['fix-loop', 'fix', 'body'],
  ['fix', 'verify-2'],
  ['verify-2', 'recheck'],
  ['recheck', 'fix-loop'],
  ['fix-loop', 'deploy', 'done'],
  ['deploy', 'explain'],
  ['explain', 'end'],
]

/** The Built-in's nodes by id (kind and role), built once. */
const CANONICAL_NODES: ReadonlyMap<string, WorkflowNode> = new Map(
  builtinWorkflow().nodes.map((n) => [n.id, n]),
)

// ---- graph helpers ----------------------------------------------------------------------------------------------

/** The handles a node leaves from. */
export function handlesOf(n: WorkflowNode): readonly string[] {
  switch (n.kind) {
    case 'end':
      return []
    case 'branch':
      return n.role === 'depth' ? ['direct', 'full'] : ['yes', 'no']
    case 'loop':
      return ['body', 'done']
    case 'start':
    case 'agent':
    case 'check':
    case 'gate':
    case 'join':
    case 'bestOf':
    case 'split':
      return ['out']
  }
}

const handleOf = (e: WorkflowEdge): string => e.fromHandle ?? 'out'
const roleOf = (n: WorkflowNode): string | undefined => ('role' in n ? n.role : undefined)

interface Graph {
  nodes: Map<string, WorkflowNode>
  out: Map<string, WorkflowEdge[]>
  into: Map<string, WorkflowEdge[]>
  /** Edges from a loop's body back into the loop. */
  back: Set<WorkflowEdge>
}

function graphOf(wf: Pick<Workflow, 'nodes' | 'edges'>): Graph {
  const nodes = new Map<string, WorkflowNode>()
  for (const n of wf.nodes) if (!nodes.has(n.id)) nodes.set(n.id, n)
  const out = new Map<string, WorkflowEdge[]>()
  const into = new Map<string, WorkflowEdge[]>()
  for (const e of wf.edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) continue
    out.set(e.from, [...(out.get(e.from) ?? []), e])
    into.set(e.to, [...(into.get(e.to) ?? []), e])
  }
  const back = new Set<WorkflowEdge>()
  for (const n of nodes.values()) {
    if (n.kind !== 'loop') continue
    const body = (out.get(n.id) ?? []).filter((e) => handleOf(e) === 'body').map((e) => e.to)
    const inBody = reach(out, body, new Set(), n.id)
    for (const e of into.get(n.id) ?? []) if (inBody.has(e.from)) back.add(e)
  }
  return { nodes, out, into, back }
}

/** Every node reachable from `from` (themselves included), never entering `stop`, skipping `skip` edges. */
function reach(
  out: Map<string, WorkflowEdge[]>,
  from: readonly string[],
  skip: ReadonlySet<WorkflowEdge>,
  stop?: string,
): Set<string> {
  const seen = new Set<string>()
  const todo = from.filter((id) => id !== stop)
  while (todo.length > 0) {
    const id = todo.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    for (const e of out.get(id) ?? []) if (!skip.has(e) && e.to !== stop && !seen.has(e.to)) todo.push(e.to)
  }
  return seen
}

/** Nodes that can reach `to` (themselves included), along every edge. */
function ancestors(g: Graph, to: string): Set<string> {
  const seen = new Set<string>()
  const todo = [to]
  while (todo.length > 0) {
    const id = todo.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    for (const e of g.into.get(id) ?? []) if (!seen.has(e.from)) todo.push(e.from)
  }
  return seen
}

function predicateNodes(p: Predicate, depth = 1): { nodes: string[]; tooDeep: boolean } {
  const nodes: string[] = []
  let tooDeep = depth > PREDICATE_DEPTH_MAX
  switch (p.kind) {
    case 'check':
    case 'output':
    case 'text':
      nodes.push(p.node)
      break
    case 'all':
    case 'any':
      for (const q of p.of) {
        const r = predicateNodes(q, depth + 1)
        nodes.push(...r.nodes)
        tooDeep ||= r.tooDeep
      }
      break
    case 'not': {
      const r = predicateNodes(p.of, depth + 1)
      nodes.push(...r.nodes)
      tooDeep ||= r.tooDeep
      break
    }
    case 'always':
    case 'findings':
    case 'depth':
    case 'changed':
    case 'cost':
    case 'minutes':
      break
  }
  return { nodes, tooDeep }
}

const deepEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    )
  }
  return v
}

function agentMap(agents: Iterable<Agent> | undefined): Map<string, Agent> {
  const m = new Map<string, Agent>()
  for (const a of BUILTIN_AGENTS) m.set(a.id, a)
  for (const a of agents ?? []) m.set(a.id, a)
  return m
}

// ---- validation -------------------------------------------------------------------------------------------------

export interface ValidateWorkflowOptions {
  /** The agents nodes may use (the built-in ones are always there). */
  agents?: Iterable<Agent>
  /** The workflow is a project file (committed and shared): a read-only step cannot be given every extension. */
  projectLayer?: boolean
}

const EDITING_KINDS = (n: WorkflowNode, agents: Map<string, Agent>): boolean => {
  if (n.kind === 'bestOf' || n.kind === 'split') return true
  if (n.kind !== 'agent') return false
  const role = agents.get(n.agent)?.role ?? n.role
  return role !== undefined && !isReadonlyRole(role)
}

/**
 * Every problem with a workflow, in plain words: exactly one Start and at least one End; every node reachable from
 * Start and able to reach an End; edges between existing nodes, from valid handles; cycles only through a loop's body;
 * loops capped; joins with two or more inputs; one edge per branch handle; predicates naming nodes that come before
 * them; agents that exist and fit their nodes; no editing mode for a read-only role; no two editing agents on
 * parallel paths (outside a Best of or a Split); unique ids. Empty: the workflow is valid.
 */
export function validateWorkflow(wf: Workflow, o: ValidateWorkflowOptions = {}): WorkflowIssue[] {
  const issues: WorkflowIssue[] = []
  const add = (message: string, at: { nodeId?: string; edgeId?: string } = {}): void => {
    issues.push({ ...at, message })
  }
  const agents = agentMap(o.agents)

  // ---- ids ----
  const seenNodes = new Set<string>()
  for (const n of wf.nodes) {
    if (seenNodes.has(n.id)) add(`Two nodes have the id "${n.id}"`, { nodeId: n.id })
    seenNodes.add(n.id)
  }
  const seenEdges = new Set<string>()
  for (const e of wf.edges) {
    if (seenEdges.has(e.id)) add(`Two connections have the id "${e.id}"`, { edgeId: e.id })
    seenEdges.add(e.id)
  }
  const seenRoles = new Map<string, string>()
  for (const n of wf.nodes) {
    const role = roleOf(n)
    if (role === undefined) continue
    if (seenRoles.has(role)) {
      add(`Only one node can be the built-in ${STEP_LABEL[role] ?? role} step`, { nodeId: n.id })
    } else seenRoles.set(role, n.id)
  }

  // ---- start and end ----
  const starts = wf.nodes.filter((n) => n.kind === 'start')
  const ends = wf.nodes.filter((n) => n.kind === 'end')
  if (starts.length === 0) add('The workflow needs a Start')
  for (const extra of starts.slice(1)) add('A workflow has exactly one Start', { nodeId: extra.id })
  if (ends.length === 0) add('The workflow needs at least one End')

  // ---- edges ----
  const g = graphOf(wf)
  const seenLinks = new Set<string>()
  for (const e of wf.edges) {
    const from = g.nodes.get(e.from)
    const to = g.nodes.get(e.to)
    if (from === undefined)
      add(`This connection starts at "${e.from}", which is not a node here`, { edgeId: e.id })
    if (to === undefined) add(`This connection ends at "${e.to}", which is not a node here`, { edgeId: e.id })
    if (from === undefined || to === undefined) continue
    const handles = handlesOf(from)
    if (handles.length === 0) add(`${nodeName(from)} is an End: nothing leaves it`, { edgeId: e.id })
    else if (e.fromHandle === undefined && !handles.includes('out')) {
      add(`Say which way this connection leaves ${nodeName(from)} (${handles.join(' or ')})`, {
        edgeId: e.id,
      })
    } else if (!handles.includes(handleOf(e))) {
      add(`${nodeName(from)} has no "${handleOf(e)}" way out (it has ${handles.join(' and ')})`, {
        edgeId: e.id,
      })
    }
    if (to.kind === 'start') add('Nothing can lead into Start', { edgeId: e.id })
    if (e.from === e.to) add(`${nodeName(from)} cannot lead to itself`, { edgeId: e.id })
    const key = `${e.from}|${handleOf(e)}|${e.to}`
    if (seenLinks.has(key)) add(`${nodeName(from)} is connected to ${nodeName(to)} twice`, { edgeId: e.id })
    seenLinks.add(key)
  }

  // ---- reachability ----
  const start = starts[0]
  if (start !== undefined) {
    const reached = reach(g.out, [start.id], new Set())
    for (const n of g.nodes.values()) {
      if (!reached.has(n.id)) add(`Start never leads to ${nodeName(n)}`, { nodeId: n.id })
    }
  }
  if (ends.length > 0) {
    const toEnd = new Set<string>()
    for (const end of ends) for (const id of ancestors(g, end.id)) toEnd.add(id)
    for (const n of g.nodes.values()) {
      if (!toEnd.has(n.id)) add(`${nodeName(n)} never reaches an End`, { nodeId: n.id })
    }
  }

  // ---- cycles: only back into a loop from its body ----
  const cyclic = cycleEdge(g)
  if (cyclic !== undefined) {
    add('This connection makes a circle: only a loop node can repeat steps (its body leads back to it)', {
      edgeId: cyclic.id,
    })
  }

  // ---- per kind ----
  for (const n of g.nodes.values()) {
    const outs = g.out.get(n.id) ?? []
    const ins = g.into.get(n.id) ?? []
    const name = nodeName(n)
    switch (n.kind) {
      case 'loop': {
        if (n.role === undefined && n.maxRounds === undefined) {
          add(`${name} needs a most-rounds cap`, { nodeId: n.id })
        }
        if (!outs.some((e) => handleOf(e) === 'body')) add(`${name} has no body to repeat`, { nodeId: n.id })
        else if (![...g.back].some((e) => e.to === n.id)) {
          add(`${name}'s body never leads back to it`, { nodeId: n.id })
        }
        if (!outs.some((e) => handleOf(e) === 'done'))
          add(`${name} has no way on when it is done`, { nodeId: n.id })
        predicateIssues(n.until, n, g, add)
        break
      }
      case 'join': {
        const from = new Set(ins.map((e) => e.from))
        if (from.size < 2) add(`${name} joins two or more steps; it has ${from.size}`, { nodeId: n.id })
        break
      }
      case 'branch': {
        for (const h of handlesOf(n)) {
          const count = outs.filter((e) => handleOf(e) === h).length
          if (count !== 1) {
            add(`${name}'s "${h}" way needs exactly one connection; it has ${count}`, { nodeId: n.id })
          }
        }
        if (n.role !== 'depth') {
          if (n.depth !== undefined)
            add(`Only the ${STEP_LABEL['depth']} branch takes a depth`, { nodeId: n.id })
          if (n.when === undefined) add(`${name} needs a condition`, { nodeId: n.id })
        }
        if (n.when !== undefined) predicateIssues(n.when, n, g, add)
        break
      }
      case 'check':
        if (n.role === 'scan' && n.state === 'off') {
          add('The secret scan always runs: it cannot be turned off', { nodeId: n.id })
        }
        break
      case 'agent':
        agentNodeIssues(n, g, agents, o, add)
        break
      case 'bestOf': {
        const a = agents.get(n.agent)
        if (a === undefined)
          add(`${name} uses the agent "${n.agent}", which does not exist`, { nodeId: n.id })
        else if (a.role === 'recheck') add(`${name} cannot use the re-check agent`, { nodeId: n.id })
        else if (isReadonlyRole(a.role))
          add(`${name} builds in copies: it needs an agent that edits files`, { nodeId: n.id })
        break
      }
      case 'split':
        splitNodeIssues(n, agents, name, add)
        break
      case 'start':
      case 'end':
      case 'gate':
        break
    }
  }

  // ---- editing agents on parallel paths ----
  const editing = [...g.nodes.values()].filter((n) => EDITING_KINDS(n, agents))
  if (editing.length > 1) {
    const dagReach = new Map<string, Set<string>>()
    const reachOf = (id: string): Set<string> => {
      let r = dagReach.get(id)
      if (r === undefined) {
        r = reach(g.out, [id], g.back)
        dagReach.set(id, r)
      }
      return r
    }
    const flagged = new Set<string>()
    for (let i = 0; i < editing.length; i++) {
      for (let j = i + 1; j < editing.length; j++) {
        const a = editing[i] as WorkflowNode
        const b = editing[j] as WorkflowNode
        if (reachOf(a.id).has(b.id) || reachOf(b.id).has(a.id)) continue
        if (!parallel(g, a.id, b.id, reachOf)) continue
        const key = `${a.id}|${b.id}`
        if (flagged.has(key)) continue
        flagged.add(key)
        add(
          `${nodeName(a)} and ${nodeName(b)} both change files at the same time; use a Best of or Split node to build in copies`,
          { nodeId: b.id },
        )
      }
    }
  }
  return issues
}

/** A Split node's agents fit their jobs, and its numbers agree. */
function splitNodeIssues(
  n: SplitNode,
  agents: Map<string, Agent>,
  name: string,
  add: (message: string, at?: { nodeId?: string }) => void,
): void {
  const at = { nodeId: n.id }
  const planner = agents.get(n.planner)
  if (planner === undefined) add(`${name} uses the planner "${n.planner}", which does not exist`, at)
  else if (planner.role === 'recheck' || !isReadonlyRole(planner.role))
    add(`${name}'s planner divides the task: it needs an agent that only reads`, at)
  for (const [what, id] of [
    ['builder', n.builder],
    ['merge agent', n.merger],
  ] as const) {
    if (id === undefined) continue
    const a = agents.get(id)
    if (a === undefined) add(`${name} uses the ${what} "${id}", which does not exist`, at)
    else if (a.role === 'recheck') add(`${name} cannot use the re-check agent`, at)
    else if (isReadonlyRole(a.role))
      add(`${name}'s ${what} works in copies: it needs an agent that edits files`, at)
  }
  if (n.concurrency !== undefined && n.concurrency > n.maxParts)
    add(`${name} cannot build more parts at once than it makes (${n.maxParts})`, at)
}

// ---- order warnings -----------------------------------------------------------------------------------------------

/** Roles that decide what to build: they belong before the build. */
const PREPARE_ROLES: ReadonlySet<AgentRole> = new Set(['clarify', 'research', 'plan'])
/** Roles that build. */
const BUILD_ROLES: ReadonlySet<AgentRole> = new Set(['tests', 'implement', 'direct'])
/** Roles that look over what was built. */
const REVIEW_ROLES: ReadonlySet<AgentRole> = new Set(['acceptance', 'review', 'critic', 'security'])
/** Roles that finish a run. */
const FINISH_ROLES: ReadonlySet<AgentRole> = new Set(['deploy', 'explain'])

/** The role a node works as: an agent's, a Best of's agent's, a Split's builder's. */
function workingRole(n: WorkflowNode, agents: Map<string, Agent>): AgentRole | undefined {
  if (n.kind === 'agent' || n.kind === 'bestOf') return agents.get(n.agent)?.role
  if (n.kind === 'split') return agents.get(n.builder)?.role
  return undefined
}

/**
 * Steps in an unusual order, by the role each step works as (built-in and custom agents alike): Clarify, Research or
 * Plan after a step that builds; Tests after Implement; a review with nothing built before it; Fix with no review or
 * check before it; a re-check with no Fix before it; Deploy or Explain with a build after it. A loop's way back does not
 * count as "before". Warnings only: there are good reasons for each (a review of code that is already there, a second
 * research round), so they never stop a save or a run. The Built-in has none.
 */
export function orderWarnings(
  wf: Pick<Workflow, 'nodes' | 'edges'>,
  o: Pick<ValidateWorkflowOptions, 'agents'> = {},
): WorkflowIssue[] {
  const agents = agentMap(o.agents)
  const g = graphOf(wf)
  const after = new Map<string, Set<string>>()
  const later = (id: string): Set<string> => {
    let r = after.get(id)
    if (r === undefined) {
      r = reach(g.out, [id], g.back)
      r.delete(id)
      after.set(id, r)
    }
    return r
  }
  const nodes = [...g.nodes.values()]
  const roleOf = new Map(nodes.map((n) => [n.id, workingRole(n, agents)]))
  const editing = (n: WorkflowNode): boolean => {
    const role = roleOf.get(n.id)
    return n.kind === 'bestOf' || n.kind === 'split' || (role !== undefined && !isReadonlyRole(role))
  }
  /** The nodes that come before `id` (not through a loop's way back). */
  const before = (id: string): WorkflowNode[] => nodes.filter((n) => n.id !== id && later(n.id).has(id))
  const out: WorkflowIssue[] = []
  for (const n of nodes) {
    const role = roleOf.get(n.id)
    if (role === undefined) continue
    const name = nodeName(n)
    const prior = before(n.id)
    const builtBefore = prior.find((p) => {
      const r = roleOf.get(p.id)
      return p.kind === 'bestOf' || p.kind === 'split' || (r !== undefined && BUILD_ROLES.has(r))
    })
    let message: string | undefined
    if (PREPARE_ROLES.has(role) && builtBefore !== undefined) {
      message = `${name} comes after ${nodeName(builtBefore)} has built: ${ROLE_WORD[role]} usually comes before the build`
    } else if (role === 'tests') {
      const impl = prior.find((p) => roleOf.get(p.id) === 'implement' || p.kind === 'split')
      if (impl !== undefined)
        message = `${name} writes the tests after ${nodeName(impl)} has built: written first, they can fail first`
    } else if (REVIEW_ROLES.has(role) && !prior.some(editing)) {
      message = `${name} comes before anything is built: it can only look at what the folder already holds`
    } else if (role === 'fix') {
      const found = prior.some((p) => {
        const r = roleOf.get(p.id)
        return (r !== undefined && REVIEW_ROLES.has(r)) || (p.kind === 'check' && p.check === 'verify')
      })
      if (!found) message = `${name} comes before any review or check: it has nothing found to fix`
    } else if (role === 'recheck' && !prior.some((p) => roleOf.get(p.id) === 'fix')) {
      message = `${name} comes before any Fix: there is nothing to re-check`
    } else if (FINISH_ROLES.has(role)) {
      const next = [...later(n.id)].map((id) => g.nodes.get(id) as WorkflowNode).find(editing)
      if (next !== undefined)
        message = `${name} comes before ${nodeName(next)} changes files: ${ROLE_WORD[role]} usually comes last`
    }
    if (message !== undefined) out.push({ nodeId: n.id, message })
  }
  return out
}

/** a and b sit on two branches of one fork (several connections from one way out), each reachable on its own side. */
function parallel(g: Graph, a: string, b: string, reachOf: (id: string) => Set<string>): boolean {
  for (const [, outs] of g.out) {
    const byHandle = new Map<string, WorkflowEdge[]>()
    for (const e of outs)
      if (!g.back.has(e)) byHandle.set(handleOf(e), [...(byHandle.get(handleOf(e)) ?? []), e])
    for (const edges of byHandle.values()) {
      if (edges.length < 2) continue
      for (const e1 of edges) {
        for (const e2 of edges) {
          if (e1 === e2) continue
          const r1 = reachOf(e1.to)
          const r2 = reachOf(e2.to)
          if (r1.has(a) && !r2.has(a) && r2.has(b) && !r1.has(b)) return true
        }
      }
    }
  }
  return false
}

/** An edge on a circle that does not go back into a loop from its body, or undefined. */
function cycleEdge(g: Graph): WorkflowEdge | undefined {
  const state = new Map<string, 1 | 2>()
  let found: WorkflowEdge | undefined
  const visit = (id: string): void => {
    state.set(id, 1)
    for (const e of g.out.get(id) ?? []) {
      if (found !== undefined) return
      if (g.back.has(e)) continue
      const s = state.get(e.to)
      if (s === 1) {
        found = e
        return
      }
      if (s === undefined) visit(e.to)
    }
    state.set(id, 2)
  }
  for (const id of g.nodes.keys()) {
    if (found !== undefined) break
    if (!state.has(id)) visit(id)
  }
  return found
}

function predicateIssues(
  p: Predicate,
  n: WorkflowNode,
  g: Graph,
  add: (message: string, at?: { nodeId?: string }) => void,
): void {
  const r = predicateNodes(p)
  const name = nodeName(n)
  if (r.tooDeep)
    add(`${name}'s condition nests too deep (at most ${PREDICATE_DEPTH_MAX} levels)`, { nodeId: n.id })
  const before = ancestors(g, n.id)
  for (const id of new Set(r.nodes)) {
    const target = g.nodes.get(id)
    if (target === undefined)
      add(`${name}'s condition names "${id}", which is not a node here`, { nodeId: n.id })
    else if (id === n.id || !before.has(id)) {
      add(`${name}'s condition names ${nodeName(target)}, which does not come before it`, { nodeId: n.id })
    }
  }
  const walk = (q: Predicate): void => {
    if (q.kind === 'all' || q.kind === 'any') q.of.forEach(walk)
    else if (q.kind === 'not') walk(q.of)
    else if (q.kind === 'check') {
      const t = g.nodes.get(q.node)
      if (t !== undefined && t.kind !== 'check') {
        add(`${name}'s condition asks whether ${nodeName(t)} passed, but it is not a check`, { nodeId: n.id })
      }
    } else if (q.kind === 'output' || q.kind === 'text') {
      const t = g.nodes.get(q.node)
      if (t !== undefined && t.kind !== 'agent') {
        add(`${name}'s condition reads ${nodeName(t)}'s output, but it is not an agent step`, {
          nodeId: n.id,
        })
      } else if (t?.kind === 'agent' && q.kind === 'output' && t.output !== 'json') {
        add(`${name}'s condition reads a field of ${nodeName(t)}, whose output is not JSON`, { nodeId: n.id })
      }
    }
  }
  walk(p)
}

function agentNodeIssues(
  n: AgentNode,
  g: Graph,
  agents: Map<string, Agent>,
  o: ValidateWorkflowOptions,
  add: (message: string, at?: { nodeId?: string }) => void,
): void {
  const name = nodeName(n)
  const at = { nodeId: n.id }
  const a = agents.get(n.agent)
  if (a === undefined) {
    add(`${name} uses the agent "${n.agent}", which does not exist`, at)
    return
  }
  if (n.role !== undefined && a.role !== n.role) {
    add(`${name} needs a ${ROLE_WORD[n.role]} agent; ${a.name} is a ${ROLE_WORD[a.role]} agent`, at)
  }
  if (n.role === undefined && a.role === 'recheck')
    add(`${name} cannot use the re-check agent: it is internal`, at)
  const mode = n.mode ?? a.defaults?.mode
  if (isReadonlyRole(a.role) && mode === 'autoedit')
    add(`${name} only reads: it cannot be set to edit files`, at)
  const extensions = n.extensions ?? a.defaults?.extensions
  if (o.projectLayer === true && isReadonlyRole(a.role) && extensions === 'passthrough') {
    add(
      `A project workflow cannot let ${name} use every extension (it only reads); choose it in your own copy`,
      at,
    )
  }
  if (n.fixTrigger !== undefined && (n.role ?? a.role) !== 'fix') add(`Only Fix takes a fix trigger`, at)
  const s = n.session
  if (s !== undefined && typeof s === 'object') {
    const id = 'continue' in s ? s.continue : s.fork
    const t = g.nodes.get(id)
    if (t === undefined || t.kind !== 'agent') {
      add(`${name} continues the session of "${id}", which is not an agent step here`, at)
    } else if (id === n.id || !ancestors(g, n.id).has(id)) {
      add(`${name} continues the session of ${nodeName(t)}, which does not come before it`, at)
    }
  }
}

// ---- classic or Flow ----------------------------------------------------------------------------------------------

export const WORKFLOW_ENGINES = ['classic', 'flow'] as const
export type WorkflowEngine = (typeof WORKFLOW_ENGINES)[number]

/**
 * What a workflow runs on. Classic: it keeps the Built-in's shape, and `layer` is the settings it changes (a run
 * overrides layer, between the recipe and the run's own) with `testFirst` for the Tests step. Flow: `reasons` say,
 * in plain words, what the classic engine cannot run.
 */
export type WorkflowClass =
  { engine: 'classic'; layer: RunOverrides; testFirst?: boolean } | { engine: 'flow'; reasons: string[] }

type Mutable = Record<string, unknown>
function put(root: Mutable, path: readonly string[], value: unknown): void {
  let cur = root
  for (const seg of path.slice(0, -1)) {
    const next = cur[seg]
    if (typeof next === 'object' && next !== null) cur = next as Mutable
    else {
      const made: Mutable = {}
      cur[seg] = made
      cur = made
    }
  }
  cur[path[path.length - 1] as string] = value
}

const stateValue = (s: NodeState): boolean | undefined => (s === 'auto' ? undefined : s === 'on')

/** The passes a node's agent settings map onto (passes.<p>.*). */
const PASS_ROLES = ['plan', 'implement', 'review', 'critic', 'security', 'fix'] as const
/** The steps whose model and effort are routed (passes.routing.<step>). */
const ROUTED_ROLES = ['clarify', 'research', 'acceptance', 'recheck', 'explain'] as const
/** Agent roles whose on and off is a config key, and that key. */
const STATE_KEY: Partial<Record<AgentRole, readonly string[]>> = {
  clarify: ['passes', 'plan', 'clarify'],
  research: ['passes', 'plan', 'research'],
  plan: ['passes', 'plan', 'enabled'],
  review: ['passes', 'review', 'enabled'],
  critic: ['passes', 'critic', 'enabled'],
  security: ['passes', 'security', 'enabled'],
  fix: ['passes', 'fix', 'enabled'],
  acceptance: ['passes', 'review', 'acceptance'],
  recheck: ['passes', 'fix', 'recheck'],
  deploy: ['passes', 'implement', 'deploy'],
  explain: ['passes', 'plan', 'explain'],
}
/** Built-in agents the classic engine can run on a step besides its default one, and the key each turns on. */
const ALT_AGENT: Readonly<Record<string, { role: AgentRole; key: readonly string[] }>> = {
  'plain-clarifier': { role: 'clarify', key: ['passes', 'plan', 'clarifyPlain'] },
  'plain-explainer': { role: 'explain', key: ['passes', 'plan', 'explainPlain'] },
}

/**
 * Classic or Flow, and for Classic the settings it compiles to. A workflow is Classic when its nodes are exactly the
 * Built-in's (same ids, kinds and roles; none added or removed), its connections are the Built-in's, and every setting
 * it changes has a config key. Only what the workflow states is set: `auto` and absent values set nothing, so the
 * Built-in and an unchanged copy compile to an empty layer.
 */
export function classify(wf: Pick<Workflow, 'nodes' | 'edges'>, agentList?: Iterable<Agent>): WorkflowClass {
  const agents = agentMap(agentList)
  const reasons: string[] = []
  const why = (r: string): void => {
    if (!reasons.includes(r)) reasons.push(r)
  }
  const g = graphOf(wf)

  // ---- shape: the nodes ----
  for (const [id, canon] of CANONICAL_NODES) {
    const n = g.nodes.get(id)
    const label = STEP_LABEL[id] ?? id
    if (n === undefined) {
      why(
        'state' in canon
          ? `${label} was removed: turn it off instead to keep the classic engine`
          : `${label} was removed`,
      )
    } else if (n.kind !== canon.kind || roleOf(n) !== roleOf(canon)) {
      why(`${nodeName(n)} is not the built-in ${label} step any more`)
    }
  }
  for (const n of g.nodes.values()) {
    if (CANONICAL_NODES.has(n.id)) continue
    const role = roleOf(n)
    if (role !== undefined && CANONICAL_NODES.has(role)) {
      why(`${nodeName(n)} stands in for ${STEP_LABEL[role] ?? role} under another id`)
    } else if (n.kind === 'end') why(`An extra End '${nodeName(n)}'`)
    else why(`Custom ${KIND_WORD[n.kind]} node '${nodeName(n)}'`)
  }

  // ---- shape: the connections ----
  const canonKeys = new Set(CANONICAL_EDGES.map(([f, t, h]) => `${f}|${h ?? 'out'}|${t}`))
  const present = (id: string): boolean => {
    const n = g.nodes.get(id)
    const c = CANONICAL_NODES.get(id)
    return n !== undefined && c !== undefined && n.kind === c.kind
  }
  const edgeKeys = new Set<string>()
  for (const e of wf.edges) edgeKeys.add(`${e.from}|${handleOf(e)}|${e.to}`)
  const dagReach = (id: string): Set<string> => reach(g.out, [id], g.back)
  for (const [from, to, h] of CANONICAL_EDGES) {
    if (!present(from) || !present(to)) continue
    if (edgeKeys.has(`${from}|${h ?? 'out'}|${to}`)) continue
    const A = nodeName(g.nodes.get(from) as WorkflowNode)
    const B = nodeName(g.nodes.get(to) as WorkflowNode)
    if (dagReach(to).has(from) && !dagReach(from).has(to)) why(`${B} runs before ${A} here`)
    else why(`${A} no longer leads to ${B}`)
  }
  for (const e of wf.edges) {
    if (!present(e.from) || !present(e.to)) continue
    if (canonKeys.has(`${e.from}|${handleOf(e)}|${e.to}`)) continue
    const A = nodeName(g.nodes.get(e.from) as WorkflowNode)
    const B = nodeName(g.nodes.get(e.to) as WorkflowNode)
    why(`${A} now leads to ${B}`)
  }
  if (reasons.length > 0) return { engine: 'flow', reasons }

  // ---- settings ----
  const layer: Mutable = {}
  let testFirst: boolean | undefined
  const node = <K extends WorkflowNode['kind']>(id: string, _kind: K): Extract<WorkflowNode, { kind: K }> =>
    g.nodes.get(id) as Extract<WorkflowNode, { kind: K }>
  const cannot = (n: WorkflowNode, what: string): void => why(`${nodeName(n)}: ${what} needs the Flow engine`)

  // The depth branch.
  const depth = node('depth', 'branch')
  if (depth.when !== undefined) cannot(depth, 'a condition of its own')
  if (depth.depth !== undefined && depth.depth !== 'auto') layer['depth'] = depth.depth

  // Agent steps.
  for (const role of AGENT_ROLES) {
    const n = node(role, 'agent')
    const a = agents.get(n.agent)
    if (a === undefined) {
      why(`${nodeName(n)} uses the agent "${n.agent}", which does not exist`)
      continue
    }
    const d = a.defaults ?? {}
    const vendor = n.vendor ?? d.vendor
    const model = n.model !== undefined ? n.model : d.model
    const effort = n.effort !== undefined ? n.effort : d.effort
    const mode = n.mode ?? d.mode
    const extensions = n.extensions ?? d.extensions
    if (n.output !== OUTPUT_OF[role]) cannot(n, `another output (${n.output})`)
    const isPass = (PASS_ROLES as readonly string[]).includes(role)
    const isRouted = (ROUTED_ROLES as readonly string[]).includes(role)

    // State.
    const stateKey = STATE_KEY[role]
    const sv = stateValue(n.state)
    if (role === 'tests') {
      if (sv !== undefined) testFirst = sv
    } else if (role === 'implement') {
      if (n.state === 'off') cannot(n, 'turning Implement off')
    } else if (role === 'direct') {
      if (n.state !== 'auto') cannot(n, `turning the ${ROLE_WORD.direct} ${n.state}`)
    } else if (stateKey !== undefined && sv !== undefined) put(layer, stateKey, sv)

    // The agent.
    const alt = ALT_AGENT[a.id]
    if (a.id !== DEFAULT_AGENT_OF[role]) {
      if (alt !== undefined && alt.role === role) put(layer, alt.key, true)
      else if (isPass) put(layer, ['passes', role, 'promptTemplate'], a.promptTemplate)
      else if (role === 'direct') put(layer, ['passes', 'implement', 'directTemplate'], a.promptTemplate)
      else cannot(n, `the agent ${a.name}`)
    }

    // Vendor, model, effort, mode, extensions.
    if (isPass) {
      if (vendor !== undefined) put(layer, ['passes', role, 'vendor'], vendor)
      if (model !== undefined) put(layer, ['passes', role, 'model'], model)
      if (effort !== undefined) put(layer, ['passes', role, 'effort'], effort)
      if (mode !== undefined) put(layer, ['passes', role, 'mode'], mode)
      if (extensions !== undefined) put(layer, ['passes', role, 'extensions'], extensions)
    } else {
      if (vendor !== undefined) cannot(n, 'a vendor of its own')
      if (mode !== undefined) cannot(n, 'a mode')
      if (extensions !== undefined) cannot(n, 'an extensions level')
      if (isRouted) {
        if (model !== undefined) put(layer, ['passes', 'routing', role, 'model'], model)
        if (effort !== undefined) put(layer, ['passes', 'routing', role, 'effort'], effort)
      } else {
        if (model !== undefined) cannot(n, 'a model of its own')
        if (effort !== undefined) cannot(n, 'an effort of its own')
      }
    }

    // Session.
    const s = n.session
    if (s !== undefined && s !== 'auto') {
      if (
        role === 'implement' &&
        (s === 'fresh' || (typeof s === 'object' && 'continue' in s && s.continue === 'plan'))
      ) {
        put(layer, ['passes', 'implement', 'continuePlan'], s !== 'fresh')
      } else if (
        role === 'fix' &&
        (s === 'fresh' || (typeof s === 'object' && 'continue' in s && s.continue === 'implement'))
      ) {
        put(layer, ['passes', 'fix', 'reuseSession'], s !== 'fresh')
      } else cannot(n, 'this session choice')
    }
    if (n.fixTrigger !== undefined) {
      if (role === 'fix') put(layer, ['passes', 'fix', 'trigger'], n.fixTrigger)
      else cannot(n, 'a fix trigger')
    }
  }

  // Checks.
  const v1 = node('verify-1', 'check')
  const v2 = node('verify-2', 'check')
  const red = node('verify-red', 'check')
  const scan = node('scan', 'check')
  for (const c of [v1, v2, red, scan]) {
    const canon = CANONICAL_NODES.get(c.id) as CheckNode
    if (c.check !== canon.check) cannot(c, `another check (${c.check})`)
  }
  if (v1.state !== v2.state) {
    why(`${nodeName(v1)} and ${nodeName(v2)} are on or off together on the classic engine`)
  } else if (stateValue(v1.state) !== undefined) put(layer, ['verify', 'enabled'], stateValue(v1.state))
  const tests = node('tests', 'agent')
  if (red.state !== 'auto' && red.state !== tests.state) {
    why(`${nodeName(red)} follows ${nodeName(tests)} on the classic engine`)
  }

  // Gates.
  for (const [id, key] of [
    ['gate-plan', 'afterPlan'],
    ['gate-fix', 'beforeFix'],
  ] as const) {
    const gate = node(id, 'gate')
    if (gate.question !== undefined) cannot(gate, 'a question of its own')
    const gv = stateValue(gate.state)
    if (gv !== undefined) put(layer, ['gates', key], gv)
  }

  // The reviewers' join.
  const join = node('reviewers', 'join')
  if (join.rule !== 'all')
    cannot(join, `waiting for ${join.rule === 'any' ? 'any one' : 'the first'} of them`)

  // Fix until green.
  const loop = node('fix-loop', 'loop')
  if (!deepEqual(loop.until, FIX_LOOP_UNTIL)) cannot(loop, 'another stop rule')
  if (!loop.stopOnNoProgress) cannot(loop, 'going on without progress')
  if (loop.maxRounds !== undefined) {
    if (loop.maxRounds > FIX_ROUNDS_MAX) cannot(loop, `more than ${FIX_ROUNDS_MAX} rounds`)
    else put(layer, ['passes', 'fix', 'rounds'], loop.maxRounds)
  }
  if (loop.maxCostUsd !== undefined) put(layer, ['passes', 'fix', 'maxCostUsd'], loop.maxCostUsd)
  if (loop.maxMinutes !== undefined) put(layer, ['passes', 'fix', 'maxMinutes'], loop.maxMinutes)

  if (reasons.length > 0) return { engine: 'flow', reasons }
  return {
    engine: 'classic',
    layer,
    ...(testFirst !== undefined ? { testFirst } : {}),
  }
}

// ---- views (core answers these) ---------------------------------------------------------------------------------

/** Where a workflow or agent came from: built in (in code), or a user / project file. */
export const WORKFLOW_LAYERS = ['builtin', 'user', 'project'] as const
export type WorkflowLayer = (typeof WORKFLOW_LAYERS)[number]
export const WORKFLOW_LAYER_LABEL: Readonly<Record<WorkflowLayer, string>> = {
  builtin: 'Built in',
  user: 'User',
  project: 'Project',
}

/** A workflow or agent file that could not be used. */
export interface WorkflowFileIssue {
  file: string
  message: string
}

/** One workflow as core lists it. */
export interface WorkflowView {
  workflow: Workflow
  layer: WorkflowLayer
  /** The file it was read from (null: the Built-in, which is not a file). */
  path: string | null
  /** sha256 of the file's text (the Built-in: of its JSON). */
  sha256: string
  /** The Built-in: it cannot be edited, renamed or deleted (Duplicate to edit). */
  locked: boolean
  /** Its problems (a workflow with any cannot run). */
  issues: WorkflowIssue[]
  /** Steps in an unusual order (orderWarnings): shown, never blocking. Absent: none. */
  warnings?: WorkflowIssue[]
  engine: WorkflowEngine
  /** Flow: why the classic engine cannot run it. */
  reasons: string[]
  /** Classic: the settings it changes, and the Tests step's on or off. */
  compiled?: { layer: RunOverrides; testFirst?: boolean }
}

/** The workflow runs use for a folder, and which file says so. */
export interface WorkflowDefault {
  id: string
  source: 'user' | 'project' | 'none'
}

/** `workflows.list`. */
export interface WorkflowsList {
  /** The Built-in first, then the user's and the folder's copies by id (a project file replaces the user file). */
  workflows: WorkflowView[]
  issues: WorkflowFileIssue[]
  dirs: { user: string; project: string | null }
  default: WorkflowDefault
}

/** `workflows.validate`: a workflow as the editor has it now. */
export interface WorkflowCheck {
  issues: WorkflowIssue[]
  /** Steps in an unusual order (orderWarnings): shown, never blocking. Absent: none. */
  warnings?: WorkflowIssue[]
  /** null: it is not a workflow yet (the issues say why). */
  engine: WorkflowEngine | null
  reasons: string[]
}

/** One agent as core lists it. */
export interface AgentView {
  agent: Agent
  layer: WorkflowLayer
  /** The agent's file (null: a built-in agent). */
  path: string | null
  /** A built-in agent (Duplicate to edit). */
  locked: boolean
  /** Dim Factory's own (the re-check): it cannot be duplicated. */
  internal: boolean
  issues: string[]
}

/** `agents.list`. */
export interface AgentsList {
  agents: AgentView[]
  issues: WorkflowFileIssue[]
  dirs: { user: string; project: string | null }
}

/** `agents.get` and the agent writes: the agent with its prompt as it resolves for the folder. */
export interface AgentDetail extends AgentView {
  prompt: {
    /** The template name (`agent-<id>` for a copy). */
    name: string
    text: string
    layer: WorkflowLayer
    path: string
    /** Template problems (errors refuse a save; a missing required placeholder is a warning). */
    issues: { severity: 'error' | 'warning'; message: string; line?: number; col?: number }[]
    /** The placeholders its role allows. */
    allowed: string[]
  }
}

/** A write's target layer. */
export interface WorkflowWriteTarget {
  scope: ConfigScope
  /** Required for the project scope. */
  folder?: string
}

/** `workflows.save`: a copy, validated before it is written. */
export interface WorkflowSaveRequest extends WorkflowWriteTarget {
  workflow: Workflow
}
/** `workflows.duplicate` and `agents.duplicate`: the source (any layer), and the copy's id and name (defaults made). */
export interface DuplicateRequest extends WorkflowWriteTarget {
  id: string
  newId?: string
  name?: string
}
/** `workflows.rename`: a copy's new name (its id, the file name settings refer to, stays). */
export interface WorkflowRenameRequest extends WorkflowWriteTarget {
  id: string
  name: string
}
/** `workflows.delete` and `agents.delete`: a copy in one layer. */
export interface DeleteRequest extends WorkflowWriteTarget {
  id: string
}
/** `workflows.setDefault`: the workflow runs use, in the user or the project file (null: take the key out). */
export interface WorkflowSetDefaultRequest extends WorkflowWriteTarget {
  id: string | null
}
/** `workflows.validate`: the editor's workflow as it is now (anything; problems come back as issues). */
export interface WorkflowValidateRequest {
  workflow: unknown
  folder?: string
  /** The layer it will be saved to (a project workflow has one more rule). */
  scope?: ConfigScope
}
/** `agents.save`: a copy and its prompt's text. */
export interface AgentSaveRequest extends WorkflowWriteTarget {
  agent: Agent
  prompt: string
}

/** What a run records about the workflow it used (RunInit, the run's state and summary). */
export const RunWorkflowZ = z.strictObject({
  id: WorkflowIdZ,
  name: z.string().min(1).max(WORKFLOW_LABEL_MAX),
  layer: z.enum(WORKFLOW_LAYERS),
  engine: z.enum(WORKFLOW_ENGINES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})
export type RunWorkflow = z.infer<typeof RunWorkflowZ>

/** resolved.json `workflow`: the run's workflow, its file, and the Tests step's on or off it decided. */
export const WorkflowRecordZ = z.strictObject({
  ...RunWorkflowZ.shape,
  path: z.string().min(1).max(4096).nullable(),
  testFirst: z.boolean().optional(),
})
export type WorkflowRecord = z.infer<typeof WorkflowRecordZ>

export function runWorkflowOf(
  v: Pick<WorkflowView, 'workflow' | 'layer' | 'engine' | 'sha256'>,
): RunWorkflow {
  return { id: v.workflow.id, name: v.workflow.name, layer: v.layer, engine: v.engine, sha256: v.sha256 }
}

// ---- helpers for copies -------------------------------------------------------------------------------------------

/** `base`, or `base-2`, `base-3`, ... : the first id not in `taken` (cut to fit the id pattern). */
export function uniqueId(base: string, taken: ReadonlySet<string> | readonly string[]): string {
  const has = (id: string): boolean =>
    Array.isArray(taken) ? taken.includes(id) : (taken as Set<string>).has(id)
  const clean =
    base
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^[^a-z]+/, '')
      .replace(/-+$/, '')
      .slice(0, 34) || 'copy'
  if (!has(clean)) return clean
  for (let i = 2; i < 1000; i++) {
    const id = `${clean}-${i}`
    if (!has(id)) return id
  }
  return `${clean}-${Date.now() % 100_000}`
}

/** A copy's name: "<name> copy", cut to fit. */
export function copyName(name: string, max: number): string {
  const suffix = ' copy'
  return `${name.slice(0, max - suffix.length).trimEnd()}${suffix}`
}
