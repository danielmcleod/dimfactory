// The nodes the editor's palette adds, each with settings that make sense to start from. A new node is custom (no
// `role`): the classic engine runs only the Built-in's steps, so adding one makes the workflow a Flow workflow.
import { SPLIT_PARTS_DEFAULT, uniqueId } from '@shared/workflow.ts'
import type { Predicate, Workflow, WorkflowNode } from '@shared/workflow.ts'

/** What the palette offers, in its order (Start is never added: a workflow has exactly one). */
export const ADDABLE_KINDS = [
  'agent',
  'check',
  'gate',
  'branch',
  'join',
  'loop',
  'bestOf',
  'split',
  'end',
] as const
export type AddableKind = (typeof ADDABLE_KINDS)[number]

const ID_BASE: Readonly<Record<AddableKind, string>> = {
  agent: 'agent',
  check: 'check',
  gate: 'gate',
  branch: 'branch',
  join: 'join',
  loop: 'loop',
  bestOf: 'best-of',
  split: 'split',
  end: 'end',
}

/** A free node id for a kind ("agent", "agent-2", ...). */
export function newNodeId(wf: Pick<Workflow, 'nodes'>, kind: AddableKind): string {
  return uniqueId(
    ID_BASE[kind],
    wf.nodes.map((n) => n.id),
  )
}

/** The condition a new branch or loop starts with: no open [must] finding. */
export const NO_MUST_FINDINGS: Predicate = { kind: 'findings', op: '==', value: 0, severity: 'must' }

/** A new node of `kind` at `position`, with an id the workflow does not use. */
export function newNode(
  wf: Pick<Workflow, 'nodes'>,
  kind: AddableKind,
  position: { x: number; y: number },
): WorkflowNode {
  const id = newNodeId(wf, kind)
  const at = { x: Math.round(position.x), y: Math.round(position.y) }
  switch (kind) {
    case 'agent':
      return { id, kind, agent: 'reviewer', state: 'auto', output: 'findings', position: at }
    case 'check':
      return { id, kind, check: 'verify', state: 'auto', position: at }
    case 'gate':
      return { id, kind, state: 'on', question: 'Go on?', position: at }
    case 'branch':
      return { id, kind, when: structuredClone(NO_MUST_FINDINGS), position: at }
    case 'join':
      return { id, kind, rule: 'all', position: at }
    case 'loop':
      return {
        id,
        kind,
        maxRounds: 2,
        until: structuredClone(NO_MUST_FINDINGS),
        stopOnNoProgress: true,
        position: at,
      }
    case 'bestOf':
      return {
        id,
        kind,
        agent: 'builder',
        sides: [{ vendor: 'claude' }, { vendor: 'codex' }],
        pick: 'checks',
        position: at,
      }
    case 'split':
      return {
        id,
        kind,
        planner: 'planner',
        builder: 'builder',
        maxParts: SPLIT_PARTS_DEFAULT,
        partChecks: 'off',
        onConflict: 'merge-agent',
        position: at,
      }
    case 'end':
      return { id, kind, position: at }
  }
}

/** The workflow with a node added. */
export function addNode(wf: Workflow, node: WorkflowNode): Workflow {
  return { ...wf, nodes: [...wf.nodes, node] }
}

/** A place near `at` that no node takes yet (a step down and right per node already there). */
export function freePlace(
  wf: Pick<Workflow, 'nodes'>,
  at: { x: number; y: number },
  step = 24,
): { x: number; y: number } {
  let p = { x: Math.round(at.x), y: Math.round(at.y) }
  for (let i = 0; i < 50; i++) {
    const taken = wf.nodes.some((n) => Math.abs(n.position.x - p.x) < 8 && Math.abs(n.position.y - p.y) < 8)
    if (!taken) return p
    p = { x: p.x + step, y: p.y + step }
  }
  return p
}
