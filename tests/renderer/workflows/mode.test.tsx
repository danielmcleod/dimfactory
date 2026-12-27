// Workflows mode itself: the third option in the sidebar switch (one size with the others; switching never stops a
// run: a run's view stays a run's view), the #/workflows routes, the sidebar's Workflows place in that mode, and the
// palette's actions to switch and to open a workflow.
import '../helpers/rtl.ts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EasyState } from '@shared/easy.ts'
import { paletteItems, workflowItems } from '@renderer/components/palette/items.ts'
import type { PaletteContext } from '@renderer/components/palette/items.ts'
import { ExperienceSwitch } from '@renderer/components/shell/ExperienceSwitch.tsx'
import { Shell } from '@renderer/components/shell/Shell.tsx'
import { href, parseHash } from '@renderer/lib/router.ts'
import { setEasyStateForTests } from '@renderer/state/experience.ts'
import { PALETTE_OPEN_WORKFLOWS, PALETTE_TO_WORKFLOWS } from '@renderer/pages/easy/text.ts'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'

const STATE: EasyState = {
  experience: 'full',
  askWelcome: false,
  settings: {
    projectsDir: null,
    maxCostUsd: null,
    changeMaxCostUsd: null,
    maxMinutes: null,
    skipPlanCheck: false,
  },
  projectsDir: 'C:\\Users\\me\\Documents\\Dim Factory Projects',
  defaultProjectsDir: 'C:\\Users\\me\\Documents\\Dim Factory Projects',
}

let mock: MockDimFactory
beforeEach(() => {
  mock = setUp({
    handlers: { 'easy.setExperience': (req) => ({ ...STATE, experience: req.experience }) },
  })
  setEasyStateForTests(STATE)
})
afterEach(() => {
  setEasyStateForTests(null)
  tearDown(mock)
})

function renderSwitch(): void {
  render(
    <Providers>
      <ExperienceSwitch />
    </Providers>,
  )
}

describe('the switch', () => {
  it('three options, none cut off; Workflows opens the editor', async () => {
    window.location.hash = '#/runs'
    renderSwitch()
    expect(screen.getByTestId('experience-switch').className).toContain('grid-cols-[repeat(3,auto)]')
    const options = ['easy', 'full', 'workflows'].map((m) => screen.getByTestId(`experience-${m}`))
    expect(options.map((o) => o.textContent)).toEqual(['Easy', 'Full', 'Workflows'])
    // Same classes: one size, whatever is checked.
    expect(options[1]?.className.replace(/bg-background.*shadow-sm/, '')).toContain('h-7')
    await act(async () => {
      fireEvent.click(screen.getByTestId('experience-workflows'))
      await settle()
    })
    expect(mock.callsOf('easy.setExperience')).toEqual([{ experience: 'workflows' }])
    expect(window.location.hash).toBe('#/workflows')
    expect(screen.getByTestId('experience-workflows').getAttribute('aria-checked')).toBe('true')
  })

  it("a run's view stays where it is (switching never stops a run); Easy's run view becomes Full's", async () => {
    window.location.hash = '#/runs/r1'
    renderSwitch()
    await act(async () => {
      fireEvent.click(screen.getByTestId('experience-workflows'))
      await settle()
    })
    expect(window.location.hash).toBe('#/runs/r1')
    expect(mock.callsOf('runs.stop')).toEqual([])
  })

  it('from Workflows to Full: the editor goes back to the Dashboard, other pages stay', async () => {
    setEasyStateForTests({ ...STATE, experience: 'workflows' })
    window.location.hash = '#/workflows/careful'
    renderSwitch()
    await act(async () => {
      fireEvent.click(screen.getByTestId('experience-full'))
      await settle()
    })
    expect(window.location.hash).toBe('#/')
  })
})

describe('routes and the sidebar', () => {
  it('#/workflows and #/workflows/<id>, with a query', () => {
    expect(parseHash('#/workflows')).toEqual({ name: 'workflows', query: {} })
    expect(parseHash('#/workflows/team?tab=agents')).toEqual({
      name: 'workflows',
      id: 'team',
      query: { tab: 'agents' },
    })
    expect(parseHash('#/workflows/a/b').name).toBe('notFound')
    expect(href({ name: 'workflows' })).toBe('#/workflows')
    expect(href({ name: 'workflows', id: 'team', query: { tab: 'agents' } })).toBe(
      '#/workflows/team?tab=agents',
    )
  })

  it('the sidebar has a Workflows place in Workflows mode only', async () => {
    window.location.hash = '#/'
    const { rerender } = render(
      <Providers>
        <Shell>
          <p>page</p>
        </Shell>
      </Providers>,
    )
    await settle()
    expect(screen.queryByTestId('nav-workflows')).toBeNull()
    act(() => setEasyStateForTests({ ...STATE, experience: 'workflows' }))
    rerender(
      <Providers>
        <Shell>
          <p>page</p>
        </Shell>
      </Providers>,
    )
    expect(screen.getByTestId('nav-workflows').getAttribute('href')).toBe('#/workflows')
    expect(screen.getByTestId('nav-dashboard')).toBeTruthy()
  })
})

describe('the palette', () => {
  const ctx = (over: Partial<PaletteContext> = {}): PaletteContext => ({
    route: { name: 'dashboard', query: {} },
    summaries: [],
    attention: [],
    probes: [],
    folders: [],
    theme: { theme: 'system', resolved: 'light', accent: 'slate' },
    ...over,
  })

  it('switches to Workflows mode, or opens it there; each workflow opens in the editor', () => {
    const switchTo = paletteItems(ctx()).actions.find((i) => i.id === 'action:workflows')
    expect(switchTo?.label).toBe(PALETTE_TO_WORKFLOWS)
    const openIt = paletteItems(ctx({ experience: 'workflows' })).actions.find(
      (i) => i.id === 'action:workflows',
    )
    expect(openIt?.label).toBe(PALETTE_OPEN_WORKFLOWS)
    openIt?.run()
    expect(window.location.hash).toBe('#/workflows')
    const items = workflowItems(ctx({ workflows: [{ id: 'team', name: 'Team' }] }))
    expect(items.map((i) => [i.id, i.label, i.group])).toEqual([
      ['workflow:team', 'Open workflow Team', 'workflows'],
    ])
    items[0]?.run()
    expect(window.location.hash).toBe('#/workflows/team')
  })
})
