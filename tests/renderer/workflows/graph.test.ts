// The workflow editor's pure helpers: a workflow to React Flow's nodes and edges and back without loss, connecting,
// removing and moving, the dagre layout (Arrange, and nodes that come without a place), new nodes from the palette,
// Import's parsing, the one check of whether a run can use a workflow, and the composer picker's words.
import { describe, expect, it } from 'vitest'
import { WorkflowNodeZ, WorkflowZ, builtinWorkflow } from '@shared/workflow.ts'
import type { Workflow, WorkflowNode, WorkflowView, WorkflowsList } from '@shared/workflow.ts'
import {
  connect,
  connectionProblem,
  edgeId,
  fromFlow,
  moveNodes,
  remove,
  replaceNode,
  toFlowEdges,
  toFlowNodes,
} from '@renderer/components/workflow/graph.ts'
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  arrange,
  arranged,
  placeMissing,
} from '@renderer/components/workflow/layout.ts'
import { ADDABLE_KINDS, addNode, freePlace, newNode } from '@renderer/components/workflow/kinds.ts'
import { FLOW_ENGINE_READY, cannotRunReason } from '@renderer/components/workflow/engine.ts'
import { NEEDS_FLOW } from '@renderer/components/workflow/text.ts'
import { nodeSummary } from '@renderer/components/workflow/WorkflowNodeView.tsx'
import { exportText, parseImport, sameWorkflow, defaultProblem } from '@renderer/pages/workflows/model.ts'
import {
  shownWorkflowId,
  workflowBlock,
  workflowLabel,
  workflowNote,
} from '@renderer/pages/dashboard/composer/workflows.ts'

/** A custom workflow with one node of every kind, labels, notes, predicates and named handles. */
function everyKind(): Workflow {
  return {
    id: 'every',
    version: 1,
    name: 'Every kind',
    description: 'One of each',
    basedOn: 'builtin',
    nodes: [
      { id: 'start', kind: 'start', position: { x: 0, y: 0 } },
      {
        id: 'ask',
        kind: 'gate',
        state: 'on',
        question: 'Go on?',
        position: { x: 200, y: 0 },
        note: 'a note',
      },
      {
        id: 'big',
        kind: 'branch',
        when: {
          kind: 'any',
          of: [
            { kind: 'changed', op: '>', value: 10 },
            { kind: 'cost', op: '>=', usd: 2.5 },
          ],
        },
        position: { x: 400, y: 0 },
      },
      {
        id: 'build',
        kind: 'bestOf',
        agent: 'builder',
        sides: [{ vendor: 'claude', model: 'opus' }, { vendor: 'codex' }],
        pick: 'ask',
        position: { x: 600, y: -100 },
      },
      {
        id: 'small',
        kind: 'agent',
        agent: 'direct-builder',
        state: 'auto',
        output: 'none',
        label: 'Small build',
        vendor: 'claude',
        model: null,
        effort: 'high',
        session: { fork: 'build' },
        position: { x: 600, y: 100 },
      },
      { id: 'both', kind: 'join', rule: 'first', position: { x: 800, y: 0 } },
      { id: 'check', kind: 'check', check: 'verify', state: 'on', position: { x: 1000, y: 0 } },
      {
        id: 'again',
        kind: 'loop',
        maxRounds: 3,
        until: { kind: 'not', of: { kind: 'check', node: 'check', is: 'failed' } },
        maxCostUsd: 4,
        stopOnNoProgress: false,
        position: { x: 1200, y: 0 },
      },
      {
        id: 'fixer',
        kind: 'agent',
        agent: 'fixer',
        state: 'on',
        output: 'none',
        position: { x: 1400, y: 100 },
      },
      { id: 'end', kind: 'end', position: { x: 1600, y: 0 } },
    ],
    edges: [
      { id: 'a', from: 'start', to: 'ask' },
      { id: 'b', from: 'ask', to: 'big' },
      { id: 'c', from: 'big', fromHandle: 'yes', to: 'build' },
      { id: 'd', from: 'big', fromHandle: 'no', to: 'small' },
      { id: 'e', from: 'build', to: 'both' },
      { id: 'f', from: 'small', to: 'both' },
      { id: 'g', from: 'both', to: 'check' },
      { id: 'h', from: 'check', to: 'again' },
      { id: 'i', from: 'again', fromHandle: 'body', to: 'fixer' },
      { id: 'j', from: 'fixer', to: 'again' },
      { id: 'k', from: 'again', fromHandle: 'done', to: 'end' },
    ],
  }
}

