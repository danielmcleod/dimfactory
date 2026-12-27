// Auto-layout with dagre (MIT): left to right, a column per step, parallel steps one under another. Used by the
// editor's Arrange (only on the user's click: nothing moves on its own) and for nodes that come without a place (a
// pasted workflow). Pure: positions in, positions out.
import { Graph, layout } from '@dagrejs/dagre'
import type { Workflow } from '@shared/workflow.ts'

/** A node's box on the canvas (the node renderer keeps to it). */
export const NODE_WIDTH = 184
export const NODE_HEIGHT = 72
const RANK_GAP = 56
const NODE_GAP = 32

export type Positions = Map<string, { x: number; y: number }>

/** Every node's place (its top left corner, whole pixels) as dagre lays the graph out. */
export function arrange(wf: Pick<Workflow, 'nodes' | 'edges'>): Positions {
  const g = new Graph({ multigraph: true })
  g.setGraph({ rankdir: 'LR', ranksep: RANK_GAP, nodesep: NODE_GAP, marginx: 0, marginy: 0 })
  g.setDefaultEdgeLabel(() => ({}))
  const ids = new Set<string>()
  for (const n of wf.nodes) {
    if (ids.has(n.id)) continue
    ids.add(n.id)
    g.setNode(n.id, { width: NODE_WIDTH, height: NODE_HEIGHT })
  }
  for (const e of wf.edges) {
    if (ids.has(e.from) && ids.has(e.to) && e.from !== e.to) g.setEdge(e.from, e.to, {}, e.id)
  }
  layout(g)
  const out: Positions = new Map()
  for (const id of ids) {
    const p = g.node(id) as { x: number; y: number } | undefined
    if (p === undefined) continue
    out.set(id, { x: Math.round(p.x - NODE_WIDTH / 2), y: Math.round(p.y - NODE_HEIGHT / 2) })
  }
  return out
}

/** The workflow laid out again (Arrange). */
export function arranged<W extends Pick<Workflow, 'nodes' | 'edges'>>(wf: W): W {
  const at = arrange(wf)
  return {
    ...wf,
    nodes: wf.nodes.map((n) => {
      const p = at.get(n.id)
      return p === undefined ? n : { ...n, position: p }
    }),
  }
}

/**
 * A pasted workflow's nodes, each with a place: a node that has one keeps it, the others get dagre's (laid out with
 * the whole graph). Anything that is not a node object is left as it is (the validator reports it).
 */
export function placeMissing(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw
  const wf = raw as { nodes?: unknown; edges?: unknown }
  if (!Array.isArray(wf.nodes)) return raw
  const hasPlace = (n: unknown): boolean => {
    const p = (n as { position?: unknown }).position as { x?: unknown; y?: unknown } | undefined
    return typeof p === 'object' && p !== null && typeof p.x === 'number' && typeof p.y === 'number'
  }
  const nodes = wf.nodes as unknown[]
  if (nodes.every((n) => typeof n !== 'object' || n === null || hasPlace(n))) return raw
  const shape = {
    nodes: nodes
      .filter(
        (n): n is { id: string } =>
          typeof n === 'object' && n !== null && typeof (n as { id?: unknown }).id === 'string',
      )
      .map((n) => ({ id: n.id })),
    edges: (Array.isArray(wf.edges) ? (wf.edges as unknown[]) : []).filter(
      (e): e is { id: string; from: string; to: string } =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as { from?: unknown }).from === 'string' &&
        typeof (e as { to?: unknown }).to === 'string',
    ),
  }
  const at = arrange(shape as unknown as Pick<Workflow, 'nodes' | 'edges'>)
  return {
    ...wf,
    nodes: nodes.map((n) => {
      if (typeof n !== 'object' || n === null || hasPlace(n)) return n
      const p = at.get((n as { id?: string }).id ?? '')
      return { ...n, position: p ?? { x: 0, y: 0 } }
    }),
  }
}
