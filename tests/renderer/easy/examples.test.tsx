// The "Need an idea?" cards on Easy's home, on the mock bridge: their ideas come from core (easy.ideas), never from the
// app. Every visit takes fresh ideas; a card core has none for yet waits at its full size, disabled, while the line
// under the heading says ideas are being written, and fills in when they arrive; a failure says why with Try again;
// clicking a card puts its idea in the box and starts nothing; Show other ideas takes a fresh set.
import '../helpers/rtl.ts'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EASY_IDEA_CARDS } from '@shared/easy.ts'
import type { EasyIdeaCard, EasyIdeasRequest, EasyIdeasView, EasyState } from '@shared/easy.ts'
import { resetBridgeForTests } from '@renderer/ipc/bridge.ts'
import { setEasyStateForTests } from '@renderer/state/experience.ts'
import { EasyHomePage } from '@renderer/pages/easy/EasyHome.tsx'
import { resetDraftForTests } from '@renderer/pages/easy/draft.ts'
import {
  EXAMPLES_OTHER,
  EXAMPLE_CARDS,
  IDEAS_ASK_FAILED,
  IDEAS_RETRY,
  IDEAS_WRITING,
  ideasWriterText,
} from '@renderer/pages/easy/text.ts'
import { FALLBACK_IDEAS } from '@renderer/pages/easy/fallback-ideas.ts'
import { IDEAS_BY_CARD } from '../../integration/easy/ideas-fixture.ts'
import { MockIpcError, mockIdeas } from '../helpers/mockDimFactory.ts'
import type { MockDimFactory, MockHandlers } from '../helpers/mockDimFactory.ts'
import { Providers, settle, setUp, tearDown } from '../dashboard/setup.tsx'

