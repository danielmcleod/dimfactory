// A workflow as React Flow draws it, and back: every workflow node is one canvas node (its whole node object rides in
// `data`, so nothing is lost on the way back) and every connection one canvas edge (from the node's handle to the
// target's single input). fromFlow(wf, toFlowNodes(wf), toFlowEdges(wf)) gives the same workflow; only positions
// change when nodes are moved. Pure: no React, no IPC.
import type { Edge, Node } from '@xyflow/react'
import { handlesOf, nodeName } from '@shared/workflow.ts'
import type { Workflow, WorkflowEdge, WorkflowIssue, WorkflowNode } from '@shared/workflow.ts'
import { HANDLE_LABEL } from './text.ts'

/** A node's state in a run (a run view passes these; the editor does not). */
export const NODE_RUN_STATUSES = [
  'queued',
  'running',
  'waiting',
  'done',
  'failed',
  'skipped',
  'cancelled',
] as const
export type NodeRunStatus = (typeof NODE_RUN_STATUSES)[number]

/** The single input handle every node but Start has. */
export const IN_HANDLE = 'in'
/** The handle a connection leaves from when it names none. */
export const OUT_HANDLE = 'out'

export interface WorkflowNodeData extends Record<string, unknown> {
  node: WorkflowNode
  /** As people read it (label, else the step's name, else the id). */
  name: string
  /** The validator's messages about this node. */
  issues: string[]
  /** Order warnings: shown, never blocking. */
  warnings?: string[]
  status?: NodeRunStatus
  readOnly: boolean
}
export type FlowNode = Node<WorkflowNodeData, 'workflow'>

export interface WorkflowEdgeData extends Record<string, unknown> {
  edge: WorkflowEdge
  issues: string[]
}
export type FlowEdge = Edge<WorkflowEdgeData>

/**
 * Connectors run in right angles with rounded corners (React Flow's smoothstep): an edge that goes back to an earlier
 * column, as from the end of one band of the Built-in to the start of the next or a loop's way back, routes around the
 * nodes instead of cutting across the canvas.
 */
export const EDGE_STYLE = { type: 'smoothstep', pathOptions: { borderRadius: 10, offset: 20 } } as const

export interface FlowOptions {
  issues?: readonly WorkflowIssue[]
  /** Steps in an unusual order: shown on the node, never blocking. */
  warnings?: readonly WorkflowIssue[]
  statuses?: Readonly<Record<string, NodeRunStatus>>
  readOnly?: boolean
  selectedNode?: string | null
  selectedEdges?: ReadonlySet<string>
}

function issuesBy(
  issues: readonly WorkflowIssue[] | undefined,
  key: 'nodeId' | 'edgeId',
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const i of issues ?? []) {
    const id = i[key]
    if (id === undefined) continue
    out.set(id, [...(out.get(id) ?? []), i.message])
  }
  return out
}

export function toFlowNodes(wf: Pick<Workflow, 'nodes'>, o: FlowOptions = {}): FlowNode[] {
  const byNode = issuesBy(o.issues, 'nodeId')
  const warnBy = issuesBy(o.warnings, 'nodeId')
  const readOnly = o.readOnly === true
  return wf.nodes.map((n) => {
    const status = o.statuses?.[n.id]
    return {
      id: n.id,
      type: 'workflow',
      position: { x: n.position.x, y: n.position.y },
      data: {
        node: n,
        name: nodeName(n),
        issues: byNode.get(n.id) ?? [],
        warnings: warnBy.get(n.id) ?? [],
        ...(status !== undefined ? { status } : {}),
        readOnly,
      },
      selected: o.selectedNode === n.id,
      // Start is where every run begins: it cannot be deleted (the validator would ask for it back).
      deletable: !readOnly && n.kind !== 'start',
      connectable: !readOnly,
      draggable: !readOnly,
    }
  })
}

export function toFlowEdges(wf: Pick<Workflow, 'edges' | 'nodes'>, o: FlowOptions = {}): FlowEdge[] {
  const byEdge = issuesBy(o.issues, 'edgeId')
  const readOnly = o.readOnly === true
  return wf.edges.map((e) => {
    const handle = e.fromHandle ?? OUT_HANDLE
    const issues = byEdge.get(e.id) ?? []
    const label = HANDLE_LABEL[handle] ?? handle
    return {
      id: e.id,
      ...EDGE_STYLE,
      source: e.from,
      sourceHandle: handle,
      target: e.to,
      targetHandle: IN_HANDLE,
      ...(label !== '' ? { label } : {}),
      data: { edge: e, issues },
      selected: o.selectedEdges?.has(e.id) === true,
      deletable: !readOnly,
      ...(issues.length > 0 ? { className: 'workflow-edge-issue' } : {}),
    }
  })
}

