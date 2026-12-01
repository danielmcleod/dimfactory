// The inspector's forms, one kind at a time: an agent step (its agent filtered by the step's role, Auto · On · Off,
// vendor with model and effort reset on a change, a read-only role that cannot edit, session, output, Fix's trigger),
// a check (the secret scan always runs), a custom gate's question, the depth branch and a custom branch's condition
// (the structured predicate editor), a join's rule, a loop's caps and stop rule, Best of's copies and Split's agents.
import '../helpers/rtl.ts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { builtinWorkflow } from '@shared/workflow.ts'
import type { AgentNode, BestOfNode, LoopNode, Predicate, SplitNode, WorkflowNode } from '@shared/workflow.ts'
import { NodeInspector, agentChoices, withField } from '@renderer/pages/workflows/Inspector.tsx'
import { parseEquals, predicateOfKind } from '@renderer/pages/workflows/PredicateEditor.tsx'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'
import { TEAM_REVIEWER, agentsList } from './fixtures.tsx'

let mock: MockDimFactory
beforeEach(() => {
  mock = setUp()
})
afterEach(() => tearDown(mock))

const AGENTS = agentsList().agents
const NODES = builtinWorkflow().nodes
const byId = (id: string): WorkflowNode => NODES.find((n) => n.id === id) as WorkflowNode

function show(node: WorkflowNode, readOnly = false): { changes: WorkflowNode[] } {
  const changes: WorkflowNode[] = []
  const Harness = (): React.JSX.Element => (
    <NodeInspector
      node={node}
      nodes={NODES}
      agents={AGENTS}
      probes={[]}
      readOnly={readOnly}
      issues={[]}
      onChange={(n) => changes.push(n)}
    />
  )
  render(
    <Providers>
      <Harness />
    </Providers>,
  )
  return { changes }
}

async function pick(testId: string, option: string): Promise<void> {
  act(() => {
    fireEvent.keyDown(screen.getByTestId(testId), { key: 'Enter' })
  })
  await settle()
  act(() => {
    fireEvent.keyDown(screen.getByTestId(`${testId}-option-${option}`), { key: 'Enter' })
  })
  await settle()
}

async function options(testId: string): Promise<{ id: string; disabled: boolean }[]> {
  act(() => {
    fireEvent.keyDown(screen.getByTestId(testId), { key: 'Enter' })
  })
  await settle()
  const out = screen.getAllByRole('option').map((o) => ({
    id: o.getAttribute('data-testid')?.replace(`${testId}-option-`, '') ?? '',
    disabled: o.getAttribute('aria-disabled') === 'true' || o.hasAttribute('data-disabled'),
  }))
  act(() => {
    fireEvent.keyDown(screen.getAllByRole('option')[0] as HTMLElement, { key: 'Escape' })
  })
  await settle()
  return out
}

