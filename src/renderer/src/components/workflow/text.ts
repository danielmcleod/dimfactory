// Words for the workflow canvas and editor (UI standards: no em dashes; plain words).
import type {
  AgentOutput,
  AgentRole,
  BestOfNode,
  SplitNode,
  Cmp,
  JoinNode,
  NodeKind,
  NodeMode,
  NodeState,
  WorkflowEngine,
  WorkflowLayer,
} from '@shared/workflow.ts'

export const KIND_LABEL: Readonly<Record<NodeKind, string>> = {
  start: 'Start',
  end: 'End',
  agent: 'Agent',
  check: 'Check',
  gate: 'Gate',
  branch: 'Branch',
  join: 'Join',
  loop: 'Loop',
  bestOf: 'Best of',
  split: 'Split',
}

export const KIND_HINT: Readonly<Record<NodeKind, string>> = {
  start: 'Where the run begins: the task, the brief and the folder',
  end: 'Where the run ends',
  agent: 'One agent step: a role and its prompt, on a vendor and model',
  check: 'Verify, the red check (tests must fail first) or the secret scan',
  gate: 'A decision for you: the run waits for your answer',
  branch: 'Two ways on, by a condition',
  join: 'Waits for the steps that lead into it',
  loop: 'Repeats its body until a condition holds, with a cap',
  bestOf: 'Builds in two or three copies on different vendors, then picks one',
  split: 'Divides the task into parts built at the same time in copies, then merges them',
}

/** The handles' names on the canvas. */
export const HANDLE_LABEL: Readonly<Record<string, string>> = {
  out: '',
  direct: 'Quick',
  full: 'Thorough',
  yes: 'Yes',
  no: 'No',
  body: 'Repeat',
  done: 'Done',
}

export const STATE_LABEL: Readonly<Record<NodeState, string>> = { auto: 'Auto', on: 'On', off: 'Off' }
export const STATE_HINT: Readonly<Record<NodeState, string>> = {
  auto: 'As your settings, profile and recipe say',
  on: 'Always runs',
  off: 'Never runs',
}

export const ENGINE_WORD: Readonly<Record<WorkflowEngine, string>> = { classic: 'Classic', flow: 'Flow' }
export const ENGINE_HINT: Readonly<Record<WorkflowEngine, string>> = {
  classic: "Classic engine: the built-in steps in their order, with this workflow's settings",
  flow: 'Flow engine: this workflow changes the shape of the pipeline',
}

export const LAYER_WORD: Readonly<Record<WorkflowLayer, string>> = {
  builtin: 'Built in',
  user: 'Yours',
  project: 'Project',
}

export const MODE_WORD: Readonly<Record<NodeMode, string>> = {
  readonly: 'Read-only',
  autoedit: 'Edits files',
}

export const OUTPUT_LABEL: Readonly<Record<AgentOutput, string>> = {
  none: 'None',
  plan: 'A plan',
  findings: 'Findings',
  questions: 'Questions',
  research: 'Research',
  acceptance: 'Acceptance review',
  json: 'JSON',
}

export const ROLE_LABEL: Readonly<Record<AgentRole, string>> = {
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

export const JOIN_RULE_LABEL: Readonly<Record<JoinNode['rule'], string>> = {
  all: 'All of them',
  any: 'Any one of them',
  first: 'The first to finish',
}

export const PICK_LABEL: Readonly<Record<BestOfNode['pick'], string>> = {
  checks: 'By the checks',
  ask: 'Ask me',
}

export const SPLIT_CONFLICT_LABEL: Readonly<Record<SplitNode['onConflict'], string>> = {
  'merge-agent': 'A merge agent settles them',
  ask: 'Ask me',
}

export const SPLIT_CHECKS_LABEL: Readonly<Record<SplitNode['partChecks'], string>> = {
  off: 'Only after the merge',
  serial: 'In each copy, one at a time',
}

export const CMP_LABEL: Readonly<Record<Cmp, string>> = {
  '<': 'less than',
  '<=': 'at most',
  '==': 'exactly',
  '>=': 'at least',
  '>': 'more than',
}

/** A setting left to the settings files (a node value that is absent). */
export const AS_SETTINGS = 'As settings say'
export const NEEDS_FLOW = 'Needs the Flow engine'
export const DUPLICATE_TO_EDIT = 'Duplicate to edit'
export const BUILTIN_LOCKED = 'The Built-in workflow is locked: duplicate it to make your own.'
/** A locked workflow's line: the Built-in's own words, or the shipped example's by its name. */
export function lockedText(id: string, name: string): string {
  return id === 'builtin' ? BUILTIN_LOCKED : `The ${name} example is locked: duplicate it to make your own.`
}