describe('a workflow on the canvas and back', () => {
  it('round trips the Built-in and a workflow of every kind without loss', () => {
    for (const wf of [builtinWorkflow(), everyKind()]) {
      expect(WorkflowZ.parse(wf)).toEqual(wf)
      const back = fromFlow(wf, toFlowNodes(wf), toFlowEdges(wf))
      expect(back).toEqual(wf)
      expect(sameWorkflow(back, wf)).toBe(true)
      // Through JSON too (what Export and Import carry).
      expect(JSON.parse(exportText(back))).toEqual(wf)
    }
  })

  it('maps nodes, handles, issues, statuses and read-only to React Flow', () => {
    const wf = everyKind()
    const nodes = toFlowNodes(wf, {
      issues: [{ nodeId: 'small', message: 'Small has a problem' }, { message: 'Workflow-wide' }],
      statuses: { build: 'running' },
      selectedNode: 'ask',
    })
    const small = nodes.find((n) => n.id === 'small')
    expect(small?.data.issues).toEqual(['Small has a problem'])
    const warned = toFlowNodes(wf, { warnings: [{ nodeId: 'small', message: 'Small comes late' }] })
    expect(warned.find((n) => n.id === 'small')?.data.warnings).toEqual(['Small comes late'])
    expect(warned.find((n) => n.id === 'small')?.data.issues).toEqual([])
    expect(small?.data.name).toBe('Small build')
    expect(nodes.find((n) => n.id === 'build')?.data.status).toBe('running')
    expect(nodes.find((n) => n.id === 'ask')?.selected).toBe(true)
    expect(nodes.find((n) => n.id === 'start')?.deletable).toBe(false)
    expect(nodes.find((n) => n.id === 'end')?.deletable).toBe(true)
    const ro = toFlowNodes(wf, { readOnly: true })
    expect(ro.every((n) => n.draggable === false && n.deletable === false && n.connectable === false)).toBe(
      true,
    )

    const edges = toFlowEdges(wf, { issues: [{ edgeId: 'c', message: 'bad' }] })
    const c = edges.find((e) => e.id === 'c')
    expect(c).toMatchObject({
      source: 'big',
      sourceHandle: 'yes',
      target: 'build',
      targetHandle: 'in',
      label: 'Yes',
    })
    expect(c?.className).toBe('workflow-edge-issue')
    expect(edges.find((e) => e.id === 'a')).toMatchObject({ sourceHandle: 'out' })
    expect(edges.find((e) => e.id === 'a')?.label).toBeUndefined()
  })

  it('moving nodes changes only their places (whole pixels); an unchanged move is the same workflow', () => {
    const wf = everyKind()
    const moved = moveNodes(wf, new Map([['ask', { x: 210.6, y: -4.2 }]]))
    expect(moved.nodes.find((n) => n.id === 'ask')?.position).toEqual({ x: 211, y: -4 })
    expect(moved.nodes.filter((n) => n.id !== 'ask')).toEqual(wf.nodes.filter((n) => n.id !== 'ask'))
    expect(moveNodes(wf, new Map([['ask', { x: 200, y: 0 }]]))).toBe(wf)
    // fromFlow with a dragged node carries the new place and keeps the rest of the node.
    const nodes = toFlowNodes(wf).map((n) => (n.id === 'small' ? { ...n, position: { x: 1, y: 2 } } : n))
    const back = fromFlow(wf, nodes, toFlowEdges(wf))
    expect(back.nodes.find((n) => n.id === 'small')).toEqual({
      ...(wf.nodes.find((n) => n.id === 'small') as WorkflowNode),
      position: { x: 1, y: 2 },
    })
  })

  it('connects from a named handle, and refuses what the validator would', () => {
    const wf = everyKind()
    expect(connectionProblem(wf, { source: 'ask', target: 'ask' })).toBe('A node cannot lead to itself')
    expect(connectionProblem(wf, { source: 'ask', target: 'start' })).toBe('Nothing can lead into Start')
    expect(connectionProblem(wf, { source: 'big', sourceHandle: 'maybe', target: 'end' })).toContain(
      'no "maybe"',
    )
    expect(connectionProblem(wf, { source: 'start', target: 'ask' })).toBe('These two are connected already')
    expect(connectionProblem(wf, { source: null, target: 'ask' })).toBe('Connect two nodes')
    const next = connect(wf, { source: 'again', sourceHandle: 'done', target: 'check' })
    expect(next.edges.at(-1)).toEqual({ id: 'e-again-check', from: 'again', fromHandle: 'done', to: 'check' })
    const out = connect(wf, { source: 'small', sourceHandle: 'out', target: 'end' })
    expect(out.edges.at(-1)).toEqual({ id: 'e-small-end', from: 'small', to: 'end' })
    expect(connect(wf, { source: 'ask', target: 'ask' })).toBe(wf)
    expect(edgeId({ edges: [{ id: 'e-a-b', from: 'a', to: 'b' }] }, 'a', 'b')).toBe('e-a-b-2')
  })

  it('removes nodes with their connections, and connections alone', () => {
    const wf = everyKind()
    const r = remove(wf, { nodes: ['small'] })
    expect(r.nodes.some((n) => n.id === 'small')).toBe(false)
    expect(r.edges.map((e) => e.id)).not.toContain('d')
    expect(r.edges.map((e) => e.id)).not.toContain('f')
    expect(remove(wf, { edges: ['k'] }).edges.map((e) => e.id)).not.toContain('k')
    expect(remove(wf, {})).toBe(wf)
    const label = replaceNode(wf, { ...(wf.nodes[1] as WorkflowNode), label: 'Ask' })
    expect(label.nodes[1]?.label).toBe('Ask')
  })
})