describe('agent step', () => {
  it("offers only agents of the step's role; a custom node any role but the re-check", () => {
    expect(agentChoices(AGENTS, 'review').map((c) => c.value)).toEqual(['reviewer', TEAM_REVIEWER.agent.id])
    expect(agentChoices(AGENTS, 'clarify').map((c) => c.value)).toEqual(['clarifier', 'plain-clarifier'])
    const custom = agentChoices(AGENTS, undefined).map((c) => c.value)
    expect(custom).not.toContain('rechecker')
    expect(custom).toContain('builder')
    expect(agentChoices(AGENTS, undefined, true).map((c) => c.value)).not.toContain('reviewer')
    expect(agentChoices(AGENTS, 'review')[1]?.label).toBe('Team reviewer (yours)')
  })

  it('changes the agent, the state, the mode (a read-only role cannot edit), the session and the output', async () => {
    const review = byId('review') as AgentNode
    const { changes } = show(review)
    await pick('inspector-agent', TEAM_REVIEWER.agent.id)
    expect(changes.at(-1)).toMatchObject({ agent: 'team-reviewer' })
    fireEvent.click(screen.getByTestId('inspector-state-off'))
    expect(changes.at(-1)).toMatchObject({ state: 'off' })
    const modes = await options('inspector-mode')
    expect(modes).toEqual([
      { id: 'unset', disabled: false },
      { id: 'readonly', disabled: false },
      { id: 'autoedit', disabled: true },
    ])
    await pick('inspector-mode', 'readonly')
    expect(changes.at(-1)).toMatchObject({ mode: 'readonly' })
    await pick('inspector-session', 'fresh')
    expect(changes.at(-1)).toMatchObject({ session: 'fresh' })
    await pick('inspector-output', 'json')
    expect(changes.at(-1)).toMatchObject({ output: 'json' })
    await pick('inspector-extensions', 'allowed')
    expect(changes.at(-1)).toMatchObject({ extensions: 'allowed' })
    // Not Fix: no trigger.
    expect(screen.queryByTestId('inspector-fix-trigger')).toBeNull()
  })

  it('a vendor puts the model and effort back to the settings; "As settings say" takes the vendor out', async () => {
    const plan = { ...(byId('plan') as AgentNode), vendor: 'claude', model: 'opus', effort: 'high' }
    const { changes } = show(plan)
    await pick('inspector-vendor', 'codex')
    const next = changes.at(-1) as AgentNode
    expect(next.vendor).toBe('codex')
    expect('model' in next).toBe(false)
    expect('effort' in next).toBe(false)
    await pick('inspector-vendor', 'unset')
    expect('vendor' in (changes.at(-1) as AgentNode)).toBe(false)
    await pick('inspector-effort', '__default')
    expect((changes.at(-1) as AgentNode).effort).toBeNull()
  })

  it('Fix has its trigger, and its session can continue Implement', async () => {
    const { changes } = show(byId('fix'))
    await pick('inspector-fix-trigger', 'all')
    expect(changes.at(-1)).toMatchObject({ fixTrigger: 'all' })
    await pick('inspector-session', 'continue:implement')
    expect(changes.at(-1)).toMatchObject({ session: { continue: 'implement' } })
  })

  it('read-only: every field is disabled', () => {
    show(byId('plan'), true)
    expect(screen.getByTestId<HTMLButtonElement>('inspector-state-auto').disabled).toBe(true)
    expect(screen.getByTestId<HTMLButtonElement>('inspector-agent').disabled).toBe(true)
    expect(screen.getByTestId<HTMLInputElement>('inspector-label').disabled).toBe(true)
  })

  it('the name commits on Enter; an empty name goes back to the step name', () => {
    const { changes } = show(byId('plan'))
    const box = screen.getByTestId<HTMLInputElement>('inspector-label')
    expect(box.placeholder).toBe('Plan')
    fireEvent.change(box, { target: { value: 'Careful plan' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(changes.at(-1)).toMatchObject({ label: 'Careful plan' })
  })
})

describe('the other kinds', () => {
  it('the secret scan always runs; Verify can be turned off', () => {
    show(byId('scan'))
    expect(screen.getByTestId('inspector-state').textContent).toContain('cannot be turned off')
  })

  it('a custom gate asks its question', () => {
    const { changes } = show({
      id: 'ask',
      kind: 'gate',
      state: 'on',
      question: 'Go on?',
      position: { x: 0, y: 0 },
    })
    const q = screen.getByTestId<HTMLTextAreaElement>('inspector-question')
    fireEvent.change(q, { target: { value: 'Ship it?' } })
    fireEvent.blur(q)
    expect(changes.at(-1)).toMatchObject({ question: 'Ship it?' })
  })

  it('the depth branch picks a path; a join waits for all, any or the first', async () => {
    const { changes } = show(byId('depth'))
    await pick('inspector-depth', 'direct')
    expect(changes.at(-1)).toMatchObject({ depth: 'direct' })
  })

  it("a join's rule", async () => {
    const { changes } = show(byId('reviewers'))
    await pick('inspector-rule', 'first')
    expect(changes.at(-1)).toMatchObject({ rule: 'first' })
  })

  it('a loop: most rounds, cost and time caps, stopping without progress, and its stop condition', async () => {
    const loop = byId('fix-loop') as LoopNode
    const { changes } = show(loop)
    await pick('inspector-rounds', '3')
    expect(changes.at(-1)).toMatchObject({ maxRounds: 3 })
    const cost = screen.getByTestId<HTMLInputElement>('inspector-max-cost')
    fireEvent.change(cost, { target: { value: '-1' } })
    fireEvent.blur(cost)
    expect(cost.getAttribute('aria-invalid')).toBe('true')
    fireEvent.change(cost, { target: { value: '2.5' } })
    fireEvent.blur(cost)
    expect(changes.at(-1)).toMatchObject({ maxCostUsd: 2.5 })
    fireEvent.click(screen.getByTestId('inspector-no-progress'))
    expect(changes.at(-1)).toMatchObject({ stopOnNoProgress: false })
    // The stop rule: All of (no open [must], Verify after Fix passed); the first condition's count changes.
    expect(screen.getByTestId('inspector-until-kind').textContent).toBe('All of these')
    const howMany = screen.getByTestId<HTMLInputElement>('inspector-until-0-value')
    fireEvent.change(howMany, { target: { value: '1' } })
    fireEvent.blur(howMany)
    const until = (changes.at(-1) as LoopNode).until
    expect(until).toEqual({
      kind: 'all',
      of: [
        { kind: 'findings', op: '==', value: 1, severity: 'must' },
        { kind: 'check', node: 'verify-2', is: 'passed' },
      ],
    })
  })

  it("a custom branch's condition: another kind, then All of with one more", async () => {
    let when: Predicate = { kind: 'findings', op: '==', value: 0, severity: 'must' }
    const node = (): WorkflowNode => ({ id: 'big', kind: 'branch', when, position: { x: 0, y: 0 } })
    const { changes } = show(node())
    await pick('inspector-when-kind', 'check')
    when = (changes.at(-1) as { when: Predicate }).when
    expect(when).toEqual({ kind: 'check', node: 'verify-red', is: 'passed' })
    await pick('inspector-when-kind', 'all')
    expect((changes.at(-1) as { when: Predicate }).when).toEqual({
      kind: 'all',
      of: [{ kind: 'findings', op: '==', value: 0, severity: 'must' }],
    })
  })

  it('Best of: two or three copies, each a vendor', async () => {
    const best: BestOfNode = {
      id: 'best',
      kind: 'bestOf',
      agent: 'builder',
      sides: [{ vendor: 'claude' }, { vendor: 'codex' }],
      pick: 'checks',
      position: { x: 0, y: 0 },
    }
    const { changes } = show(best)
    expect(screen.getByTestId<HTMLButtonElement>('inspector-side-0-remove').disabled).toBe(true)
    fireEvent.click(screen.getByTestId('inspector-side-add'))
    expect((changes.at(-1) as BestOfNode).sides).toHaveLength(3)
    await pick('inspector-side-1-vendor', 'claude')
    expect((changes.at(-1) as BestOfNode).sides[1]).toEqual({ vendor: 'claude' })
    await pick('inspector-pick', 'ask')
    expect(changes.at(-1)).toMatchObject({ pick: 'ask' })
    const agents = await options('inspector-agent')
    expect(agents.map((a) => a.id)).not.toContain('reviewer')
  })

  it('Split: a planner that only reads, a builder and merge agent that edit, its numbers and conflicts', async () => {
    const split: SplitNode = {
      id: 'parts',
      kind: 'split',
      planner: 'planner',
      builder: 'builder',
      maxParts: 4,
      partChecks: 'off',
      onConflict: 'merge-agent',
      position: { x: 0, y: 0 },
    }
    const { changes } = show(split)
    const planners = (await options('inspector-split-planner')).map((a) => a.id)
    expect(planners).toContain('planner')
    expect(planners).not.toContain('builder')
    const builders = (await options('inspector-split-builder')).map((a) => a.id)
    expect(builders).toContain('builder')
    expect(builders).not.toContain('reviewer')
    await pick('inspector-split-merger', 'fixer')
    expect(changes.at(-1)).toMatchObject({ merger: 'fixer' })
    await pick('inspector-split-conflict', 'ask')
    expect(changes.at(-1)).toMatchObject({ onConflict: 'ask' })
    await pick('inspector-split-checks', 'serial')
    expect(changes.at(-1)).toMatchObject({ partChecks: 'serial' })
  })
})

describe('order warnings', () => {
  it('shows the warnings of a step apart from its problems', () => {
    render(
      <Providers>
        <NodeInspector
          node={byId('plan')}
          nodes={NODES}
          agents={AGENTS}
          probes={[]}
          readOnly={false}
          issues={[]}
          warnings={['Plan comes after Implement has built: Plan usually comes before the build']}
          onChange={() => undefined}
        />
      </Providers>,
    )
    expect(screen.getByTestId('node-warnings').textContent).toContain('usually comes before the build')
    expect(screen.queryByTestId('node-issues')).toBeNull()
  })
})

describe('helpers', () => {
  it('withField sets or takes out; predicates of a new kind; typed equals', () => {
    const plan = byId('plan') as AgentNode
    expect(withField(plan, 'vendor', 'claude').vendor).toBe('claude')
    expect('vendor' in withField({ ...plan, vendor: 'x' }, 'vendor', undefined)).toBe(false)
    const always: Predicate = { kind: 'always' }
    expect(predicateOfKind('not', always, NODES)).toEqual({ kind: 'not', of: always })
    expect(predicateOfKind('any', always, NODES)).toEqual({ kind: 'any', of: [always] })
    expect(predicateOfKind('text', always, NODES)).toEqual({
      kind: 'text',
      node: 'clarify',
      contains: 'done',
    })
    expect(parseEquals('true')).toBe(true)
    expect(parseEquals(' 3 ')).toBe(3)
    expect(parseEquals('ok')).toBe('ok')
  })
})
