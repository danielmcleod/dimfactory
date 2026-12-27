// The Workflow Lab page: workflows preselected from the link, a new task or past runs, the estimate before the start,
// the start, the list of trials, and a trial's results (mean and spread, paired wins, rounds with names hidden until a
// pick), "Use by default" with the Built-in one click away, and Stop.
import '../helpers/rtl.ts'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TRIAL_REPEATS_MAX, trialResults } from '@shared/lab.ts'
import type {
  AttemptScore,
  TrialAttempt,
  TrialEstimate,
  TrialLine,
  TrialRecord,
  TrialView,
  TrialWorkflowResult,
} from '@shared/lab.ts'
import { builtinWorkflow } from '@shared/workflow.ts'
import type { WorkflowView, WorkflowsList } from '@shared/workflow.ts'
import { LabPage } from '@renderer/pages/lab/LabPage.tsx'
import * as text from '@renderer/pages/lab/text.ts'
import {
  HIDDEN_NAME,
  NO_TRIALS,
  START_LABEL,
  attemptLine,
  budgetValue,
  canPick,
  estimateText,
  notPickableText,
  resultCells,
  setupBlocked,
  statText,
  workflowsFromQuery,
} from '@renderer/pages/lab/text.ts'
import { parseHash } from '@renderer/lib/router.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'
import { mockError } from '../helpers/mockDimFactory.ts'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'

const TRIAL = '20261129T120000Z-ab12'
const FOLDER = 'C:\\work\\repo'

const wfView = (id: string, name: string, over: Partial<WorkflowView> = {}): WorkflowView => ({
  workflow: { ...builtinWorkflow(), id, name },
  layer: id === 'builtin' ? 'builtin' : 'user',
  path: null,
  sha256: 'x'.repeat(64),
  locked: id === 'builtin',
  issues: [],
  engine: 'classic',
  reasons: [],
  ...over,
})

const LIST: WorkflowsList = {
  workflows: [
    wfView('builtin', 'Built-in'),
    wfView('plain', 'Plain close'),
    wfView('graph', 'Graph', { engine: 'flow', reasons: ['A custom node'] }),
    wfView('broken', 'Broken', { issues: [{ code: 'x', message: 'bad', severity: 'error' } as never] }),
  ],
  issues: [],
  dirs: { user: 'u', project: null },
  default: { id: 'builtin', source: 'none' },
}

const ESTIMATE: TrialEstimate = {
  attempts: 6,
  rounds: 3,
  perTask: [{ costUsd: 0.5, ms: 60_000 }],
  totalUsd: 3,
  totalMs: 360_000,
  roundsInBudget: 2,
  notes: ['Attempts ask no questions.'],
}

const score = (over: Partial<AttemptScore> = {}): AttemptScore => ({
  finished: true,
  checks: { passed: 3, total: 4 },
  openFindings: 1,
  wrongFindings: 0,
  costUsd: 0.5,
  wallMs: 60_000,
  closing: 'I added the flag.',
  ...over,
})

function trialView(over: Partial<TrialRecord> = {}): TrialView {
  const attempts: TrialAttempt[] = [
    {
      id: 'a1',
      workflow: 'builtin',
      task: 0,
      repeat: 1,
      round: 0,
      status: 'ended',
      runId: 'r1',
      displayNo: 11,
      score: score(),
    },
    {
      id: 'a2',
      workflow: 'plain',
      task: 0,
      repeat: 1,
      round: 0,
      status: 'ended',
      runId: 'r2',
      displayNo: 12,
      score: score({ checks: { passed: 4, total: 4 }, closing: 'Your page now has a version number.' }),
    },
    {
      id: 'a3',
      workflow: 'plain',
      task: 0,
      repeat: 2,
      round: 1,
      status: 'running',
      runId: 'r3',
      displayNo: 13,
    },
    { id: 'a4', workflow: 'builtin', task: 0, repeat: 2, round: 1, status: 'queued' },
  ]
  const rec: TrialRecord = {
    schemaVersion: 1,
    trialId: TRIAL,
    name: 'Built-in against Plain close',
    createdAt: Date.now(),
    state: 'running',
    workflows: [
      { id: 'builtin', name: 'Built-in', engine: 'classic' },
      { id: 'plain', name: 'Plain close', engine: 'classic' },
    ],
    tasks: [{ kind: 'prompt', folder: FOLDER, task: 'add a --version flag', title: 'add a --version flag' }],
    repeats: 2,
    budget: { maxCostUsd: 5, maxMinutes: null },
    starts: [{ tree: 'a'.repeat(40), commit: 'b'.repeat(40), folderKey: 'k', ref: TRIAL }],
    estimate: ESTIMATE,
    attempts,
    picks: [],
    ...over,
  }
  return { ...rec, results: trialResults(rec), spentUsd: 1, projectFolder: FOLDER }
}

