// The Scoreboard's grouping by workflow: by builder first as before, then a row per workflow (matches and Workflow Lab
// attempts together), "not enough to tell" under five, a link to the Lab, and still no button on the board.
import '../helpers/rtl.ts'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Scoreboard as Board, WorkflowScoreRow } from '@shared/scoreboard.ts'
import {
  BY_WORKFLOW,
  NOT_ENOUGH,
  Scoreboard,
  WORKFLOWS_EMPTY,
  workflowPickedText,
} from '@renderer/pages/plops/Scoreboard.tsx'
import { formatDuration } from '@renderer/lib/format.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'

const row = (over: Partial<WorkflowScoreRow> = {}): WorkflowScoreRow => ({
  workflow: 'plain',
  name: 'Plain close',
  matches: 2,
  attempts: 4,
  judged: 3,
  picked: 2,
  checksPassed: 9,
  checksTotal: 10,
  typicalCostUsd: 0.5,
  typicalMs: 60_000,
  typicalRunMs: 600_000,
  enough: true,
  ...over,
})

let mock: MockDimFactory
let board: Board

beforeEach(() => {
  board = {
    rows: [],
    suggestions: [],
    matches: [],
    workflows: [
      row(),
      row({
        workflow: null,
        name: 'Not named (the default)',
        matches: 1,
        attempts: 0,
        typicalRunMs: null,
        enough: false,
      }),
    ],
  }
  mock = setUp({ handlers: { 'matches.scoreboard': () => board } })
})
afterEach(() => tearDown(mock))

async function mount(): Promise<void> {
  render(
    <Providers>
      <Scoreboard />
    </Providers>,
  )
  await settle()
  await settle()
}

describe('the Scoreboard by workflow', () => {
  it('shows by builder first, then a row per workflow on the switch', async () => {
    await mount()
    expect(screen.getByTestId('scoreboard-by-builder')).toHaveProperty('checked', true)
    expect(screen.queryByTestId('scoreboard-workflows')).toBeNull()
    fireEvent.click(screen.getByText(BY_WORKFLOW))
    await settle()
    const rows = screen
      .getAllByTestId('scoreboard-workflow-row')
      .map((r) => [...r.querySelectorAll('td')].map((td) => td.textContent))
    expect(rows[0]).toEqual([
      'Plain close',
      '2',
      '4',
      '2 of 3',
      '9 of 10',
      '$0.50',
      formatDuration(60_000),
      formatDuration(600_000),
    ])
    expect(rows[1]?.[7]).toBe('Not timed')
    expect(rows[1]?.[3]).toBe(`${NOT_ENOUGH} (1 of 5)`)
    expect(screen.getByTestId('scoreboard-lab-link').getAttribute('href')).toBe('#/lab')
    // Nothing on the board is a button: the grouping is a pair of radios.
    expect(screen.getByTestId('plops-scoreboard').querySelectorAll('button')).toHaveLength(0)
    // One read: switching groups asks nothing more.
    expect(mock.callsOf('matches.scoreboard')).toHaveLength(1)
  })

  it('says so when no match or attempt has ended', async () => {
    board = { rows: [], suggestions: [], matches: [] }
    await mount()
    fireEvent.click(screen.getByTestId('scoreboard-by-workflow'))
    await settle()
    expect(screen.getByTestId('scoreboard-workflows-empty').textContent).toBe(WORKFLOWS_EMPTY)
  })

  it('a row’s picks: too few plays to tell, none yet, or the share', () => {
    expect(workflowPickedText(row({ enough: false, matches: 1, attempts: 2 }))).toBe(`${NOT_ENOUGH} (3 of 5)`)
    expect(workflowPickedText(row({ judged: 0 }))).toBe('No picks yet')
    expect(workflowPickedText(row())).toBe('2 of 3')
  })
})
