// Workflows mode's page: the library (Built-in first and locked, then the copies with their engine chips and
// problems), its actions (Duplicate to edit, Duplicate, Rename, Use by default with Flow and broken workflows refused,
// Switch back to Built-in, Export, Import, Trial, Delete copy), and the editor: selecting a node, editing it in the
// inspector, core's live check (debounced) on the nodes and in the list with the engine and its reasons, adding a
// node, Save and Discard, and the unsaved-changes guard.
import '../helpers/rtl.ts'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Workflow, WorkflowCheck } from '@shared/workflow.ts'
import { VALIDATE_DEBOUNCE_MS } from '@renderer/pages/workflows/data.ts'
import { resetDraftsForTests } from '@renderer/pages/workflows/model.ts'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { mockError } from '../helpers/mockDimFactory.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'
import {
  BROKEN,
  BROKEN_ISSUE,
  CAREFUL,
  FLOWING,
  Routed,
  agentsList,
  view,
  workflowsList,
} from './fixtures.tsx'

let mock: MockDimFactory
let checkFor: (wf: Workflow) => WorkflowCheck

beforeEach(() => {
  resetDraftsForTests()
  checkFor = () => ({ issues: [], engine: 'classic', reasons: [] })
  mock = setUp({
    handlers: {
      'workflows.list': () => workflowsList(),
      'agents.list': () => agentsList(),
      'folders.recent': () => [],
      'workflows.validate': (req) => checkFor(req.workflow as Workflow),
      'workflows.duplicate': (req) =>
        view({ ...CAREFUL.workflow, id: req.newId ?? 'my-workflow', name: 'Built-in copy' }),
      'workflows.save': (req) => view(req.workflow, { sha256: 'b'.repeat(64) }),
      'workflows.rename': (req) => view({ ...CAREFUL.workflow, name: req.name }),
      'workflows.delete': () => undefined,
      'workflows.setDefault': (req) =>
        req.id === null ? { id: 'builtin', source: 'none' } : { id: req.id, source: req.scope },
    },
  })
})
afterEach(() => {
  tearDown(mock)
  resetDraftsForTests()
})

async function open(hash: string): Promise<void> {
  window.location.hash = hash
  render(
    <Providers>
      <Routed />
    </Providers>,
  )
  await settle()
  await settle()
}

async function menuPick(trigger: HTMLElement, item: string): Promise<void> {
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    await settle()
  })
  await act(async () => {
    fireEvent.click(screen.getByTestId(item))
    await settle()
  })
}

/** A hash change from outside (a link elsewhere), inside act so the page follows it at once. */
async function go(hash: string): Promise<void> {
  await act(async () => {
    window.location.hash = hash
    // happy-dom tells hashchange on a timer of its own: say it now, as the browser would.
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await settle()
  })
  await settle()
}

const node = (id: string): HTMLElement => screen.getByTestId(`workflow-node-${id}`)

async function select(id: string): Promise<void> {
  await act(async () => {
    fireEvent.click(node(id))
    await settle()
  })
}