let mock: MockDimFactory
let view: TrialView

beforeEach(() => {
  view = trialView()
  mock = setUp({
    handlers: {
      'workflows.list': () => LIST,
      'lab.list': () => [],
      'lab.estimate': () => ESTIMATE,
      'lab.start': () => view,
      'lab.get': () => view,
      'lab.pastRuns': () => ({
        runs: [
          {
            runId: 'p1',
            displayNo: 4,
            title: 'fix the invoice total',
            folder: FOLDER,
            category: 'software',
            costUsd: 0.4,
          },
          {
            runId: 'p2',
            displayNo: 5,
            title: 'a contact page',
            folder: FOLDER,
            category: 'website',
            costUsd: null,
          },
        ],
        suggested: ['p2'],
      }),
      'lab.pick': (req) => {
        view = trialView({ picks: [{ task: req.task, repeat: req.repeat, attemptId: req.attemptId, at: 1 }] })
        return view
      },
      'lab.stop': () => {
        view = trialView({
          state: 'stopped',
          stop: { reason: 'person', text: 'You stopped the trial.', at: 1 },
        })
        return view
      },
      'lab.setDefaultFromTrial': (req) => ({
        id: req.workflow,
        source: req.scope === 'project' ? 'project' : 'user',
      }),
    },
  })
})
afterEach(() => tearDown(mock))

async function mount(query: Record<string, string> = {}): Promise<void> {
  render(
    <Providers>
      <LabPage query={query} />
    </Providers>,
  )
  await settle()
  await settle()
}
const click = async (id: string): Promise<void> => {
  fireEvent.click(screen.getByTestId(id))
  await settle()
  await settle()
}
const checked = (id: string): boolean => screen.getByTestId(id).getAttribute('data-state') === 'checked'

describe('the words', () => {
  it('reads the link, the budget fields and the estimate; says why a trial cannot start yet', () => {
    expect(workflowsFromQuery('builtin, plain,plain,Bad Id,x,y,z')).toEqual(['builtin', 'plain', 'x', 'y'])
    expect(workflowsFromQuery(undefined)).toEqual([])
    expect(budgetValue('')).toBeNull()
    expect(budgetValue(' 2.5 ')).toBe(2.5)
    expect(budgetValue('0')).toBeUndefined()
    expect(budgetValue('ten')).toBeUndefined()
    expect(estimateText(ESTIMATE)).toMatch(
      /^6 attempts in 3 rounds, about \$3\.00, about .+ one after another\. The budget fits 2 of the 3 rounds; the trial stops there\.$/,
    )
    const base = { workflows: 2, tasks: 1, folderMissing: false, taskMissing: false, budgetBad: false }
    expect(setupBlocked(base)).toBeNull()
    expect(setupBlocked({ ...base, workflows: 1 })).toBe('Choose at least 2 workflows.')
    expect(setupBlocked({ ...base, folderMissing: true })).toBe('Choose the folder the task is for.')
    expect(setupBlocked({ ...base, budgetBad: true })).toMatch(/budget/)
    expect(statText({ n: 2, mean: 0.75, sd: 0.25, min: 0.5, max: 1 }, (n) => `${n * 100}%`)).toBe('75% ± 25%')
    expect(statText({ n: 0, mean: null, sd: null, min: null, max: null }, String)).toBe('Not measured')
    for (const v of Object.values(text)) {
      if (typeof v === 'string') expect(v).not.toContain('—')
    }
  })

  it('an attempt the trial stopped says it is not counted, and its round cannot be picked in', () => {
    const [a, b] = trialView().attempts as [TrialAttempt, TrialAttempt]
    const cut: TrialAttempt = { ...b, cut: true, score: score({ finished: false, costUsd: 0.7 }) }
    expect(attemptLine(cut)).toBe('Not counted: the trial stopped it before it finished, $0.70')
    expect(canPick([a, b])).toBe(true)
    expect(canPick([a, cut])).toBe(false)
    expect(notPickableText([a, cut])).toMatch(/^Fewer than two attempts in this round count/)
    expect(notPickableText([a, { ...b, status: 'running' }])).toMatch(/once every attempt/)
    const r = trialView({ attempts: [a, cut] }).results.workflows[1]
    expect(resultCells(r as TrialWorkflowResult)).toMatchObject({
      attempts: '0 of 1 (1 not counted)',
      wins: '0 won, 0 lost, 0 tied',
    })
  })

  it('the route takes ?workflows= and ?trial=', () => {
    expect(parseHash('#/lab?workflows=builtin,plain')).toEqual({
      name: 'lab',
      query: { workflows: 'builtin,plain' },
    })
    expect(parseHash('#/lab/extra')).toMatchObject({ name: 'notFound' })
  })
})

