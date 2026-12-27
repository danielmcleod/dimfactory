// The page stays where a shrink at its end left it, in the real browser (shell/mainScroll.ts holdAfterShrink). The
// browser's scroll anchoring would scroll it back down when it grows again, and how the scroll and the shrink fall into
// its frames differs by machine, so each way is made here.
import { expect, test } from './harness.ts'

test('a page pulled up by a shrink stays there when it grows', { tag: ['@cross-os'] }, async ({ e2e }) => {
  const page = await e2e.start()
  await expect(page.getByTestId('composer')).toBeVisible()
  const seen = await page.evaluate(async () => {
    const main = document.querySelector<HTMLElement>('[data-testid="main"]')
    if (main === null) throw new Error('no page scroller')
    const frames = (): Promise<unknown> =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    const block = (px: number): HTMLElement => {
      const d = document.createElement('div')
      d.style.cssText = `height:${px}px;flex:none`
      d.textContent = String(px)
      return d
    }
    let events = 0
    const count = (): void => void events++
    const out: { way: string; end: number; pulled: number; grown: number; idle: number }[] = []
    // 'one frame' twice: the second time the page is pulled to the very place it was held at before.
    for (const way of ['frames apart', 'one frame', 'one frame, again', 'one frame, grown with it']) {
      const list = document.createElement('div')
      list.append(block(1500), block(400), block(471))
      const panel = document.createElement('div')
      panel.style.overflowAnchor = 'none'
      const kept = [...main.childNodes]
      main.replaceChildren(list, panel)
      main.scrollTop = 100
      await frames()
      panel.append(block(160))
      await frames()
      main.scrollTop = main.scrollHeight
      if (way === 'frames apart') await frames()
      const end = main.scrollTop
      panel.replaceChildren()
      if (way === 'one frame, grown with it') list.append(block(40))
      await frames()
      // Where it was painted.
      const pulled = main.scrollTop
      await frames()
      // Holding it makes no scroll events of its own that go on.
      events = 0
      main.addEventListener('scroll', count)
      for (let i = 0; i < 5; i++) await frames()
      main.removeEventListener('scroll', count)
      const idle = events
      list.append(block(900))
      await frames()
      out.push({ way, end, pulled, grown: main.scrollTop, idle })
      main.replaceChildren(...kept)
      await frames()
    }
    return out
  })
  for (const s of seen) {
    expect(s.pulled, s.way).toBeLessThan(s.end - 100)
    expect(Math.abs(s.grown - s.pulled), `${s.way}: ${JSON.stringify(s)}`).toBeLessThanOrEqual(1)
    expect(s.idle, `${s.way}: scroll events with nothing going on`).toBe(0)
  }
})
