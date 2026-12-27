// pages/run/FlowGraphTab: a Flow run's Run view shows a Graph tab (the read-only canvas and the nodes as buttons, each
// with its live status), no classic timeline, the chosen node's runs (an agent's pass card with its stream, a check's
// commands, a loop's rounds, a Best of node's sides) and the run's open cards; the header names the workflow and its
// engine (a classic run's too).
import '../helpers/rtl.ts'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FlowView } from '@shared/flow.ts'
import type { CardView, RunEnvelope, RunSnapshot, StepView } from '@shared/run.ts'
import { clearOutputCache } from '@renderer/components/run/outputs.ts'
import { resetStopWatches } from '@renderer/components/run/stop.ts'
import { canvasEdges, canvasNodes } from '@renderer/components/run/flow/FlowCanvas.tsx'
import { resetBridgeForTests, startBridge } from '@renderer/ipc/bridge.ts'
import { resetShortcuts } from '@renderer/lib/keys.ts'
import { streamBuffer } from '@renderer/lib/streamBuffer.ts'
import { resetTicker } from '@renderer/lib/ticker.ts'
import { RunPage } from '@renderer/pages/run/RunPage.tsx'
import { cancelRefetches } from '@renderer/state/runs.ts'
import { resetStore } from '@renderer/state/store.ts'
import { clearToasts } from '@renderer/state/toasts.ts'
import { env, text } from '../helpers/fixtures.ts'
import { installMockDimFactory, mockError } from '../helpers/mockDimFactory.ts'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { RUN, eventsHandler, renderUi, settle, snapWith } from './helpers.tsx'

let mock: MockDimFactory
let current: RunSnapshot
let log: RunEnvelope[]
let release: (() => void) | null = null

const pass = (over: Partial<StepView>): StepView => ({
  key: 'review',
  status: 'done',
  attempt: 1,
  activeMs: 4000,
  vendor: 'claude',
  ...over,
})

const view = (): FlowView => ({
  workflow: { id: 'fix-flow', name: 'Fix flow' },
  engine: 'flow',
  nodes: [
    { id: 'start', kind: 'start', label: 'Start', position: { x: 0, y: 0 }, handles: ['out'] },
    {
      id: 'writer',
      kind: 'agent',
      label: 'Writer',
      position: { x: 200, y: 0 },
      handles: ['out'],
      agent: 'Writer',
    },
    { id: 'loop', kind: 'loop', label: 'Until green', position: { x: 400, y: 0 }, handles: ['body', 'done'] },
    {
      id: 'fixing',
      kind: 'agent',
      label: 'Fixing',
      position: { x: 600, y: 100 },
      handles: ['out'],
      agent: 'Fixer',
    },
    { id: 'test', kind: 'check', label: 'Test', position: { x: 800, y: 100 }, handles: ['out'] },
    { id: 'two', kind: 'bestOf', label: 'Two ways', position: { x: 1000, y: 0 }, handles: ['out'] },
    { id: 'end', kind: 'end', label: 'End', position: { x: 1200, y: 0 }, handles: [] },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'writer' },
    { id: 'e2', from: 'writer', to: 'loop' },
    { id: 'e3', from: 'loop', fromHandle: 'body', to: 'fixing' },
    { id: 'e4', from: 'fixing', to: 'test' },
    { id: 'e5', from: 'test', to: 'loop' },
    { id: 'e6', from: 'loop', fromHandle: 'done', to: 'two' },
    { id: 'e7', from: 'two', to: 'end' },
  ],
  insts: {
    'start#1': { inst: 'start#1', node: 'start', round: 1, kind: 'start', status: 'done' },
    'writer#1': {
      inst: 'writer#1',
      node: 'writer',
      round: 1,
      kind: 'agent',
      status: 'done',
      view: pass({ key: 'implement', attempt: 1 }),
    },
    'loop#1': { inst: 'loop#1', node: 'loop', round: 1, kind: 'loop', status: 'running', took: 'round 2' },
    'fixing#1': {
      inst: 'fixing#1',
      node: 'fixing',
      round: 1,
      kind: 'agent',
      status: 'done',
      view: pass({ key: 'fix', attempt: 1, round: { n: 1, of: 3 } }),
    },
    'test#1': {
      inst: 'test#1',
      node: 'test',
      round: 1,
      kind: 'check',
      status: 'done',
      passed: false,
      verify: { commands: [{ name: 'check', argv: ['node', 'check.mjs'], status: 'fail' }] },
    },
    'fixing#2': {
      inst: 'fixing#2',
      node: 'fixing',
      round: 2,
      kind: 'agent',
      status: 'running',
      view: pass({ key: 'fix', status: 'running', attempt: 2, round: { n: 2, of: 3 } }),
    },
  },
  latest: { start: 'start#1', writer: 'writer#1', loop: 'loop#1', fixing: 'fixing#2', test: 'test#1' },
  loops: { loop: { round: 2, max: 3 } },
})

