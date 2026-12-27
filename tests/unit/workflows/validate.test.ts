// Workflows and agents as data: the schemas and their limits, and the validator's rules, each with a workflow that
// keeps it and one that breaks it (the issues are plain words pinned to a node or a connection).
import { describe, expect, it } from 'vitest'
import {
  AgentZ,
  BUILTIN_AGENTS,
  WORKFLOW_EDGES_MAX,
  WORKFLOW_LABEL_MAX,
  WORKFLOW_NODES_MAX,
  WorkflowZ,
  builtinWorkflow,
  classify,
  orderWarnings,
  splitExampleWorkflow,
  validateAgent,
  validateWorkflow,
} from '@shared/workflow.ts'
import type { Agent, Predicate, Workflow, WorkflowIssue, WorkflowNode } from '@shared/workflow.ts'

const P = { x: 0, y: 0 }
const DASHES = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`)

const start: WorkflowNode = { id: 'start', kind: 'start', position: P }
const end: WorkflowNode = { id: 'end', kind: 'end', position: P }
const agent = (
  id: string,
  agentId: string,
  extra: Partial<Extract<WorkflowNode, { kind: 'agent' }>> = {},
): WorkflowNode => ({
  id,
  kind: 'agent',
  agent: agentId,
  state: 'auto',
  output: 'none',
  position: P,
  ...extra,
})

/** A small custom workflow: nodes, and connections as [from, to, handle?]. */
function custom(nodes: WorkflowNode[], edges: (readonly [string, string, string?])[]): Workflow {
  return {
    id: 'custom',
    version: 1,
    name: 'Custom',
    nodes,
    edges: edges.map(([from, to, h], i) => ({
      id: `e${i}`,
      from,
      ...(h !== undefined ? { fromHandle: h } : {}),
      to,
    })),
  }
}

/** The Built-in, changed by `fn`. */
function edited(fn: (w: Workflow) => void): Workflow {
  const w = builtinWorkflow()
  fn(w)
  return w
}

const text = (issues: readonly WorkflowIssue[]): string => issues.map((i) => i.message).join('\n')

function expectClean(w: Workflow, agents?: Agent[]): void {
  expect(validateWorkflow(w, agents !== undefined ? { agents } : {})).toEqual([])
}

describe('the schemas', () => {
  it('accepts the Built-in and every built-in agent', () => {
    expect(WorkflowZ.safeParse(builtinWorkflow()).success).toBe(true)
    for (const a of BUILTIN_AGENTS) expect(AgentZ.safeParse(a).success, a.id).toBe(true)
    expect(BUILTIN_AGENTS).toHaveLength(16)
  })

  it('refuses ids that are not lower-case words, an unknown kind, and unknown keys', () => {
    expect(WorkflowZ.safeParse({ ...builtinWorkflow(), id: 'My_Flow' }).success).toBe(false)
    const badNode = edited((w) => {
      ;(w.nodes[0] as { id: string }).id = 'Start'
    })
    expect(WorkflowZ.safeParse(badNode).success).toBe(false)
    const wf = builtinWorkflow() as unknown as { nodes: Record<string, unknown>[] }
    wf.nodes.push({ id: 'x', kind: 'timer', position: P })
    expect(WorkflowZ.safeParse(wf).success).toBe(false)
    expect(WorkflowZ.safeParse({ ...builtinWorkflow(), extra: 1 }).success).toBe(false)
  })

  it('holds the size limits: nodes, connections, label and description', () => {
    const many = custom(
      [start, end, ...Array.from({ length: WORKFLOW_NODES_MAX - 1 }, (_, i) => agent(`a${i}`, 'reviewer'))],
      [['start', 'end']],
    )
    expect(WorkflowZ.safeParse(many).success).toBe(false)
    const edges = custom(
      [start, end],
      Array.from({ length: WORKFLOW_EDGES_MAX + 1 }, () => ['start', 'end'] as const),
    )
    expect(WorkflowZ.safeParse(edges).success).toBe(false)
    const label = edited((w) => {
      ;(w.nodes[2] as { label?: string }).label = 'x'.repeat(WORKFLOW_LABEL_MAX + 1)
    })
    expect(WorkflowZ.safeParse(label).success).toBe(false)
    expect(WorkflowZ.safeParse({ ...builtinWorkflow(), description: 'x'.repeat(301) }).success).toBe(false)
    expect(WorkflowZ.safeParse({ ...builtinWorkflow(), description: 'x'.repeat(300) }).success).toBe(true)
  })

  it('refuses a node mode of full and a loop past five rounds', () => {
    const full = edited((w) => {
      ;(w.nodes.find((n) => n.id === 'implement') as { mode?: string }).mode = 'full'
    })
    expect(WorkflowZ.safeParse(full).success).toBe(false)
    const loop = edited((w) => {
      ;(w.nodes.find((n) => n.id === 'fix-loop') as { maxRounds?: number }).maxRounds = 6
    })
    expect(WorkflowZ.safeParse(loop).success).toBe(false)
  })

  it('parses every predicate kind, nested', () => {
    const p: Predicate = {
      kind: 'any',
      of: [
        { kind: 'always' },
        { kind: 'findings', op: '>=', value: 1, severity: 'should', evidence: true },
        { kind: 'check', node: 'verify-1', is: 'failed' },
        { kind: 'depth', is: 'full' },
        { kind: 'changed', op: '>', value: 10 },
        { kind: 'cost', op: '<', usd: 2.5 },
        { kind: 'minutes', op: '<=', value: 30 },
        { kind: 'output', node: 'plan', path: 'risk.level', equals: 'high' },
        { kind: 'text', node: 'review', contains: 'security' },
        { kind: 'not', of: { kind: 'all', of: [{ kind: 'always' }] } },
      ],
    }
    const wf = edited((w) => {
      ;(w.nodes.find((n) => n.id === 'fix-loop') as { until: Predicate }).until = p
    })
    expect(WorkflowZ.safeParse(wf).success).toBe(true)
  })
})

describe('validateWorkflow', () => {
  it('finds nothing wrong with the Built-in', () => {
    expectClean(builtinWorkflow())
  })

  it('exactly one Start', () => {
    const none = custom([end], [])
    expect(text(validateWorkflow(none))).toContain('The workflow needs a Start')
    const two = custom(
      [start, { ...start, id: 'start-2' }, end],
      [
        ['start', 'end'],
        ['start-2', 'end'],
      ],
    )
    expect(validateWorkflow(two)).toContainEqual({
      nodeId: 'start-2',
      message: 'A workflow has exactly one Start',
    })
    expectClean(custom([start, end], [['start', 'end']]))
  })

  it('at least one End', () => {
    const w = custom([start, agent('a', 'reviewer')], [['start', 'a']])
    expect(text(validateWorkflow(w))).toContain('The workflow needs at least one End')
    expectClean(
      custom(
        [start, agent('a', 'reviewer'), end, { ...end, id: 'end-2' }],
        [
          ['start', 'a'],
          ['a', 'end'],
          ['start', 'end-2'],
        ],
      ),
    )
  })

  it('every node is reached from Start and reaches an End', () => {
    const w = custom(
      [
        start,
        end,
        agent('lost', 'reviewer', { label: 'Lost' }),
        agent('stuck', 'critic', { label: 'Stuck' }),
      ],
      [
        ['start', 'end'],
        ['lost', 'end'],
        ['start', 'stuck'],
      ],
    )
    const issues = validateWorkflow(w)
    expect(issues).toContainEqual({ nodeId: 'lost', message: 'Start never leads to Lost' })
    expect(issues).toContainEqual({ nodeId: 'stuck', message: 'Stuck never reaches an End' })
  })

  it('connections name nodes that exist, leave from a real way out, and never enter Start', () => {
    const w = edited((wf) => {
      wf.edges.push({ id: 'to-nowhere', from: 'plan', to: 'nowhere' })
      wf.edges.push({ id: 'bad-handle', from: 'depth', fromHandle: 'yes', to: 'plan' })
      wf.edges.push({ id: 'no-handle', from: 'fix-loop', to: 'deploy' })
      wf.edges.push({ id: 'into-start', from: 'explain', to: 'start' })
      wf.edges.push({ id: 'out-of-end', from: 'end', to: 'explain' })
    })
    const issues = validateWorkflow(w)
    expect(issues).toContainEqual({
      edgeId: 'to-nowhere',
      message: 'This connection ends at "nowhere", which is not a node here',
    })
    expect(issues).toContainEqual({
      edgeId: 'bad-handle',
      message: 'How big is it? has no "yes" way out (it has direct and full)',
    })
    expect(issues).toContainEqual({
      edgeId: 'no-handle',
      message: 'Say which way this connection leaves Fix until green (body or done)',
    })
    expect(issues).toContainEqual({ edgeId: 'into-start', message: 'Nothing can lead into Start' })
    expect(issues).toContainEqual({ edgeId: 'out-of-end', message: 'End is an End: nothing leaves it' })
  })

  it('a circle is allowed only back into a loop from its body', () => {
    const w = edited((wf) => {
      wf.edges.push({ id: 'back', from: 'verify-1', to: 'implement' })
    })
    expect(text(validateWorkflow(w))).toContain('This connection makes a circle')
    // The Built-in's own loop (Re-check back to Fix until green) is fine: it is clean above.
  })

  it('a loop has a cap, a body that comes back, and a way on', () => {
    const until: Predicate = { kind: 'always' }
    const loop = (extra: Record<string, unknown>): WorkflowNode => ({
      id: 'again',
      kind: 'loop',
      until,
      stopOnNoProgress: true,
      position: P,
      label: 'Again',
      ...extra,
    })
    const shape = (n: WorkflowNode): Workflow =>
      custom(
        [start, n, agent('fixer', 'fixer'), end],
        [
          ['start', 'again'],
          ['again', 'fixer', 'body'],
          ['fixer', 'again'],
          ['again', 'end', 'done'],
        ],
      )
    expect(validateWorkflow(shape(loop({})))).toContainEqual({
      nodeId: 'again',
      message: 'Again needs a most-rounds cap',
    })
    expectClean(shape(loop({ maxRounds: 2 })))
    const noReturn = custom(
      [start, loop({ maxRounds: 2 }), agent('fixer', 'fixer'), end],
      [
        ['start', 'again'],
        ['again', 'fixer', 'body'],
        ['fixer', 'end'],
        ['again', 'end', 'done'],
      ],
    )
    expect(text(validateWorkflow(noReturn))).toContain("Again's body never leads back to it")
  })

  it('a join has two or more inputs', () => {
    const join: WorkflowNode = { id: 'both', kind: 'join', rule: 'all', position: P, label: 'Both' }
    const one = custom(
      [start, agent('r', 'reviewer'), join, end],
      [
        ['start', 'r'],
        ['r', 'both'],
        ['both', 'end'],
      ],
    )
    expect(validateWorkflow(one)).toContainEqual({
      nodeId: 'both',
      message: 'Both joins two or more steps; it has 1',
    })
    const two = custom(
      [start, agent('r', 'reviewer'), agent('c', 'critic'), join, end],
      [
        ['start', 'r'],
        ['start', 'c'],
        ['r', 'both'],
        ['c', 'both'],
        ['both', 'end'],
      ],
    )
    expectClean(two)
  })

  it('each branch way has exactly one connection, and a custom branch has a condition', () => {
    const w = edited((wf) => {
      wf.edges.push({ id: 'twice', from: 'depth', fromHandle: 'full', to: 'plan' })
    })
    expect(validateWorkflow(w)).toContainEqual({
      nodeId: 'depth',
      message: 'How big is it?\'s "full" way needs exactly one connection; it has 2',
    })
    const branch: WorkflowNode = { id: 'big', kind: 'branch', position: P, label: 'Big?' }
    const noWhen = custom(
      [start, branch, end],
      [
        ['start', 'big'],
        ['big', 'end', 'yes'],
        ['big', 'end', 'no'],
      ],
    )
    expect(text(validateWorkflow(noWhen))).toContain('Big? needs a condition')
    const withWhen = custom(
      [start, { ...branch, when: { kind: 'changed', op: '>', value: 20 } }, end],
      [
        ['start', 'big'],
        ['big', 'end', 'yes'],
        ['big', 'end', 'no'],
      ],
    )
    expectClean(withWhen)
  })

  it('a condition names nodes that come before it', () => {
    const shape = (node: string): Workflow =>
      custom(
        [
          start,
          { id: 'check', kind: 'check', check: 'verify', state: 'on', position: P, label: 'Tests pass' },
          {
            id: 'big',
            kind: 'branch',
            when: { kind: 'check', node, is: 'passed' },
            position: P,
            label: 'Passed?',
          },
          { id: 'later', kind: 'check', check: 'scan', state: 'on', position: P, label: 'Later' },
          end,
        ],
        [
          ['start', 'check'],
          ['check', 'big'],
          ['big', 'later', 'yes'],
          ['big', 'end', 'no'],
          ['later', 'end'],
        ],
      )
    expectClean(shape('check'))
    expect(text(validateWorkflow(shape('later')))).toContain(
      "Passed?'s condition names Later, which does not come before it",
    )
    expect(text(validateWorkflow(shape('ghost')))).toContain('names "ghost", which is not a node here')
  })

  it("an agent node's agent exists and fits its role; custom nodes never use the re-check", () => {
    const wrongRole = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'plan') as { agent: string }).agent = 'reviewer'
    })
    expect(validateWorkflow(wrongRole)).toContainEqual({
      nodeId: 'plan',
      message: 'Plan needs a Plan agent; Reviewer is a Review agent',
    })
    const missing = custom(
      [start, agent('a', 'ghost', { label: 'Ghost' }), end],
      [
        ['start', 'a'],
        ['a', 'end'],
      ],
    )
    expect(text(validateWorkflow(missing))).toContain('Ghost uses the agent "ghost", which does not exist')
    const recheck = custom(
      [start, agent('a', 'rechecker', { label: 'Mine' }), end],
      [
        ['start', 'a'],
        ['a', 'end'],
      ],
    )
    expect(text(validateWorkflow(recheck))).toContain('Mine cannot use the re-check agent: it is internal')
    const anyRole = custom(
      [start, agent('a', 'planner', { label: 'Tone check' }), end],
      [
        ['start', 'a'],
        ['a', 'end'],
      ],
    )
    expectClean(anyRole)
    // A copy agent of the right role fits a role node.
    const mine: Agent = {
      id: 'my-planner',
      version: 1,
      name: 'My planner',
      role: 'plan',
      promptTemplate: 'agent-my-planner',
    }
    const copy = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'plan') as { agent: string }).agent = 'my-planner'
    })
    expectClean(copy, [mine])
  })

  it('a read-only role cannot be set to edit files (the node, or its agent)', () => {
    const w = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'review') as { mode?: string }).mode = 'autoedit'
    })
    expect(validateWorkflow(w)).toContainEqual({
      nodeId: 'review',
      message: 'Review only reads: it cannot be set to edit files',
    })
    const editing: Agent = {
      id: 'eager',
      version: 1,
      name: 'Eager',
      role: 'review',
      promptTemplate: 'agent-eager',
      defaults: { mode: 'autoedit' },
    }
    expect(validateAgent(editing)).toEqual(['Review only reads: the agent cannot be set to edit files'])
    expect(validateAgent({ ...editing, defaults: { mode: 'readonly' } })).toEqual([])
    const builder = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'implement') as { mode?: string }).mode = 'autoedit'
    })
    expectClean(builder)
  })

  it('two editing agents on parallel paths are refused, unless one Best of builds in copies', () => {
    const parallel = custom(
      [start, agent('a', 'builder', { label: 'Build A' }), agent('b', 'fixer', { label: 'Build B' }), end],
      [
        ['start', 'a'],
        ['start', 'b'],
        ['a', 'end'],
        ['b', 'end'],
      ],
    )
    expect(text(validateWorkflow(parallel))).toContain(
      'Build A and Build B both change files at the same time',
    )
    const inSequence = custom(
      [start, agent('a', 'builder'), agent('b', 'fixer'), end],
      [
        ['start', 'a'],
        ['a', 'b'],
        ['b', 'end'],
      ],
    )
    expectClean(inSequence)
    const bestOf = custom(
      [
        start,
        {
          id: 'two',
          kind: 'bestOf',
          agent: 'builder',
          sides: [{ vendor: 'claude' }, { vendor: 'codex' }],
          pick: 'checks',
          position: P,
        },
        agent('r', 'reviewer'),
        end,
      ],
      [
        ['start', 'two'],
        ['start', 'r'],
        ['two', 'end'],
        ['r', 'end'],
      ],
    )
    expectClean(bestOf)
    // The Built-in's Implement and Quick build sit on the two ways of one branch: never at the same time (clean above).
  })

  it('node ids, connection ids and built-in steps are each used once', () => {
    const w = edited((wf) => {
      wf.nodes.push({ ...(wf.nodes.find((n) => n.id === 'plan') as WorkflowNode) })
      wf.edges.push({ ...(wf.edges[0] as Workflow['edges'][number]) })
    })
    const issues = text(validateWorkflow(w))
    expect(issues).toContain('Two nodes have the id "plan"')
    expect(issues).toContain('Two connections have the id "e-start-depth"')
    expect(issues).toContain('Only one node can be the built-in Plan step')
  })

  it('the secret scan cannot be turned off; only Fix takes a fix trigger', () => {
    const w = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'scan') as { state: string }).state = 'off'
      ;(wf.nodes.find((n) => n.id === 'review') as { fixTrigger?: string }).fixTrigger = 'all'
    })
    const issues = text(validateWorkflow(w))
    expect(issues).toContain('The secret scan always runs: it cannot be turned off')
    expect(issues).toContain('Only Fix takes a fix trigger')
  })

  it("a session continues an agent step that comes before; a project workflow keeps read-only steps' extensions", () => {
    const later = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'implement') as { session?: unknown }).session = { continue: 'fix' }
    })
    expect(text(validateWorkflow(later))).toContain(
      'Implement continues the session of Fix, which does not come before it',
    )
    const ok = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'implement') as { session?: unknown }).session = { continue: 'plan' }
    })
    expectClean(ok)
    const pass = edited((wf) => {
      ;(wf.nodes.find((n) => n.id === 'review') as { extensions?: string }).extensions = 'passthrough'
    })
    expectClean(pass)
    expect(text(validateWorkflow(pass, { projectLayer: true }))).toContain(
      'A project workflow cannot let Review use every extension',
    )
  })

  it('says it all in plain words (no dashes for pauses)', () => {
    const w = edited((wf) => {
      wf.nodes = wf.nodes.filter((n) => n.id !== 'start')
      wf.edges.push({ id: 'x', from: 'plan', to: 'ghost' })
    })
    for (const i of validateWorkflow(w)) expect(i.message).not.toMatch(DASHES)
  })
})

describe('the Split node', () => {
  const split = (extra: Partial<Extract<WorkflowNode, { kind: 'split' }>> = {}): WorkflowNode => ({
    id: 'parts',
    kind: 'split',
    planner: 'planner',
    builder: 'builder',
    maxParts: 4,
    partChecks: 'off',
    onConflict: 'merge-agent',
    position: P,
    ...extra,
  })
  const around = (
    n: WorkflowNode,
    more: WorkflowNode[] = [],
    edges: (readonly [string, string])[] = [],
  ): Workflow => custom([start, n, ...more, end], [['start', n.id], [n.id, 'end'], ...edges])

  it('is clean with a read-only planner, an editing builder and merge agent, and numbers that agree', () => {
    expectClean(around(split()))
    expectClean(around(split({ merger: 'fixer', concurrency: 2, maxCostUsd: 5, partChecks: 'serial' })))
    expect(WorkflowZ.safeParse(around(split({ maxParts: 7 }))).success).toBe(false)
    expect(WorkflowZ.safeParse(around(split({ maxParts: 1 }))).success).toBe(false)
  })

  it('needs a planner that only reads, a builder and merge agent that edit, and no more parts at once than parts', () => {
    const issues = text(
      validateWorkflow(
        around(
          split({ planner: 'builder', builder: 'reviewer', merger: 'ghost', maxParts: 2, concurrency: 3 }),
        ),
      ),
    )
    expect(issues).toContain('planner divides the task: it needs an agent that only reads')
    expect(issues).toContain('builder works in copies: it needs an agent that edits files')
    expect(issues).toContain('uses the merge agent "ghost", which does not exist')
    expect(issues).toContain('cannot build more parts at once than it makes (2)')
    expect(issues).not.toMatch(DASHES)
  })

  it('counts as one editing node: beside a reviewer it is clean, beside a builder on a parallel path it is not', () => {
    expectClean(
      around(
        split(),
        [agent('r', 'reviewer')],
        [
          ['start', 'r'],
          ['r', 'end'],
        ],
      ),
    )
    const two = around(
      split(),
      [agent('b', 'builder')],
      [
        ['start', 'b'],
        ['b', 'end'],
      ],
    )
    expect(text(validateWorkflow(two))).toContain(
      'both change files at the same time; use a Best of or Split node',
    )
  })

  it('the Split builder example is valid and runs on the Flow engine', () => {
    const w = splitExampleWorkflow()
    expectClean(w)
    expect(WorkflowZ.safeParse(w).success).toBe(true)
    expect(w.nodes.some((n) => n.id === 'implement')).toBe(false)
    expect(w.nodes.find((n) => n.id === 'split')?.kind).toBe('split')
    expect(classify(w).engine).toBe('flow')
  })
})

describe('order warnings', () => {
  const line = (ids: [string, string][]): Workflow =>
    custom(
      [start, ...ids.map(([id, a]) => agent(id, a)), end],
      ['start', ...ids.map(([id]) => id), 'end']
        .slice(1)
        .map((to, i, all) => [i === 0 ? 'start' : (all[i - 1] as string), to] as const),
    )
  const warned = (w: Workflow, agents?: Agent[]): Record<string, string> =>
    Object.fromEntries(
      orderWarnings(w, agents !== undefined ? { agents } : {}).map((i): [string, string] => [
        i.nodeId ?? '',
        i.message,
      ]),
    )

  it('the Built-in and the Split builder example have none', () => {
    expect(orderWarnings(builtinWorkflow())).toEqual([])
    expect(orderWarnings(splitExampleWorkflow())).toEqual([])
  })

  it('a sensible custom line has none', () => {
    expect(
      warned(
        line([
          ['research', 'researcher'],
          ['plan', 'planner'],
          ['build', 'builder'],
          ['review', 'reviewer'],
          ['fix', 'fixer'],
          ['recheck', 'rechecker'],
          ['explain', 'explainer'],
        ]),
      ),
    ).toEqual({})
  })

  it('names each step out of order, in plain words, and never blocks', () => {
    const w = line([
      ['review', 'reviewer'],
      ['build', 'builder'],
      ['tests', 'test-writer'],
      ['plan', 'planner'],
      ['explain', 'explainer'],
      ['build-2', 'builder'],
    ])
    const got = warned(w)
    expect(got['review']).toContain('comes before anything is built')
    expect(got['tests']).toContain('writes the tests after')
    expect(got['plan']).toContain('Plan usually comes before the build')
    expect(got['explain']).toContain('usually comes last')
    expect(Object.keys(got)).not.toContain('build')
    for (const m of Object.values(got)) expect(m).not.toMatch(DASHES)
    expect(
      warned(
        line([
          ['fix', 'fixer'],
          ['build', 'builder'],
        ]),
      )['fix'],
    ).toBe('Fix comes before any review or check: it has nothing found to fix')
    // The re-check (a built-in step only) before any Fix.
    expect(
      warned(
        line([
          ['recheck', 'rechecker'],
          ['build', 'builder'],
        ]),
      )['recheck'],
    ).toContain('comes before any Fix')
    // Warnings are not problems: the workflow is still valid.
    expect(validateWorkflow(w)).toEqual([])
  })

  it('goes by the role, so a custom agent is checked like a built-in one', () => {
    const scout: Agent = {
      id: 'scout',
      version: 1,
      name: 'Scout',
      role: 'research',
      promptTemplate: 'agent-scout',
    }
    const got = warned(
      line([
        ['build', 'builder'],
        ['scout', 'scout'],
      ]),
      [scout],
    )
    expect(got['scout']).toContain('Research usually comes before the build')
  })

  it("a loop's way back is not before: Fix and a second review in a loop after the review are fine", () => {
    const w = custom(
      [
        start,
        agent('build', 'builder'),
        agent('review', 'reviewer'),
        {
          id: 'loop',
          kind: 'loop',
          maxRounds: 2,
          until: { kind: 'always' },
          stopOnNoProgress: false,
          position: P,
        },
        agent('fix', 'fixer'),
        agent('again', 'reviewer'),
        end,
      ],
      [
        ['start', 'build'],
        ['build', 'review'],
        ['review', 'loop'],
        ['loop', 'fix', 'body'],
        ['fix', 'again'],
        ['again', 'loop'],
        ['loop', 'end', 'done'],
      ],
    )
    expect(validateWorkflow(w)).toEqual([])
    expect(orderWarnings(w)).toEqual([])
  })
})