describe('setting up a trial', () => {
  it('preselects the linked workflows, estimates before the start, and starts', async () => {
    await mount({ workflows: 'builtin,plain,gone' })
    expect(checked('lab-wf-builtin')).toBe(true)
    expect(checked('lab-wf-plain')).toBe(true)
    expect(checked('lab-wf-graph')).toBe(false)
    // A workflow with problems cannot be chosen; one the link named that is not here is said.
    expect(screen.getByTestId('lab-wf-broken')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('lab-missing').textContent).toBe('Not found here: gone')
    expect(screen.getByTestId('lab-start').textContent).toBe(START_LABEL)
    expect(screen.getByTestId('lab-start')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('lab-estimate').textContent).toBe('Choose the folder the task is for.')

    fireEvent.change(screen.getByTestId('lab-folder'), { target: { value: FOLDER } })
    fireEvent.change(screen.getByTestId('lab-task'), { target: { value: 'add a --version flag' } })
    fireEvent.change(screen.getByTestId('lab-cost'), { target: { value: '5' } })
    await settle(400)
    await settle()
    const asked = mock.callsOf('lab.estimate').at(-1)
    expect(asked).toEqual({
      workflows: ['builtin', 'plain'],
      tasks: [{ kind: 'prompt', folder: FOLDER, task: 'add a --version flag' }],
      repeats: 3,
      budget: { maxCostUsd: 5, maxMinutes: null },
    })
    expect(screen.getByTestId('lab-estimate').textContent).toBe(estimateText(ESTIMATE))
    // The folder's own workflows are read for a new task in it.
    expect(mock.callsOf('workflows.list').at(-1)).toEqual({ folder: FOLDER })

    await click('lab-start')
    expect(mock.callsOf('lab.start')).toEqual([asked])
    expect(window.location.hash).toBe(`#/lab?trial=${TRIAL}`)
  })

  it('past runs, replayed: the batch chooser’s suggestion is ticked, up to five', async () => {
    await mount({ workflows: 'builtin,plain' })
    await click('lab-kind-replay')
    expect(mock.callsOf('lab.pastRuns')).toHaveLength(1)
    expect(checked('lab-run-p1')).toBe(false)
    expect(checked('lab-run-p2')).toBe(true)
    fireEvent.click(screen.getByTestId('lab-run-p1'))
    await settle(400)
    await settle()
    expect(mock.callsOf('lab.estimate').at(-1)?.tasks).toEqual([
      { kind: 'replay', runId: 'p2' },
      { kind: 'replay', runId: 'p1' },
    ])
  })

  it('Repeats can be cleared and typed again; out of range is put right on leaving the box', async () => {
    await mount()
    const box = screen.getByTestId<HTMLInputElement>('lab-repeats')
    fireEvent.change(box, { target: { value: '' } })
    expect(box.value).toBe('')
    fireEvent.change(box, { target: { value: '2' } })
    expect(box.value).toBe('2')
    fireEvent.change(box, { target: { value: '99' } })
    fireEvent.blur(box)
    expect(box.value).toBe(String(TRIAL_REPEATS_MAX))
    fireEvent.change(box, { target: { value: '' } })
    fireEvent.blur(box)
    expect(box.value).toBe(String(TRIAL_REPEATS_MAX))
  })

  it('a list that cannot be read says why, not "loading" for good', async () => {
    mock.on('lab.list', () => {
      throw mockError('STORAGE', 'The trials folder cannot be read')
    })
    mock.on('lab.pastRuns', () => {
      throw mockError('STORAGE', 'The runs folder cannot be read')
    })
    await mount()
    expect(screen.getByTestId('lab-trials-status').textContent).toBe('The trials folder cannot be read')
    await click('lab-kind-replay')
    expect(screen.getByTestId('lab-past-status').textContent).toBe('The runs folder cannot be read')
  })

  it('a trial just started is in the list, its line follows it, and the setup stays as typed', async () => {
    let state: 'running' | 'done' = 'running'
    const line = (): TrialLine => ({
      trialId: TRIAL,
      name: 'add a --version flag',
      createdAt: 1,
      state,
      workflows: trialView().workflows,
      tasks: 1,
      repeats: 2,
      attempts: 4,
      ended: state === 'done' ? 4 : 2,
    })
    mock.on('lab.list', () => (mock.callsOf('lab.start').length > 0 ? [line()] : []))
    const page = (query: Record<string, string>): React.JSX.Element => (
      <Providers>
        <LabPage query={query} />
      </Providers>
    )
    const { rerender } = render(page({ workflows: 'builtin,plain' }))
    await settle()
    await settle()
    fireEvent.change(screen.getByTestId('lab-folder'), { target: { value: FOLDER } })
    fireEvent.change(screen.getByTestId('lab-task'), { target: { value: 'add a --version flag' } })
    await settle(400)
    await settle()
    expect(screen.queryByTestId(`lab-trial-${TRIAL}`)).toBeNull()
    await click('lab-start')
    rerender(page({ trial: TRIAL }))
    await settle()
    await settle()
    const item = screen.getByTestId(`lab-trial-${TRIAL}`)
    const running = item.textContent
    state = 'done'
    await settle(10_000)
    expect(screen.getByTestId(`lab-trial-${TRIAL}`).textContent).not.toBe(running)
    // Nothing runs any more: the list is left alone.
    const reads = mock.callsOf('lab.list').length
    await settle(30_000)
    expect(mock.callsOf('lab.list')).toHaveLength(reads)
    // Back to the setup: the link's workflows and what was typed are still there.
    rerender(page({}))
    await settle()
    expect(checked('lab-wf-builtin')).toBe(true)
    expect(checked('lab-wf-plain')).toBe(true)
    expect(screen.getByTestId<HTMLTextAreaElement>('lab-task').value).toBe('add a --version flag')
  })

  it('no trials yet says so', async () => {
    await mount()
    expect(screen.getByTestId('lab-no-trials').textContent).toBe(NO_TRIALS)
  })
})