const failedCard: CardView = {
  id: 'nodeFailed-1',
  kind: 'nodeFailed',
  title: 'Test failed',
  body: 'The check could not run.',
  payload: { node: 'test' },
  blocking: true,
  defaultChoice: 'retry',
  choices: [
    { id: 'retry', label: 'Retry', primary: true },
    { id: 'skip', label: 'Skip node' },
    { id: 'stop', label: 'Stop run', danger: true },
  ],
}

const flowSnap = (over: Partial<RunSnapshot> = {}): RunSnapshot =>
  snapWith({
    summary: {
      status: 'running',
      phase: 'fixing',
      workflow: { id: 'fix-flow', name: 'Fix flow', layer: 'user', engine: 'flow', sha256: 'a'.repeat(64) },
      steps: [],
    },
    steps: Object.fromEntries(
      ['preflight', 'plan', 'implement', 'review', 'fix'].map((k) => [
        k,
        { status: 'skipped', reason: 'flow' },
      ]),
    ),
    lastSeq: 2,
    extra: { flow: view(), ...over },
  })

beforeEach(() => {
  resetBridgeForTests()
  resetStore()
  streamBuffer.reset()
  clearToasts()
  clearOutputCache()
  window.location.hash = ''
  log = [
    env(RUN, 1, { t: 'step-status', step: 'fix', attempt: 2, status: 'running', node: 'fixing#2' }),
    env(RUN, 2, text('fix', 'Fixing round two\n', 2)),
  ]
  current = flowSnap()
  mock = installMockDimFactory({
    handlers: {
      'runs.get': () => current,
      'runs.events': eventsHandler(() => log),
      'cards.resolve': () => undefined,
      'runs.output': () => {
        throw mockError('NOT_FOUND', 'none')
      },
    },
  })
})

afterEach(() => {
  release?.()
  release = null
  resetStopWatches()
  mock.uninstall()
  cancelRefetches()
  clearToasts()
  resetShortcuts()
  resetTicker()
  resetBridgeForTests()
  window.location.hash = ''
})

async function mount(): Promise<void> {
  release = startBridge()
  renderUi(<RunPage runId={RUN} tab="flow" />)
  await act(async () => {
    await settle(10)
  })
  await waitFor(() => expect(screen.getByTestId('flow-graph-tab')).toBeTruthy())
}