describe('layout (dagre)', () => {
  it('lays the Built-in out left to right, every node placed and none on top of another', () => {
    const wf = builtinWorkflow()
    const at = arrange(wf)
    expect(at.size).toBe(wf.nodes.length)
    const x = (id: string): number => at.get(id)?.x ?? Number.NaN
    expect(x('start')).toBeLessThan(x('depth'))
    expect(x('plan')).toBeLessThan(x('implement'))
    expect(x('implement')).toBeLessThan(x('verify-1'))
    expect(x('explain')).toBeLessThan(x('end'))
    const boxes = [...at.values()]
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i] as { x: number; y: number }
        const b = boxes[j] as { x: number; y: number }
        const apart = Math.abs(a.x - b.x) >= NODE_WIDTH || Math.abs(a.y - b.y) >= NODE_HEIGHT
        expect(apart).toBe(true)
      }
    }
    expect(boxes.every((p) => Number.isInteger(p.x) && Number.isInteger(p.y))).toBe(true)
    // The same graph, the same places.
    expect([...arrange(wf)]).toEqual([...at])
    const done = arranged(wf)
    expect(done.edges).toEqual(wf.edges)
    expect(done.nodes.map((n) => n.id)).toEqual(wf.nodes.map((n) => n.id))
  })

  it('gives a place only to pasted nodes that have none', () => {
    const wf = everyKind() as unknown as { nodes: Record<string, unknown>[] }
    const raw = { ...wf, nodes: wf.nodes.map((n, i) => (i % 2 === 0 ? { ...n, position: undefined } : n)) }
    const placed = placeMissing(JSON.parse(JSON.stringify(raw))) as { nodes: { position: unknown }[] }
    expect(placed.nodes.every((n) => typeof n.position === 'object' && n.position !== null)).toBe(true)
    expect(placed.nodes[1]?.position).toEqual(everyKind().nodes[1]?.position)
    expect(placeMissing(everyKind())).toEqual(everyKind())
    expect(placeMissing('x')).toBe('x')
  })
})

describe('new nodes', () => {
  it('every kind the palette adds is a valid node with a free id', () => {
    let wf = everyKind()
    for (const kind of ADDABLE_KINDS) {
      const n = newNode(wf, kind, { x: 10.4, y: 20.6 })
      expect(WorkflowNodeZ.parse(n)).toEqual(n)
      expect(n.position).toEqual({ x: 10, y: 21 })
      expect(wf.nodes.some((m) => m.id === n.id)).toBe(false)
      expect('role' in n).toBe(false)
      expect(nodeSummary(n)).not.toBe('')
      wf = addNode(wf, n)
    }
    // The second End and the second check get their own ids.
    expect(newNode(wf, 'end', { x: 0, y: 0 }).id).toBe('end-3')
    expect(
      freePlace({ nodes: [{ ...wf.nodes[0], position: { x: 0, y: 0 } } as WorkflowNode] }, { x: 0, y: 0 }),
    ).toEqual({
      x: 24,
      y: 24,
    })
  })
})