/** Positions on the canvas are whole pixels in the file. */
const whole = (p: { x: number; y: number }): { x: number; y: number } => ({
  x: Math.round(p.x),
  y: Math.round(p.y),
})

/**
 * The workflow the canvas shows: its nodes in their canvas order and places, its connections as the canvas has them.
 * Everything else (id, name, description, basedOn, each node's settings) comes from `wf` and the nodes' data.
 */
export function fromFlow(
  wf: Workflow,
  nodes: readonly Pick<FlowNode, 'id' | 'position' | 'data'>[],
  edges: readonly Pick<FlowEdge, 'id' | 'source' | 'sourceHandle' | 'target' | 'data'>[],
): Workflow {
  return {
    ...wf,
    nodes: nodes.map((n) => {
      const p = whole(n.position)
      const same = n.data.node.position.x === p.x && n.data.node.position.y === p.y
      return same ? n.data.node : { ...n.data.node, position: p }
    }),
    edges: edges.map((e) => {
      const kept = e.data?.edge
      if (kept !== undefined && kept.from === e.source && kept.to === e.target) return kept
      const handle = e.sourceHandle ?? OUT_HANDLE
      return {
        id: e.id,
        from: e.source,
        ...(handle !== OUT_HANDLE ? { fromHandle: handle } : {}),
        to: e.target,
      }
    }),
  }
}

/** Why a connection cannot be made (null: it can). */
export function connectionProblem(
  wf: Pick<Workflow, 'nodes' | 'edges'>,
  c: { source: string | null; sourceHandle?: string | null; target: string | null },
): string | null {
  if (c.source === null || c.target === null) return 'Connect two nodes'
  const from = wf.nodes.find((n) => n.id === c.source)
  const to = wf.nodes.find((n) => n.id === c.target)
  if (from === undefined || to === undefined) return 'Connect two nodes'
  if (c.source === c.target) return 'A node cannot lead to itself'
  if (to.kind === 'start') return 'Nothing can lead into Start'
  const handle = c.sourceHandle ?? OUT_HANDLE
  if (!handlesOf(from).includes(handle)) return `${nodeName(from)} has no "${handle}" way out`
  const dup = wf.edges.some(
    (e) => e.from === c.source && (e.fromHandle ?? OUT_HANDLE) === handle && e.to === c.target,
  )
  if (dup) return 'These two are connected already'
  return null
}

/** A free connection id for from → to. */
export function edgeId(wf: Pick<Workflow, 'edges'>, from: string, to: string): string {
  const taken = new Set(wf.edges.map((e) => e.id))
  const base = `e-${from}-${to}`.slice(0, 72)
  if (!taken.has(base)) return base
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now() % 100_000}`
}

/** The workflow with a connection added (unchanged when it cannot be made). */
export function connect(
  wf: Workflow,
  c: { source: string | null; sourceHandle?: string | null; target: string | null },
): Workflow {
  if (connectionProblem(wf, c) !== null || c.source === null || c.target === null) return wf
  const handle = c.sourceHandle ?? OUT_HANDLE
  const edge: WorkflowEdge = {
    id: edgeId(wf, c.source, c.target),
    from: c.source,
    ...(handle !== OUT_HANDLE ? { fromHandle: handle } : {}),
    to: c.target,
  }
  return { ...wf, edges: [...wf.edges, edge] }
}

/** The workflow without these nodes (and every connection to or from them) and these connections. */
export function remove(wf: Workflow, what: { nodes?: Iterable<string>; edges?: Iterable<string> }): Workflow {
  const nodes = new Set(what.nodes ?? [])
  const edges = new Set(what.edges ?? [])
  if (nodes.size === 0 && edges.size === 0) return wf
  return {
    ...wf,
    nodes: wf.nodes.filter((n) => !nodes.has(n.id)),
    edges: wf.edges.filter((e) => !edges.has(e.id) && !nodes.has(e.from) && !nodes.has(e.to)),
  }
}

/** The workflow with new positions for some nodes (whole pixels). */
export function moveNodes(wf: Workflow, at: ReadonlyMap<string, { x: number; y: number }>): Workflow {
  let changed = false
  const nodes = wf.nodes.map((n) => {
    const p = at.get(n.id)
    if (p === undefined) return n
    const w = whole(p)
    if (w.x === n.position.x && w.y === n.position.y) return n
    changed = true
    return { ...n, position: w }
  })
  return changed ? { ...wf, nodes } : wf
}

/** The workflow with one node replaced (by id). */
export function replaceNode(wf: Workflow, next: WorkflowNode): Workflow {
  return { ...wf, nodes: wf.nodes.map((n) => (n.id === next.id ? next : n)) }
}