describe('the library', () => {
  it('lists the Built-in first (locked, Duplicate to edit), then the copies with engine chips and problems', async () => {
    mock.on('workflows.list', () =>
      workflowsList(undefined, {
        issues: [{ file: 'C:\\home\\workflows\\bad.json', message: 'Not valid JSON' }],
      }),
    )
    await open('#/workflows')
    const library = screen.getByTestId('workflow-library')
    const items = within(library)
      .getAllByRole('link')
      .map((a) => a.getAttribute('data-testid'))
    expect(items).toEqual([
      'workflow-item-builtin',
      'workflow-item-careful',
      'workflow-item-flowing',
      'workflow-item-broken',
    ])
    expect(screen.getByTestId('workflow-item-builtin').textContent).toContain('Duplicate to edit')
    expect(screen.getByTestId('workflow-engine-careful').textContent).toBe('Classic')
    expect(screen.getByTestId('workflow-engine-flowing').textContent).toBe('Flow')
    expect(screen.getByTestId('workflow-problems-broken').textContent).toBe('1 problem')
    expect(screen.getByTestId('workflow-item-broken').textContent).toContain('Project')
    expect(screen.getByTestId('workflow-file-issues').textContent).toContain('bad.json: Not valid JSON')
    expect(screen.getByTestId('workflow-default').textContent).toBe('Runs use Built-in.')
    expect(screen.getByTestId<HTMLButtonElement>('workflow-switch-back').disabled).toBe(true)
    // The Built-in is open and locked: no palette, no Save; Duplicate to edit instead.
    expect(screen.getByTestId('workflow-editor').getAttribute('data-workflow')).toBe('builtin')
    expect(screen.queryByTestId('workflow-palette')).toBeNull()
    expect(screen.queryByTestId('workflow-save')).toBeNull()
    expect(screen.getByTestId('workflow-canvas').getAttribute('data-readonly')).toBe('true')
    expect(screen.getByTestId('workflow-engine').textContent).toContain('Classic')
  })

  it('Duplicate to edit makes a copy in your files and opens it', async () => {
    await open('#/workflows')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-duplicate-to-edit'))
      await settle()
    })
    expect(mock.callsOf('workflows.duplicate')).toEqual([{ scope: 'user', id: 'builtin' }])
    expect(window.location.hash).toBe('#/workflows/my-workflow')
  })

  it('Duplicate to this project needs a project folder', async () => {
    await open('#/workflows/careful')
    await act(async () => {
      fireEvent.pointerDown(screen.getByTestId('workflow-duplicate'), {
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      })
      await settle()
    })
    const project = screen.getByTestId('workflow-duplicate-project')
    expect(project.getAttribute('data-disabled')).not.toBeNull()
    expect(project.textContent).toContain('Choose a project folder first')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-duplicate-user'))
      await settle()
    })
    expect(mock.callsOf('workflows.duplicate')).toEqual([{ scope: 'user', id: 'careful' }])
  })

  it('Use by default: classic and Flow copies can be set; broken workflows are refused with the reason', async () => {
    await open('#/workflows/flowing')
    await act(async () => {
      fireEvent.pointerDown(screen.getByTestId('workflow-use-default'), {
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      })
      await settle()
    })
    const user = screen.getByTestId('workflow-use-default-user')
    expect(user.getAttribute('data-disabled')).toBeNull()
    expect(user.textContent).toBe('Your files (everywhere)')
    act(() => {
      fireEvent.keyDown(user, { key: 'Escape' })
    })
    await settle()

    await go('#/workflows/broken')
    await act(async () => {
      fireEvent.pointerDown(screen.getByTestId('workflow-use-default'), {
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      })
      await settle()
    })
    expect(screen.getByTestId('workflow-use-default-user').textContent).toContain(
      'Has a problem to fix first',
    )
    act(() => {
      fireEvent.keyDown(screen.getByTestId('workflow-use-default-user'), { key: 'Escape' })
    })
    await settle()

    await go('#/workflows/careful')
    await menuPick(screen.getByTestId('workflow-use-default'), 'workflow-use-default-user')
    expect(mock.callsOf('workflows.setDefault')).toEqual([{ scope: 'user', id: 'careful' }])
    expect(mock.callsOf('workflows.list').length).toBeGreaterThan(1)
  })

  it('Switch back to Built-in takes the default out where it is set', async () => {
    mock.on('workflows.list', () => workflowsList(undefined, { default: { id: 'careful', source: 'user' } }))
    await open('#/workflows/careful')
    expect(screen.getByTestId('workflow-default').textContent).toBe('Runs use Careful everywhere.')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-switch-back'))
      await settle()
    })
    expect(mock.callsOf('workflows.setDefault')).toEqual([{ scope: 'user', id: null }])
  })

  it('Rename, Delete copy (after a confirm), Export and Trial', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await open('#/workflows/careful')
    fireEvent.click(screen.getByTestId('workflow-rename'))
    const input = screen.getByTestId('workflow-rename-input')
    fireEvent.change(input, { target: { value: 'Very careful' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-rename-save'))
      await settle()
    })
    expect(mock.callsOf('workflows.rename')).toEqual([{ scope: 'user', id: 'careful', name: 'Very careful' }])

    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-export'))
      await settle()
    })
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(JSON.parse((writeText.mock.calls[0] as unknown as [string])[0])).toEqual(CAREFUL.workflow)

    fireEvent.click(screen.getByTestId('workflow-delete'))
    expect(screen.getByTestId('workflow-delete-confirm').textContent).toContain('This cannot be undone')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-delete-yes'))
      await settle()
    })
    expect(mock.callsOf('workflows.delete')).toEqual([{ scope: 'user', id: 'careful' }])
    expect(window.location.hash).toBe('#/workflows/builtin')

    await go('#/workflows/flowing')
    fireEvent.click(screen.getByTestId('workflow-trial'))
    await settle()
    expect(window.location.hash).toBe('#/lab?workflows=builtin%2Cflowing')
  })

  it('Rename keeps edits that are not saved yet', async () => {
    let current = CAREFUL
    mock.on('workflows.list', () => workflowsList([current]))
    mock.on('workflows.rename', (req) => {
      current = view({ ...CAREFUL.workflow, name: req.name }, { sha256: 'c'.repeat(64) })
      return current
    })
    await open('#/workflows/careful')
    await select('critic')
    fireEvent.click(screen.getByTestId('inspector-state-off'))
    await settle(VALIDATE_DEBOUNCE_MS)
    fireEvent.click(screen.getByTestId('workflow-rename'))
    fireEvent.change(screen.getByTestId('workflow-rename-input'), { target: { value: 'Very careful' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-rename-save'))
      await settle()
    })
    await settle(VALIDATE_DEBOUNCE_MS)
    expect(screen.getByTestId('workflow-save-status').textContent).toMatch(/^Unsaved changes/)
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-save'))
      await settle()
    })
    const saved = mock.callsOf('workflows.save').at(-1)?.workflow
    expect(saved?.name).toBe('Very careful')
    expect(saved?.nodes.find((n) => n.id === 'critic')).toMatchObject({ state: 'off' })
  })

  it('a project copy is written in the project: Delete copy names its folder', async () => {
    mock.on('folders.recent', () => [{ folder: 'C:\\work\\repo', exists: true, lastUsed: 1 }] as never)
    await open('#/workflows/broken')
    fireEvent.click(screen.getByTestId('workflow-delete'))
    expect(screen.getByTestId('workflow-delete-confirm').textContent).toContain('from this project')
  })

  it('Import: pasted text that is not a workflow is refused; a workflow is saved with a free id', async () => {
    await open('#/workflows')
    fireEvent.click(screen.getByTestId('workflow-import-open'))
    const box = screen.getByTestId('workflow-import-text')
    fireEvent.change(box, { target: { value: '{not json' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-import-save'))
      await settle()
    })
    expect(screen.getByTestId('workflow-import-error').textContent).toContain('This is not JSON')
    expect(mock.callsOf('workflows.save')).toEqual([])
    fireEvent.change(box, { target: { value: JSON.stringify(CAREFUL.workflow) } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-import-save'))
      await settle()
    })
    const saved = mock.callsOf('workflows.save')
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ scope: 'user', workflow: { id: 'careful-2', name: 'Careful' } })
    expect(window.location.hash).toBe('#/workflows/careful-2')
  })

  it('Import shows core’s refusal (a workflow with problems is not saved)', async () => {
    mock.on('workflows.save', () => {
      throw mockError('VALIDATION', 'The workflow "Careful" has a problem: Plan never reaches an End')
    })
    await open('#/workflows')
    fireEvent.click(screen.getByTestId('workflow-import-open'))
    fireEvent.change(screen.getByTestId('workflow-import-text'), {
      target: { value: JSON.stringify(CAREFUL.workflow) },
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-import-save'))
      await settle()
    })
    expect(screen.getByTestId('workflow-import-error').textContent).toContain('Plan never reaches an End')
  })
})

