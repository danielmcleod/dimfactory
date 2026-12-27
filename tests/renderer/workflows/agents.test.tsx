// The Agents tab: built-in agents are locked (Duplicate; the internal Re-checker cannot be duplicated), copies are
// edited (name, role, defaults, the prompt with its role's placeholders as chips that insert at the cursor), Save goes
// through agents.save and shows its refusal, and Delete copy asks first.
import '../helpers/rtl.ts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentView } from '@shared/workflow.ts'
import { agentOf } from '@renderer/pages/workflows/AgentsTab.tsx'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { mockError } from '../helpers/mockDimFactory.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'
import { Routed, TEAM_REVIEWER, agentDetail, agentsList, workflowsList } from './fixtures.tsx'

let mock: MockDimFactory
beforeEach(() => {
  mock = setUp({
    handlers: {
      'workflows.list': () => workflowsList(),
      'agents.list': () => agentsList(),
      'folders.recent': () => [],
      'agents.get': (req) => {
        const v = agentsList().agents.find((a) => a.agent.id === req.id) as AgentView
        return agentDetail(v)
      },
      'agents.save': (req) => agentDetail({ ...TEAM_REVIEWER, agent: req.agent }, req.prompt),
      'agents.duplicate': () => agentDetail(TEAM_REVIEWER),
      'agents.delete': () => undefined,
    },
  })
})
afterEach(() => tearDown(mock))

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

describe('the Agents tab', () => {
  it('lists your copies, then the built-in agents (locked); a built-in one offers Duplicate', async () => {
    await open('#/workflows?tab=agents&agent=reviewer')
    expect(screen.getByTestId('workflows-tab-agents').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('agent-item-team-reviewer').textContent).toContain('Review · Yours')
    expect(screen.getByTestId('agent-item-rechecker').textContent).toContain('Internal')
    const editor = screen.getByTestId('agent-editor')
    expect(editor.getAttribute('data-agent')).toBe('reviewer')
    expect(screen.getByTestId<HTMLTextAreaElement>('agent-prompt').readOnly).toBe(true)
    expect(screen.queryByTestId('agent-save')).toBeNull()
    await act(async () => {
      fireEvent.pointerDown(screen.getByTestId('agent-duplicate'), {
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      })
      await settle()
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-duplicate-user'))
      await settle()
    })
    expect(mock.callsOf('agents.duplicate')).toEqual([{ scope: 'user', id: 'reviewer' }])
    expect(window.location.hash).toBe('#/workflows?tab=agents&agent=team-reviewer')
  })

  it('the Re-checker cannot be duplicated', async () => {
    await open('#/workflows?tab=agents&agent=rechecker')
    expect(screen.getByTestId<HTMLButtonElement>('agent-duplicate').disabled).toBe(true)
  })

  it('a copy: a chip inserts its placeholder at the cursor; Save sends the agent and the prompt', async () => {
    await open('#/workflows?tab=agents&agent=team-reviewer')
    const box = screen.getByTestId<HTMLTextAreaElement>('agent-prompt')
    expect(box.getAttribute('data-scroll-region')).toBe('agent-prompt')
    expect(box.value).toBe('Review {{task}} carefully.\n')
    act(() => {
      box.focus()
      box.setSelectionRange(7, 7)
    })
    act(() => {
      fireEvent.click(screen.getByTestId('prompt-chip-diff'))
    })
    await settle()
    expect(box.value).toBe('Review {{diff}}{{task}} carefully.\n')
    expect(screen.getByTestId('agent-save-status').textContent).toBe('Unsaved changes')
    const name = screen.getByTestId<HTMLInputElement>('agent-name')
    fireEvent.change(name, { target: { value: 'Strict reviewer' } })
    fireEvent.blur(name)
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-save'))
      await settle()
    })
    expect(mock.callsOf('agents.save')).toEqual([
      {
        scope: 'user',
        agent: { ...TEAM_REVIEWER.agent, name: 'Strict reviewer' },
        prompt: 'Review {{diff}}{{task}} carefully.\n',
      },
    ])
    expect(screen.getByTestId('agent-save-status').textContent).toBe('Saved')
  })

  it('what is typed while a save is on its way stays, still to be saved', async () => {
    let answer: () => void = () => undefined
    mock.on(
      'agents.save',
      (req) =>
        new Promise((resolve) => {
          answer = () => resolve(agentDetail({ ...TEAM_REVIEWER, agent: req.agent }, req.prompt))
        }),
    )
    await open('#/workflows?tab=agents&agent=team-reviewer')
    const box = (): HTMLTextAreaElement => screen.getByTestId<HTMLTextAreaElement>('agent-prompt')
    fireEvent.change(box(), { target: { value: 'First {{task}}' } })
    await settle()
    fireEvent.click(screen.getByTestId('agent-save'))
    await settle()
    fireEvent.change(box(), { target: { value: 'First {{task}}, then more' } })
    await act(async () => {
      answer()
      await settle()
    })
    expect(mock.callsOf('agents.save')).toMatchObject([{ prompt: 'First {{task}}' }])
    expect(box().value).toBe('First {{task}}, then more')
    expect(screen.getByTestId('agent-save-status').textContent).toBe('Unsaved changes')
  })

  it("Save shows agents.save's refusal under the prompt", async () => {
    mock.on('agents.save', () => {
      throw mockError('VALIDATION', 'Unknown placeholder {{nope}} on line 1')
    })
    await open('#/workflows?tab=agents&agent=team-reviewer')
    fireEvent.change(screen.getByTestId('agent-prompt'), { target: { value: 'Hi {{nope}}' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-save'))
      await settle()
    })
    expect(screen.getByTestId('agent-save-status').textContent).toBe('Unknown placeholder {{nope}} on line 1')
  })

  it('Delete copy asks first', async () => {
    await open('#/workflows?tab=agents&agent=team-reviewer')
    fireEvent.click(screen.getByTestId('agent-delete'))
    expect(screen.getByTestId('agent-delete-confirm').textContent).toContain('cannot be undone')
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-delete-yes'))
      await settle()
    })
    expect(mock.callsOf('agents.delete')).toEqual([{ scope: 'user', id: 'team-reviewer' }])
  })

  it('agentOf leaves empty values out', () => {
    const a = agentOf(TEAM_REVIEWER.agent, {
      name: ' X ',
      description: ' ',
      role: 'critic',
      defaults: { vendor: 'codex', model: undefined },
      prompt: '',
    })
    expect(a).toEqual({
      id: 'team-reviewer',
      version: 1,
      name: 'X',
      role: 'critic',
      basedOn: 'reviewer',
      promptTemplate: 'agent-team-reviewer',
      defaults: { vendor: 'codex' },
    })
  })
})