describe('Import', () => {
  it('refuses what is not a workflow, and makes the id free', () => {
    const notJson = parseImport('{nope', [])
    expect(notJson.ok === false && notJson.message).toContain('not JSON')
    expect(parseImport('[1]', [])).toMatchObject({ ok: false })
    const noNodes = parseImport('{"id":"x"}', [])
    expect(noNodes.ok === false && noNodes.message).toContain('no nodes')
    const text = exportText({ ...everyKind(), id: 'mine' })
    const taken = parseImport(text, ['mine'])
    expect(taken).toMatchObject({ ok: true, id: 'mine-2' })
    const builtin = parseImport(exportText(builtinWorkflow()), [])
    expect(builtin.ok && builtin.id).toBe('built-in')
    expect(builtin.ok && (builtin.workflow as Workflow).id).toBe('built-in')
    const free = parseImport(text, [])
    expect(free.ok && WorkflowZ.parse(free.workflow)).toEqual({ ...everyKind(), id: 'mine' })
    // No version and no places: both filled in.
    const bare = JSON.parse(text) as Record<string, unknown>
    delete bare['version']
    bare['nodes'] = (bare['nodes'] as Record<string, unknown>[]).map(({ position: _p, ...n }) => n)
    const filled = parseImport(JSON.stringify(bare), [])
    expect(filled.ok && WorkflowZ.safeParse(filled.workflow).success).toBe(true)
  })
})

const view = (over: Partial<WorkflowView> & { id: string; name?: string }): WorkflowView => ({
  workflow: { ...builtinWorkflow(), id: over.id, name: over.name ?? over.id },
  layer: over.layer ?? 'user',
  path: over.path ?? `C:\\home\\workflows\\${over.id}.json`,
  sha256: '0'.repeat(64),
  locked: over.locked ?? false,
  issues: over.issues ?? [],
  engine: over.engine ?? 'classic',
  reasons: over.reasons ?? [],
})

describe('whether a run can use a workflow (one place)', () => {
  it('a Flow workflow runs now that the Flow engine is built; problems come first', () => {
    expect(FLOW_ENGINE_READY).toBe(true)
    expect(cannotRunReason({ engine: 'classic', issues: [] })).toBeNull()
    expect(cannotRunReason({ engine: 'flow', issues: [] })).toBeNull()
    expect(cannotRunReason({ engine: 'flow', issues: [] }, false)).toBe(NEEDS_FLOW)
    expect(cannotRunReason({ engine: 'flow', issues: [] }, true)).toBeNull()
    expect(cannotRunReason({ engine: 'classic', issues: [{ message: 'x' }] })).toBe(
      'Has a problem to fix first',
    )
    expect(cannotRunReason({ engine: 'flow', issues: [{ message: 'x' }, { message: 'y' }] })).toBe(
      'Has 2 problems to fix first',
    )
    expect(defaultProblem({ engine: 'classic', issues: [] }, 'project', null)).toBe(
      'Choose a project folder first',
    )
    expect(defaultProblem({ engine: 'flow', issues: [] }, 'user', null)).toBeNull()
  })

  it("the composer's picker: the default until a pick, and why Run is off", () => {
    const list: WorkflowsList = {
      workflows: [
        view({ id: 'builtin', name: 'Built-in', layer: 'builtin', locked: true, path: null }),
        view({ id: 'team' }),
      ],
      issues: [],
      dirs: { user: 'C:\\home\\workflows', project: null },
      default: { id: 'team', source: 'user' },
    }
    expect(shownWorkflowId(list, null)).toBe('team')
    expect(shownWorkflowId(list, 'builtin')).toBe('builtin')
    expect(shownWorkflowId(null, null)).toBe('builtin')
    expect(workflowLabel(list.workflows[1] as WorkflowView, true)).toBe('team (default)')
    expect(workflowLabel(view({ id: 'p', layer: 'project' }), false)).toBe('p (project)')
    const flow = view({ id: 'flowing', engine: 'flow', reasons: ['Custom agent node'] })
    expect(workflowNote(flow, null)).toContain('Flow engine')
    expect(workflowBlock(flow)).toBeNull()
    expect(workflowBlock(list.workflows[1])).toBeNull()
    expect(workflowNote(undefined, 'boom')).toBe('Workflows could not be read: boom')
    expect(workflowNote(list.workflows[0], null)).toContain('The Built-in')
  })
})