describe('the editor', () => {
  it('draws every node; a node selected opens its inspector; read-only for the Built-in', async () => {
    await open('#/workflows')
    for (const id of ['start', 'depth', 'plan', 'fix-loop', 'reviewers', 'end']) expect(node(id)).toBeTruthy()
    await select('plan')
    const inspector = screen.getByTestId('node-inspector')
    expect(inspector.getAttribute('data-node')).toBe('plan')
    expect(inspector.textContent).toContain('The built-in Plan step')
    expect(screen.getByTestId<HTMLButtonElement>('inspector-state-on').disabled).toBe(true)
  })

  it('an edit is checked by core a moment later; its problems show on the node and in the list; Save waits', async () => {
    checkFor = (wf) =>
      wf.nodes.find((n) => n.id === 'critic' && 'state' in n && n.state === 'off') !== undefined
        ? {
            issues: [{ nodeId: 'critic', message: 'Critic is lonely' }, { message: 'Something else' }],
            engine: 'classic',
            reasons: [],
          }
        : { issues: [], engine: 'classic', reasons: [] }
    await open('#/workflows/careful')
    await settle(VALIDATE_DEBOUNCE_MS)
    expect(screen.getByTestId('workflow-issues').textContent).toContain('No problems')
    const before = mock.callsOf('workflows.validate').length
    await select('critic')
    await act(async () => {
      fireEvent.click(screen.getByTestId('inspector-state-off'))
      await settle()
    })
    expect(screen.getByTestId('workflow-save-status').textContent).toBe('Unsaved changes')
    // Not yet: core is asked a moment after the last edit.
    expect(mock.callsOf('workflows.validate').length).toBe(before)
    expect(screen.getByTestId<HTMLButtonElement>('workflow-save').disabled).toBe(true)
    await settle(VALIDATE_DEBOUNCE_MS)
    const sent = mock.callsOf('workflows.validate').at(-1)
    expect(sent).toMatchObject({ scope: 'user' })
    expect((sent?.workflow as Workflow).nodes.find((n) => n.id === 'critic')).toMatchObject({ state: 'off' })
    expect(node('critic').getAttribute('data-issues')).toBe('1')
    expect(screen.getByTestId('workflow-issues').textContent).toContain('2 problems')
    expect(screen.getByTestId('workflow-issues').textContent).toContain('Critic is lonely')
    expect(screen.getByTestId('node-issues').textContent).toBe('Critic is lonely')
    expect(screen.getByTestId<HTMLButtonElement>('workflow-save').disabled).toBe(true)
    expect(screen.getByTestId('workflow-save-status').textContent).toBe(
      'Unsaved changes: fix the problems to save',
    )
    // Back on: no problems, Save saves the draft.
    await act(async () => {
      fireEvent.click(screen.getByTestId('inspector-state-on'))
      await settle(VALIDATE_DEBOUNCE_MS)
    })
    expect(screen.getByTestId('workflow-issues').textContent).toContain('No problems')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-save'))
      await settle()
    })
    const saved = mock.callsOf('workflows.save')
    expect(saved).toHaveLength(1)
    expect(saved[0]?.scope).toBe('user')
    expect(saved[0]?.workflow.nodes.find((n) => n.id === 'critic')).toMatchObject({ state: 'on' })
  })

  it('an edit made while a save is on its way is kept, still to be saved', async () => {
    let current = CAREFUL
    let answer: () => void = () => undefined
    mock.on('workflows.list', () => workflowsList([current]))
    mock.on(
      'workflows.save',
      (req) =>
        new Promise((resolve) => {
          answer = () => {
            current = view(req.workflow, { sha256: 'b'.repeat(64) })
            resolve(current)
          }
        }),
    )
    await open('#/workflows/careful')
    await select('critic')
    fireEvent.click(screen.getByTestId('inspector-state-off'))
    await settle(VALIDATE_DEBOUNCE_MS)
    fireEvent.click(screen.getByTestId('workflow-save'))
    await settle()
    expect(mock.callsOf('workflows.save')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('inspector-state-on'))
    await act(async () => {
      answer()
      await settle()
    })
    await settle(VALIDATE_DEBOUNCE_MS)
    expect(screen.getByTestId('workflow-save-status').textContent).toMatch(/^Unsaved changes/)
    await select('critic')
    expect(screen.getByTestId('inspector-state-on').getAttribute('aria-checked')).toBe('true')
  })

  it('a node added from the palette is selected; core says Flow and why', async () => {
    checkFor = (wf) =>
      wf.nodes.length > CAREFUL.workflow.nodes.length
        ? {
            issues: [],
            engine: 'flow',
            reasons: ["Custom gate node 'gate'"],
          }
        : { issues: [], engine: 'classic', reasons: [] }
    await open('#/workflows/careful')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-add-gate'))
      await settle(VALIDATE_DEBOUNCE_MS)
    })
    expect(node('gate')).toBeTruthy()
    expect(screen.getByTestId('node-inspector').getAttribute('data-node')).toBe('gate')
    expect(screen.getByTestId('workflow-engine').getAttribute('data-engine')).toBe('flow')
    expect(screen.getByTestId('workflow-engine-reasons').textContent).toContain("Custom gate node 'gate'")
    expect(screen.getByTestId('workflow-engine').textContent).toContain(
      'Flow engine: this workflow changes the shape',
    )
    // Discard puts the saved workflow back.
    act(() => {
      fireEvent.click(screen.getByTestId('workflow-discard'))
    })
    await settle(VALIDATE_DEBOUNCE_MS)
    expect(screen.queryByTestId('workflow-node-gate')).toBeNull()
    expect(screen.getByTestId('workflow-save-status').textContent).toBe('Saved')
  })

  it('a broken copy shows its problems from the list at once; an issue selects its node', async () => {
    checkFor = () => ({ issues: [BROKEN_ISSUE], engine: 'classic', reasons: [] })
    await open('#/workflows/broken')
    expect(screen.getByTestId('workflow-issues').textContent).toContain('Plan never reaches an End')
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-issue-0'))
      await settle()
    })
    expect(screen.getByTestId('node-inspector').getAttribute('data-node')).toBe('plan')
  })

  it('leaving with unsaved changes asks: Stay, Keep them for later (the draft is still there), Discard', async () => {
    await open('#/workflows/careful')
    await select('review')
    await act(async () => {
      fireEvent.click(screen.getByTestId('inspector-state-off'))
      await settle(VALIDATE_DEBOUNCE_MS)
    })
    // A library link is held, and asks.
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-item-flowing'))
      await settle()
    })
    expect(window.location.hash).toBe('#/workflows/careful')
    expect(screen.getByTestId('workflow-leave')).toBeTruthy()
    act(() => {
      fireEvent.click(screen.getByTestId('workflow-leave-stay'))
    })
    await settle()
    expect(window.location.hash).toBe('#/workflows/careful')
    // Keep them for later: away, and back to the same draft.
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-item-flowing'))
      await settle()
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-leave-keep'))
      await settle()
    })
    expect(window.location.hash).toBe('#/workflows/flowing')
    await go('#/workflows/careful')
    expect(screen.getByTestId('workflow-save-status').textContent).toBe('Unsaved changes')
    // Discard: away, and the draft is gone.
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-item-flowing'))
      await settle()
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('workflow-leave-discard'))
      await settle()
    })
    expect(window.location.hash).toBe('#/workflows/flowing')
    await go('#/workflows/careful')
    expect(screen.getByTestId('workflow-save-status').textContent).toBe('Saved')
  })

  it('a Flow copy shows the engine and its reasons from the list', async () => {
    await open('#/workflows/flowing')
    expect(screen.getByTestId('workflow-engine').getAttribute('data-engine')).toBe('flow')
    void FLOWING
    void BROKEN
  })
})