const STATE: EasyState = {
  experience: 'easy',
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

function start(handlers: MockHandlers = {}): void {
  mock = setUp({ handlers: { 'easy.state': () => STATE, 'easy.projects': () => [], ...handlers } })
}

beforeEach(() => {
  resetBridgeForTests()
  resetDraftForTests()
  setEasyStateForTests(STATE)
})

afterEach(() => {
  setEasyStateForTests(null)
  tearDown(mock)
})

async function visit(): Promise<() => void> {
  const { unmount } = render(
    <Providers>
      <EasyHomePage />
    </Providers>,
  )
  await settle()
  return unmount
}

const card = (id: EasyIdeaCard): HTMLButtonElement =>
  screen.getByTestId<HTMLButtonElement>(`easy-example-${id}`)
const line = (): HTMLElement => screen.getByTestId('easy-ideas-line')

/** The idea each card shows, by card (undefined: none). */
function onScreen(): Partial<Record<EasyIdeaCard, string>> {
  return Object.fromEntries(
    EASY_IDEA_CARDS.map((c) => [
      c,
      within(card(c)).queryByTestId('easy-gallery-idea')?.textContent ?? undefined,
    ]),
  )
}

/** A handler that answers each call with the next view given (the last one again after that). */
function answers(
  ...views: ((req: EasyIdeasRequest) => EasyIdeasView)[]
): (req: EasyIdeasRequest) => EasyIdeasView {
  let i = 0
  return (req) => (views[Math.min(i++, views.length - 1)] as (r: EasyIdeasRequest) => EasyIdeasView)(req)
}

const ready = mockIdeas()
const nothing = (status: EasyIdeasView['status'], reason?: string) => (): EasyIdeasView => ({
  ideas: [],
  status,
  ...(reason !== undefined ? { reason } : {}),
})

describe('the idea cards', () => {
  it('show the ideas core wrote, a fresh one on every visit, and who wrote them at what cost', async () => {
    start()
    let before: Partial<Record<EasyIdeaCard, string>> | null = null
    for (let n = 0; n < 3; n++) {
      const leave = await visit()
      const now = onScreen()
      for (const c of EASY_IDEA_CARDS) {
        expect(IDEAS_BY_CARD[c]).toContain(now[c])
        expect(card(c).disabled).toBe(false)
        expect(card(c).getAttribute('data-state')).toBe('ready')
        if (before !== null) expect(now[c], c).not.toBe(before[c])
      }
      expect(line().textContent).toBe(ideasWriterText('claude', 0.004))
      before = now
      leave()
    }
    // One ask per visit, for every card, never waiting.
    expect(mock.callsOf('easy.ideas')).toEqual([{}, {}, {}])
  })

  it('put the idea a card shows in the idea box, for every card, and start nothing', async () => {
    start()
    await visit()
    const shown = onScreen()
    const box = screen.getByTestId<HTMLTextAreaElement>('easy-idea')
    for (const c of EASY_IDEA_CARDS) {
      fireEvent.click(card(c))
      await settle()
      expect(box.value, c).toBe(shown[c])
    }
    expect(window.location.hash).toBe('')
    expect(mock.callsOf('easy.create')).toHaveLength(0)
  })

  it('wait at their full size while the ideas are written, then fill in without anything moving', async () => {
    let release: (() => void) | null = null
    const written = new Promise<void>((r) => {
      release = r
    })
    start({
      'easy.ideas': async (req) => {
        if (req.wait !== true) return nothing('loading')()
        await written
        return ready(req)
      },
    })
    await visit()
    for (const ex of EXAMPLE_CARDS) {
      const b = card(ex.card)
      expect(b.disabled).toBe(true)
      expect(b.getAttribute('data-state')).toBe('writing')
      expect(b.className).toContain('h-36')
      expect(within(b).getByTestId('easy-gallery-writing')).toBeTruthy()
      // The picture and the title are there already; only the idea waits.
      expect(b.textContent).toContain(ex.title)
    }
    expect(line().textContent).toBe(IDEAS_WRITING)
    expect(line().className).toContain('h-7')
    // Clicking a waiting card does nothing.
    fireEvent.click(card('app'))
    expect(screen.getByTestId<HTMLTextAreaElement>('easy-idea').value).toBe('')
    // The second ask waits for just the empty cards.
    expect(mock.callsOf('easy.ideas')).toEqual([{}, { cards: [...EASY_IDEA_CARDS], wait: true }])

    ;(release as unknown as () => void)()
    await settle()
    for (const c of EASY_IDEA_CARDS) {
      expect(card(c).disabled).toBe(false)
      expect(card(c).className).toContain('h-36')
      expect(onScreen()[c]).toBe(IDEAS_BY_CARD[c][0])
    }
    expect(line().textContent).toBe(ideasWriterText('claude', 0.004))
    expect(line().className).toContain('h-7')
  })

  it('left and opened again while ideas are written, share the ask still waiting (one set, not one per visit)', async () => {
    let release: (() => void) | null = null
    const written = new Promise<void>((r) => {
      release = r
    })
    start({
      'easy.ideas': async (req) => {
        if (req.wait !== true) return nothing('loading')()
        await written
        return ready(req)
      },
    })
    const leave = await visit()
    leave()
    await visit()
    // The second visit's first ask is its own (nothing was taken), but it waits on the first visit's ask.
    expect(mock.callsOf('easy.ideas')).toEqual([{}, { cards: [...EASY_IDEA_CARDS], wait: true }, {}])
    ;(release as unknown as () => void)()
    await settle()
    for (const c of EASY_IDEA_CARDS) expect(IDEAS_BY_CARD[c]).toContain(onScreen()[c])
  })

  it('a card core has no idea for yet waits on its own; the others are ready at once', async () => {
    start({
      'easy.ideas': answers(
        () => ({
          ideas: EASY_IDEA_CARDS.filter((c) => c !== 'research').map((c) => ({
            card: c,
            text: IDEAS_BY_CARD[c][0] ?? '',
          })),
          status: 'loading',
        }),
        (req) => ready(req),
      ),
    })
    await visit()
    expect(mock.callsOf('easy.ideas')).toEqual([{}, { cards: ['research'], wait: true }])
    for (const c of EASY_IDEA_CARDS) expect(card(c).disabled).toBe(false)
  })

  it('when writing failed, each empty card shows a written-in idea and the line says why, with Try again', async () => {
    const reason = 'New ideas need Claude or Codex signed in.'
    start({
      'easy.ideas': answers(nothing('loading'), nothing('failed', reason), (req) => ready(req)),
    })
    await visit()
    for (const c of EASY_IDEA_CARDS) {
      expect(card(c).disabled).toBe(false)
      expect(card(c).getAttribute('data-state')).toBe('fallback')
      expect(FALLBACK_IDEAS[c]).toContain(onScreen()[c])
      expect(card(c).className).toContain('h-36')
    }
    // A written-in idea goes into the box like any other.
    fireEvent.click(card('checklist'))
    expect(screen.getByTestId<HTMLTextAreaElement>('easy-idea').value).toBe(onScreen().checklist)
    expect(line().getAttribute('data-status')).toBe('failed')
    expect(within(line()).getByRole('status').textContent).toBe(reason)
    const retry = screen.getByTestId('easy-ideas-retry')
    expect(retry.textContent).toBe(IDEAS_RETRY)
    expect(line().className).toContain('h-7')

    fireEvent.click(retry)
    // At once: writing again (the reason goes).
    expect(line().getAttribute('data-status')).toBe('loading')
    await settle()
    expect(mock.callsOf('easy.ideas').at(-1)).toEqual({
      cards: [...EASY_IDEA_CARDS],
      retry: true,
      wait: true,
    })
    for (const c of EASY_IDEA_CARDS) {
      expect(card(c).getAttribute('data-state')).toBe('ready')
      expect(IDEAS_BY_CARD[c]).toContain(onScreen()[c])
    }
    expect(screen.queryByTestId('easy-ideas-retry')).toBeNull()
  })

  it('when asking core failed, the line says so with Try again', async () => {
    start({
      'easy.ideas': () => {
        throw new MockIpcError('INTERNAL', 'boom')
      },
    })
    await visit()
    expect(within(line()).getByRole('status').textContent).toBe(IDEAS_ASK_FAILED)
    expect(screen.getByTestId('easy-ideas-retry')).toBeTruthy()
    for (const c of EASY_IDEA_CARDS) expect(FALLBACK_IDEAS[c]).toContain(onScreen()[c])
  })

  it('Show other ideas takes a fresh set; a card with nothing new keeps its idea; the button and the box stay', async () => {
    let calls = 0
    start({
      'easy.ideas': (req) => {
        calls++
        const r = ready(req)
        // On the click, core has nothing new for the data card.
        return calls === 2 ? { ...r, ideas: r.ideas.filter((i) => i.card !== 'data') } : r
      },
    })
    await visit()
    const box = screen.getByTestId<HTMLTextAreaElement>('easy-idea')
    fireEvent.click(card('app'))
    const typed = box.value
    const other = screen.getByTestId('easy-examples-other')
    expect(other.textContent).toBe(EXAMPLES_OTHER)
    const before = onScreen()
    fireEvent.click(other)
    await settle()
    const after = onScreen()
    for (const c of EASY_IDEA_CARDS) {
      if (c === 'data') expect(after[c]).toBe(before[c])
      else expect(after[c], c).not.toBe(before[c])
    }
    expect(other.textContent).toBe(EXAMPLES_OTHER)
    expect(box.value).toBe(typed)
    expect(mock.callsOf('easy.ideas')).toEqual([{}, {}])
  })
})