describe('FlowGraphTab', () => {
  it('a Flow run shows the Graph tab, the canvas and each node with its status; no classic timeline', async () => {
    await mount()
    expect(screen.getByTestId('run-tab-flow').textContent).toBe('Graph')
    expect(screen.getByTestId('flow-canvas')).toBeTruthy()
    expect(screen.queryByTestId(/^timeline-node-/)).toBeNull()
    const list = screen.getByTestId('flow-node-list')
    expect(within(list).queryByTestId('flow-step-start')).toBeNull()
    expect(screen.getByTestId('flow-step-writer').textContent).toContain('Done')
    expect(screen.getByTestId('flow-step-fixing').textContent).toContain('Running')
    expect(screen.getByTestId('flow-step-two').textContent).toContain('Not reached')
    // The header names the workflow and its engine.
    expect(screen.getByTestId('run-workflow').textContent).toBe('Workflow: Fix flow (Flow)')
    expect(screen.getByTestId('run-workflow').getAttribute('data-engine')).toBe('flow')
  })

  it('nothing is chosen at first; a node shows its runs, the latest first, and an earlier round on a click', async () => {
    await mount()
    expect(screen.queryByTestId(/^flow-details-/)).toBeNull()
    fireEvent.click(screen.getByTestId('flow-step-fixing'))
    const details = screen.getByTestId('flow-details-fixing')
    expect(within(details).getByTestId('flow-run-fixing#2').getAttribute('aria-pressed')).toBe('true')
    expect(within(details).getByTestId('flow-inst-fixing#2').getAttribute('data-status')).toBe('running')
    // The pass card of the round, with its own stream (round 2 is stream attempt 2).
    expect(within(details).getByTestId('pass-card-fix-fixing-2')).toBeTruthy()
    await waitFor(() =>
      expect(within(details).getByTestId('stream-fix').textContent).toContain('Fixing round two'),
    )
    fireEvent.click(within(details).getByTestId('flow-run-fixing#1'))
    expect(within(details).getByTestId('flow-inst-fixing#1').getAttribute('data-status')).toBe('done')
    expect(within(details).getByTestId('flow-run-fixing#1').textContent).toBe('Round 1')
  })

  it('a check shows its commands and its verdict; a node not reached says so', async () => {
    await mount()
    fireEvent.click(screen.getByTestId('flow-step-test'))
    const checks = screen.getByTestId('flow-checks-test#1')
    expect(checks.textContent).toContain('check')
    expect(checks.textContent).toContain('Failed')
    expect(screen.getByTestId('flow-verdict-test#1').textContent).toBe('The checks did not pass.')
    fireEvent.click(screen.getByTestId('flow-step-two'))
    expect(screen.getByTestId('flow-details-two').textContent).toContain(
      'This step has not been reached yet.',
    )
  })

  it('a Best of node lists its sides and the one it kept', async () => {
    const v = view()
    v.insts['two#1'] = {
      inst: 'two#1',
      node: 'two',
      round: 1,
      kind: 'bestOf',
      status: 'done',
      sides: [
        { vendor: 'claude', model: 'sonnet', status: 'done', passed: false },
        { vendor: 'claude', model: 'opus', status: 'done', passed: true, picked: true },
      ],
    }
    v.latest['two'] = 'two#1'
    current = flowSnap({ flow: v })
    await mount()
    fireEvent.click(screen.getByTestId('flow-step-two'))
    const rows = within(screen.getByTestId('flow-sides-two#1')).getAllByRole('row')
    expect(rows).toHaveLength(3)
    expect(rows[2]?.getAttribute('data-picked')).toBe('true')
    expect(rows[2]?.textContent).toContain('opus')
    expect(rows[2]?.textContent).toContain('Kept')
  })

  it("the run's open cards come after the graph, and their choices go to cards.resolve", async () => {
    current = flowSnap({ cards: [failedCard] })
    await mount()
    const card = screen.getByTestId('card-nodeFailed')
    expect(card.textContent).toContain('Test failed')
    const buttons = within(card)
      .getAllByRole('button')
      .map((b) => b.textContent)
    expect(buttons).toEqual(expect.arrayContaining(['Retry', 'Skip node', 'Stop run']))
    // After the canvas and the node list in the tab.
    const tab = screen.getByTestId('flow-graph-tab')
    const order = [...tab.querySelectorAll('[data-testid]')].map((n) => n.getAttribute('data-testid'))
    expect(order.indexOf('card-nodeFailed')).toBeGreaterThan(order.indexOf('flow-node-list'))
    fireEvent.click(within(card).getByText('Skip node'))
    await waitFor(() =>
      expect(mock.callsOf('cards.resolve').at(-1)).toMatchObject({
        runId: RUN,
        cardId: 'nodeFailed-1',
        choiceId: 'skip',
      }),
    )
  })

  it('a classic run with a workflow keeps the classic Flow tab and names the workflow (Classic)', async () => {
    current = snapWith({
      summary: {
        status: 'running',
        workflow: {
          id: 'careful',
          name: 'Careful',
          layer: 'user',
          engine: 'classic',
          sha256: 'b'.repeat(64),
        },
      },
      steps: { implement: { status: 'running', attempt: 1, vendor: 'claude' } },
    })
    release = startBridge()
    renderUi(<RunPage runId={RUN} tab="flow" />)
    await act(async () => {
      await settle(10)
    })
    await waitFor(() => expect(screen.getByTestId('run-header')).toBeTruthy())
    expect(screen.getByTestId('run-tab-flow').textContent).toBe('Flow')
    expect(screen.queryByTestId('flow-graph-tab')).toBeNull()
    expect(screen.getByTestId('run-workflow').textContent).toBe('Workflow: Careful (Classic)')
  })
})

describe('FlowCanvas data', () => {
  it("each node carries its latest instance's status and its loop round; a branch's way is the edge's label", () => {
    const v = view()
    const nodes = canvasNodes(v, 'fixing')
    const byId = new Map(nodes.map((n) => [n.id, n.data]))
    expect(byId.get('fixing')).toMatchObject({
      status: 'running',
      round: { n: 2, of: 3 },
      instances: 2,
      selected: true,
    })
    expect(byId.get('loop')).toMatchObject({ status: 'running', round: { n: 2, of: 3 } })
    expect(byId.get('two')).toMatchObject({ status: null, round: null })
    expect(nodes.every((n) => n.draggable === false)).toBe(true)
    const edges = canvasEdges(v)
    expect(edges.find((e) => e.id === 'e3')).toMatchObject({ sourceHandle: 'body', label: 'body' })
    expect(edges.find((e) => e.id === 'e1')?.label).toBeUndefined()
  })
})
