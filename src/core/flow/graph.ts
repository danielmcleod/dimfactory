// A validated workflow as the Flow engine runs it: each node's ways out by handle, its inputs (the connections back
// into a loop from its body left out), each loop's body (the nodes its `body` way reaches before coming back) and the
// loop a node repeats in (the innermost one). Pure; built from a workflow that passed validateWorkflow.
import { handlesOf } from '../../shared/workflow.ts'
import type { Workflow, WorkflowEdge, WorkflowNode } from '../../shared/workflow.ts'

export interface FlowEdge {
  id: string
  from: string
  /** The handle it leaves from (`out` when the edge names none). */
  handle: string
  to: string
}

export interface FlowGraph {
  nodes: ReadonlyMap<string, WorkflowNode>
  /** Every node's ways out, in the workflow's order. */
  out: ReadonlyMap<string, readonly FlowEdge[]>
  /** Every node's ways in, without the connections from a loop's body back into the loop. */
  ins: ReadonlyMap<string, readonly FlowEdge[]>
  /** Connections from a loop's body back into the loop, by loop. */
  back: ReadonlyMap<string, readonly FlowEdge[]>
  /** Each loop's body: the nodes its `body` way reaches before it comes back (the loop itself left out). */
  body: ReadonlyMap<string, ReadonlySet<string>>
  /** The innermost loop a node repeats in (absent: it runs once). */
  loopOf: ReadonlyMap<string, string>
  start: string
}

const handleOf = (e: WorkflowEdge): string => e.fromHandle ?? 'out'

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k)
  if (list === undefined) m.set(k, [v])
  else list.push(v)
}

/** Nodes reachable from `from` (themselves included) without entering `stop`. */
function reachFrom(
  out: ReadonlyMap<string, readonly FlowEdge[]>,
  from: readonly string[],
  stop: string,
): Set<string> {
  const seen = new Set<string>()
  const todo = from.filter((id) => id !== stop)
  while (todo.length > 0) {
    const id = todo.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    for (const e of out.get(id) ?? []) if (e.to !== stop && !seen.has(e.to)) todo.push(e.to)
  }
  return seen
}

/** Nodes that can reach `to` (themselves included), along `out`. */
function reachesTo(ins: ReadonlyMap<string, readonly FlowEdge[]>, to: string): Set<string> {
  const seen = new Set<string>()
  const todo = [to]
  while (todo.length > 0) {
    const id = todo.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    for (const e of ins.get(id) ?? []) if (!seen.has(e.from)) todo.push(e.from)
  }
  return seen
}

/** The executable graph of a workflow (validated first: compileGraph trusts its shape). */
export function compileGraph(wf: Pick<Workflow, 'nodes' | 'edges'>): FlowGraph {
  const nodes = new Map<string, WorkflowNode>()
  for (const n of wf.nodes) if (!nodes.has(n.id)) nodes.set(n.id, n)
  const out = new Map<string, FlowEdge[]>()
  const allIns = new Map<string, FlowEdge[]>()
  for (const e of wf.edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) continue
    const fe: FlowEdge = { id: e.id, from: e.from, handle: handleOf(e), to: e.to }
    push(out, e.from, fe)
    push(allIns, e.to, fe)
  }
  const body = new Map<string, Set<string>>()
  const back = new Map<string, FlowEdge[]>()
  const backIds = new Set<string>()
  for (const n of nodes.values()) {
    if (n.kind !== 'loop') continue
    const starts = (out.get(n.id) ?? []).filter((e) => e.handle === 'body').map((e) => e.to)
    const reached = reachFrom(out, starts, n.id)
    // The body: what the body way reaches that can come back into the loop (a body node that only leads on to an End
    // runs once per round too, so everything reached counts; the loop's `done` way is not followed).
    const tails = (allIns.get(n.id) ?? []).filter((e) => reached.has(e.from))
    const comesBack = new Set<string>()
    for (const t of tails) for (const id of reachesTo(allIns, t.from)) if (reached.has(id)) comesBack.add(id)
    body.set(n.id, comesBack.size > 0 ? comesBack : reached)
    back.set(n.id, tails)
    for (const t of tails) backIds.add(t.id)
  }
  const ins = new Map<string, FlowEdge[]>()
  for (const [id, list] of allIns) {
    const kept = list.filter((e) => !backIds.has(e.id))
    if (kept.length > 0) ins.set(id, kept)
  }
  // The innermost loop of each node: the loop with the smallest body holding it.
  const loopOf = new Map<string, string>()
  const loops = [...body.entries()].sort((a, b) => b[1].size - a[1].size)
  for (const [loop, members] of loops) for (const id of members) loopOf.set(id, loop)
  const start = [...nodes.values()].find((n) => n.kind === 'start')?.id ?? ''
  return { nodes, out, ins, back, body, loopOf, start }
}

/** The handles a node leaves from (re-exported for the engine's views). */
export { handlesOf }

/** The loops `id` repeats in, innermost first. */
export function loopsOf(g: FlowGraph, id: string): string[] {
  const out: string[] = []
  let cur = g.loopOf.get(id)
  while (cur !== undefined && !out.includes(cur)) {
    out.push(cur)
    cur = g.loopOf.get(cur)
  }
  return out
}

/** Nodes upstream of `id` along its inputs (itself left out), nearest first (breadth first). */
export function upstreamOf(g: FlowGraph, id: string): string[] {
  const seen = new Set<string>([id])
  const order: string[] = []
  let frontier = [id]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const n of frontier) {
      const into = [...(g.ins.get(n) ?? []), ...(g.back.get(n) ?? [])]
      for (const e of into) {
        if (seen.has(e.from)) continue
        seen.add(e.from)
        order.push(e.from)
        next.push(e.from)
      }
    }
    frontier = next
  }
  return order
}