describe('a trial’s results', () => {
  it('per workflow: mean and spread, paired wins; rounds hide names until the pick', async () => {
    await mount({ trial: TRIAL })
    expect(mock.callsOf('lab.get')).toEqual([{ trialId: TRIAL }])
    expect(screen.getByTestId('lab-cell-plain-checks').textContent).toBe('100%')
    expect(screen.getByTestId('lab-cell-builtin-attempts').textContent).toBe('1 of 2')
    expect(screen.getByTestId('lab-cell-plain-wins').textContent).toBe('1 won, 0 lost, 0 tied')
    expect(screen.getByTestId('lab-row-plain').getAttribute('data-enough')).toBe('false')
    expect(screen.getByTestId('lab-pair-builtin-plain').textContent).toBe(
      'Built-in against Plain close: 0 to 1, 0 tied',
    )

    // The first round has ended: names are hidden until a pick, and what each said is there to judge.
    const a2 = screen.getByTestId('lab-attempt-a2')
    expect(a2.textContent).toContain(HIDDEN_NAME)
    expect(a2.textContent).toContain('Your page now has a version number.')
    expect(a2.textContent).not.toContain('Run #12')
    // The second round is still going: no pick yet.
    expect(screen.getByTestId('lab-pick-a3')).toHaveProperty('disabled', true)

    await click('lab-pick-a2')
    expect(mock.callsOf('lab.pick')).toEqual([{ trialId: TRIAL, task: 0, repeat: 1, attemptId: 'a2' }])
    const after = screen.getByTestId('lab-attempt-a2')
    expect(after.getAttribute('data-picked')).toBe('true')
    expect(after.textContent).toContain('Plain close')
    expect(after.textContent).toContain('Run #12')
  })

  it('"Use by default" for a workflow, for every project or this one, and the Built-in one click away', async () => {
    await mount({ trial: TRIAL })
    await click('lab-default-plain')
    expect(mock.callsOf('lab.setDefaultFromTrial')).toEqual([
      { trialId: TRIAL, workflow: 'plain', scope: 'user' },
    ])
    fireEvent.click(screen.getByTestId('lab-default-project'))
    await settle()
    await click('lab-use-builtin')
    expect(mock.callsOf('lab.setDefaultFromTrial').at(-1)).toEqual({
      trialId: TRIAL,
      workflow: 'builtin',
      scope: 'project',
    })
  })

  it('a running trial can be stopped, and is read again while it runs', async () => {
    await mount({ trial: TRIAL })
    expect(screen.getByTestId('lab-trial-state').textContent).toContain('Running: 2 of 4 attempts ended')
    await settle(4000)
    expect(mock.callsOf('lab.get').length).toBeGreaterThanOrEqual(2)
    await click('lab-stop')
    expect(mock.callsOf('lab.stop')).toEqual([{ trialId: TRIAL }])
    expect(screen.getByTestId('lab-trial-state').textContent).toContain('Stopped: You stopped the trial.')
    expect(screen.getByTestId('lab-stop')).toHaveProperty('disabled', true)
  })
})
