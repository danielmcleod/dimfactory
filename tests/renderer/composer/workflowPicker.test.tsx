// The Full composer's Workflow row: one line that shows the settings' default until another is picked; a pick goes
// with config.resolve, preflight.run, estimates.get, depth.decide and runs.start (picking the default again sends
// nothing); a Flow workflow says "Needs the Flow engine" and Run is off; a broken one says so too.
import '../helpers/rtl.ts'
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WorkflowsList } from '@shared/workflow.ts'
import { setLiveSupportForTests } from '@renderer/pages/dashboard/composer/useLiveChecks.ts'
import { upsertProbes } from '@renderer/state/actions.ts'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { mockError } from '../helpers/mockDimFactory.ts'
import { settle, setUp, tearDown } from '../dashboard/setup.tsx'
import { BROKEN, CAREFUL, FLOWING, workflowsList } from '../workflows/fixtures.tsx'
import { FOLDER, fakeResolve, mountComposer, probe, report, runEstimate } from './fixtures.tsx'

let mock: MockDimFactory
let list: WorkflowsList

beforeEach(() => {
  setLiveSupportForTests()
  list = workflowsList([CAREFUL, FLOWING, BROKEN])
  mock = setUp({
    handlers: {
      'config.resolve': fakeResolve(),
      'preflight.run': () => report(),
      'estimates.get': () => runEstimate(),
      'runs.start': () => ({ runId: 'r9', displayNo: 9 }),
      'depth.decide': () => ({ depth: 'full', source: 'auto', reasons: [] }) as never,
      'workflows.list': () => list,
    },
  })
  upsertProbes([probe('claude', 'ready')])
})
afterEach(() => tearDown(mock))

const el = (id: string): HTMLElement => screen.getByTestId(id)

async function ready(): Promise<void> {
  await mountComposer()
  await settle(500)
}

async function pick(id: string): Promise<void> {
  act(() => {
    fireEvent.keyDown(el('composer-workflow'), { key: 'Enter' })
  })
  await settle()
  act(() => {
    fireEvent.keyDown(el(`composer-workflow-option-${id}`), { key: 'Enter' })
  })
  await settle(500)
}

async function typeTask(): Promise<void> {
  fireEvent.change(el('composer-task'), { target: { value: 'add a --version flag' } })
  await settle(500)
}

describe('the Workflow row', () => {
  it("shows the settings' default and sends nothing until a pick", async () => {
    list = workflowsList([CAREFUL, FLOWING, BROKEN], { default: { id: 'careful', source: 'user' } })
    await ready()
    expect(el('composer-workflow-row').className).toContain('min-h-7')
    expect(el('composer-workflow').textContent).toBe('Careful (default)')
    expect(el('composer-workflow-note').textContent).toContain('Classic engine')
    expect(mock.callsOf('workflows.list')[0]).toEqual({ folder: FOLDER })
    expect(mock.callsOf('config.resolve').at(-1)?.workflow).toBeUndefined()
    act(() => {
      fireEvent.keyDown(el('composer-workflow'), { key: 'Enter' })
    })
    await settle()
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Built-in',
      'Careful (default)',
      'Flowing',
      'Broken (project)',
    ])
  })

  it('a pick goes with every check and with runs.start; the default picked again sends nothing', async () => {
    await ready()
    await typeTask()
    await pick('careful')
    expect(mock.callsOf('config.resolve').at(-1)?.workflow).toBe('careful')
    expect(mock.callsOf('preflight.run').at(-1)?.workflow).toBe('careful')
    expect(mock.callsOf('estimates.get').at(-1)?.workflow).toBe('careful')
    expect(mock.callsOf('depth.decide').at(-1)?.workflow).toBe('careful')
    await act(async () => {
      fireEvent.click(el('composer-run'))
      await settle()
    })
    expect(mock.callsOf('runs.start').at(-1)?.workflow).toBe('careful')
    // Back to the default (the Built-in here): nothing is sent.
    await typeTask()
    await pick('builtin')
    expect(mock.callsOf('config.resolve').at(-1)?.workflow).toBeUndefined()
    expect(mock.callsOf('preflight.run').at(-1)?.workflow).toBeUndefined()
  })

  it('a Flow workflow runs on the Flow engine; a broken one keeps Run off', async () => {
    await ready()
    await typeTask()
    await pick('flowing')
    expect(el('composer-workflow-note').textContent).toContain('Flow engine')
    expect((el('composer-run') as HTMLButtonElement).disabled).toBe(false)
    await pick('broken')
    expect(el('composer-workflow-note').textContent).toBe('Has a problem to fix first.')
    expect((el('composer-run') as HTMLButtonElement).disabled).toBe(true)
    await pick('careful')
    expect((el('composer-run') as HTMLButtonElement).disabled).toBe(false)
  })

  it('an older core without workflows: the row stays, disabled, and nothing is sent', async () => {
    mock.on('workflows.list', () => {
      throw mockError('UNSUPPORTED', 'workflows.list is not available')
    })
    await ready()
    expect(el('composer-workflow-row')).toBeTruthy()
    expect(
      el('composer-workflow').hasAttribute('disabled') ||
        el('composer-workflow').dataset['disabled'] !== undefined,
    ).toBe(true)
    expect(mock.callsOf('config.resolve').at(-1)?.workflow).toBeUndefined()
    expect((el('composer-run') as HTMLButtonElement).disabled).toBe(true)
  })
})
