// A Flow run as the renderer sees it (RunSnapshot.flow): the workflow's graph, each node instance's live state (an
// agent node's pass view, a check's commands, the branch a branch node took, a Best of node's sides) and each loop's
// round. Core derives it (core/flow/view.ts); the renderer only draws it.
import type { PassStatus, StepView, VerifyStepView } from './run.ts'

/** A node of the workflow's graph as drawn. */
export interface FlowNodeView {
  id: string
  kind: string
  /** Its label, else its step's name, else its id. */
  label: string
  position: { x: number; y: number }
  /** One of the Built-in's steps, when the node stands in for it. */
  role?: string
  /** The handles it leaves from (`out`; a branch's `yes` / `no` or `direct` / `full`; a loop's `body` / `done`). */
  handles: string[]
  /** An agent or Best of node: the agent's name. */
  agent?: string
}

export interface FlowEdgeView {
  id: string
  from: string
  fromHandle?: string
  to: string
}

/** A Best of node's side. */
export interface FlowSideView {
  vendor: string
  model?: string | null
  status: PassStatus
  /** Its checks passed (pick by checks), once they ran. */
  passed?: boolean
  /** The side the node kept. */
  picked?: boolean
  usd?: number | null
  /** The files the side changed in its copy (relative paths), once it is done. */
  files?: string[]
  /** A Split node's part (its title) or its merge copy ("Merge"). */
  title?: string
  /** A Split part that went into the merge. */
  merged?: boolean
}

/** One run of a node: `<node>#<round>` (a node outside a loop runs once, round 1). */
export interface FlowInstView {
  inst: string
  node: string
  round: number
  kind: string
  status: PassStatus
  reason?: string
  startedAt?: number
  endedAt?: number
  /** An agent node's pass (a Best of node's: its picked side's, once picked). */
  view?: StepView
  /** A check node's commands. */
  verify?: VerifyStepView
  /** A check node's verdict. */
  passed?: boolean
  /** A branch or loop node: the way it went. */
  took?: string
  /** A Best of node's sides. */
  sides?: FlowSideView[]
}

export interface FlowView {
  workflow: { id: string; name: string }
  engine: 'flow'
  nodes: FlowNodeView[]
  edges: FlowEdgeView[]
  /** Every instance so far, by `<node>#<round>`. */
  insts: Record<string, FlowInstView>
  /** Each node's latest instance (absent: not reached yet). */
  latest: Record<string, string>
  /** Each loop's round and cap. */
  loops: Record<string, { round: number; max: number }>
}
