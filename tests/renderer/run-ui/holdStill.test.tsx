// Nothing moves on its own (UI standards): a page pulled up by a shrink stays there when it grows again, and a card
// keeps its text while a newer version of it is read.
import '../helpers/rtl.ts'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearOutputCache, useRunOutput } from '@renderer/components/run/outputs.ts'
import { holdAfterShrink } from '@renderer/components/shell/mainScroll.ts'
import { installMockDimFactory, mockError } from '../helpers/mockDimFactory.ts'

describe('holdAfterShrink', () => {
  /** A scroller 500 px high; every write of its position is noted. */
  function scroller(height: number, top: number) {
    const el = document.createElement('main')
    const s = { height, top, writes: [] as number[] }
    Object.defineProperties(el, {
      clientHeight: { get: () => 500 },
      scrollHeight: { get: () => s.height },
      scrollTop: {
        get: () => s.top,
        set: (v: number) => {
          s.writes.push(v)
          s.top = v
        },
      },
    })
    const scrolled = (to: number): void => {
      s.top = to
      el.dispatchEvent(new Event('scroll'))
    }
    return { el, s, scrolled }
  }

  it('makes a scroll of no distance once a shrink pulled the page up', () => {
    const { el, s, scrolled } = scroller(1100, 600)
    const off = holdAfterShrink(el)
    s.height = 940
    scrolled(440)
    expect(s.writes).toEqual([439, 440])
    expect(s.top).toBe(440)
    // It shrank and grew by a card above between two scroll events: the part still owed is dropped too.
    s.height = 1650
    scrolled(1149.2)
    expect(s.writes).toEqual([439, 440, 1148.2, 1149.2])
    off()
    s.height = 800
    scrolled(300)
    expect(s.writes).toHaveLength(4)
  })

  it('holds it too when the height is the one it was: a panel opened, scrolled to and closed at once', () => {
    const { el, s, scrolled } = scroller(1100, 0)
    holdAfterShrink(el)
    scrolled(100)
    scrolled(600)
    expect(s.writes).toEqual([599, 600])
    // The event those writes make is not answered with more.
    scrolled(600)
    expect(s.writes).toHaveLength(2)
    // Another scroll that ends at the same place is.
    scrolled(600)
    expect(s.writes).toEqual([599, 600, 599, 600])
  })

  it("leaves the user's scrolling above the end alone, and a page that no longer scrolls", () => {
    const { el, s, scrolled } = scroller(1100, 0)
    holdAfterShrink(el)
    for (const to of [200, 450, 100, 598]) scrolled(to)
    // Grown while the user is above its end, then too short to scroll.
    s.height = 1500
    scrolled(610)
    s.height = 400
    scrolled(0)
    expect(s.writes).toEqual([])
  })
})

describe('useRunOutput while a newer version is read', () => {
  let answers: ((text: string | null) => void)[] = []
  beforeEach(() => {
    clearOutputCache()
    answers = []
    installMockDimFactory({
      handlers: {
        'runs.output': () =>
          new Promise((resolve, reject) => {
            answers.push((text) => {
              if (text === null) reject(mockError('NOT_FOUND'))
              else resolve({ text, mtime: 0, version: 1 })
            })
          }),
      },
    })
  })
  afterEach(() => clearOutputCache())

  function Out({ v, on = true, file = 'findings' }: { v: string; on?: boolean; file?: 'findings' | 'plan' }) {
    const o = useRunOutput('r1', file, v, on)
    return <p data-testid="out">{o.status === 'ready' ? o.output.text : o.status}</p>
  }
  const text = (): string | null => screen.getByTestId('out').textContent

  it('keeps the last answer until the new one is in, and never one from before it was turned off', async () => {
    const { rerender } = render(<Out v="1" />)
    expect(text()).toBe('loading')
    answers[0]?.(null)
    await screen.findByText('missing')
    rerender(<Out v="2" />)
    expect(text()).toBe('missing')
    answers[1]?.('one')
    await screen.findByText('one')
    rerender(<Out v="3" />)
    expect(text()).toBe('one')
    answers[2]?.('two')
    await screen.findByText('two')
    // Another file is another output.
    rerender(<Out v="3" file="plan" />)
    expect(text()).toBe('loading')
    answers[3]?.('plan')
    await screen.findByText('plan')
    rerender(<Out v="4" file="plan" on={false} />)
    expect(text()).toBe('missing')
    rerender(<Out v="4" file="plan" />)
    expect(text()).toBe('loading')
  })
})
