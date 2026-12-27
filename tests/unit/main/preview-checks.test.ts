// The hidden checks of src/main/preview.ts against a fake Electron whose pages can hang: a page that never answers never
// blocks the next check, a stopped check has no result, only hidden windows go without dialogs, and what a hung page
// left unread is never reported as found.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CorePreview } from '../../../src/core/app-core.ts'
import { SHARE_LOOK } from '../../../src/shared/share-check.ts'
import { TRY_IT_LOOK, TRY_IT_NEXT } from '../../../src/shared/try-it.ts'

/** A fake page: whether it loads, and what a script gets from it ('hang': never an answer). */
interface Page {
  loads?: boolean
  answer?: (js: string) => unknown
}

const fake = vi.hoisted(() => ({
  pages: new Map<string, Page>(),
  windows: [] as { prefs: Record<string, unknown>; url: string; destroyed: boolean }[],
}))

vi.mock('electron', () => {
  const session = {
    setPermissionRequestHandler: () => undefined,
    setPermissionCheckHandler: () => undefined,
    setDevicePermissionHandler: () => undefined,
    on: () => undefined,
    clearStorageData: () => Promise.resolve(),
    webRequest: {
      onBeforeRequest: () => undefined,
      onCompleted: () => undefined,
      onErrorOccurred: () => undefined,
    },
  }
  class BrowserWindow {
    readonly #seen: { prefs: Record<string, unknown>; url: string; destroyed: boolean }
    readonly webContents: Record<string, unknown>
    constructor(o: { webPreferences: Record<string, unknown> }) {
      const seen = { prefs: o.webPreferences, url: '', destroyed: false }
      this.#seen = seen
      fake.windows.push(seen)
      const handlers = new Map<string, ((...a: unknown[]) => void)[]>()
      const on = (event: string, fn: (...a: unknown[]) => void): void => {
        handlers.set(event, [...(handlers.get(event) ?? []), fn])
      }
      const page = (): Page => fake.pages.get(seen.url) ?? {}
      this.webContents = {
        on,
        once: on,
        removeListener: () => undefined,
        setWindowOpenHandler: () => undefined,
        setAudioMuted: () => undefined,
        setFrameRate: () => undefined,
        sendInputEvent: () => undefined,
        isDestroyed: () => seen.destroyed,
        focus: () => undefined,
        getTitle: () => '',
        debugger: { isAttached: () => false },
        loadURL: (url: string) => {
          seen.url = url
          if (page().loads !== false)
            setTimeout(() => {
              for (const fn of handlers.get('did-finish-load') ?? []) fn()
            }, 10)
          return Promise.resolve()
        },
        capturePage: () => new Promise(() => undefined),
        executeJavaScript: (js: string) => {
          if (seen.destroyed) throw new Error('Object has been destroyed')
          const a = page().answer?.(js)
          return a === 'hang' ? new Promise(() => undefined) : Promise.resolve(a)
        },
      }
    }
    on(): this {
      return this
    }
    once(): this {
      return this
    }
    setContentSize(): void {}
    setTitle(): void {}
    setMenuBarVisibility(): void {}
    removeMenu(): void {}
    show(): void {}
    focus(): void {}
    isVisible(): boolean {
      return true
    }
    loadURL(): Promise<void> {
      return Promise.resolve()
    }
    isDestroyed(): boolean {
      return this.#seen.destroyed
    }
    destroy(): void {
      this.#seen.destroyed = true
    }
  }
  return { BrowserWindow, WebContentsView: class {}, session: { fromPartition: () => session } }
})

const { LINK_TIMEOUT_MS, PAGE_ANSWER_TIMEOUT_MS, PreviewWindows, SMOKE_LOAD_TIMEOUT_MS } =
  await import('../../../src/main/preview.ts')

const HUNG = 'http://127.0.0.1:5001/'
const FINE = 'http://127.0.0.1:5002/'

function make(): InstanceType<typeof PreviewWindows> {
  const urls: Record<string, string> = { hung: HUNG, fine: FINE }
  const preview = {
    session: (id: string) =>
      urls[id] === undefined
        ? undefined
        : { id, url: urls[id], status: 'running', kind: 'static', title: id },
  }
  return new PreviewWindows({
    preview: preview as unknown as CorePreview,
    openExternal: () => Promise.resolve(),
    log: { info: () => undefined, warn: () => undefined },
  })
}

const page = (url: string, p: Page): void => {
  fake.pages.set(url, p)
}
const own = (paths: string[]) => paths.map((p) => ({ href: p, url: new URL(p, HUNG).href }))
const look = {
  title: 'Shop',
  image: '',
  viewport: true,
  wide: false,
  screenWidth: 390,
  part: null,
  own: [],
  otherSites: 0,
}

beforeEach(() => {
  vi.useFakeTimers()
  fake.pages.clear()
  fake.windows.length = 0
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a page that hangs', () => {
  it('on a press: the walk names the press, closes its window, and the next check runs', async () => {
    let presses = 0
    page(HUNG, {
      answer: (js) => {
        if (js === TRY_IT_NEXT) return { did: ['Say hello', 'Spin forever'][presses++] ?? null, skipped: [] }
        return js === TRY_IT_LOOK && presses === 2 ? 'hang' : { blank: false }
      },
    })
    const w = make()
    const walk = w.tryIt('hung')
    const next = w.checkPage({ url: FINE })
    await vi.advanceTimersByTimeAsync(PAGE_ANSWER_TIMEOUT_MS + 10_000)
    expect(await walk).toMatchObject({
      loaded: true,
      steps: [
        { did: 'Say hello', problems: [] },
        { did: 'Spin forever', problems: ['The page stopped answering.'] },
      ],
    })
    expect(await next).toMatchObject({ loaded: true })
    expect(fake.windows.map((x) => x.destroyed)).toEqual([true, true])
  })

  it('before anything was pressed: the walk says so', async () => {
    page(HUNG, { answer: () => 'hang' })
    const walk = make().tryIt('hung')
    await vi.advanceTimersByTimeAsync(PAGE_ANSWER_TIMEOUT_MS + 10_000)
    expect(await walk).toMatchObject({ loaded: true, steps: [], error: 'The page stopped answering.' })
  })

  it('in Before I share it: nothing is said of a page that was not read, and the next check runs', async () => {
    page(HUNG, { answer: () => 'hang' })
    const w = make()
    const share = w.shareCheck('hung')
    const next = w.checkPage({ url: FINE })
    await vi.advanceTimersByTimeAsync(PAGE_ANSWER_TIMEOUT_MS + 10_000)
    expect(await share).toMatchObject({ loaded: false, error: 'The page could not be read.' })
    expect(await next).toMatchObject({ loaded: true })
  })

  it('on one link: that link alone is named', async () => {
    page(HUNG, {
      answer: (js) => {
        if (js === SHARE_LOOK) return { ...look, own: own(['/a', '/stuck', '/b']) }
        return js.includes('/stuck') ? 'hang' : []
      },
    })
    const share = make().shareCheck('hung')
    await vi.advanceTimersByTimeAsync(LINK_TIMEOUT_MS + 10_000)
    expect(await share).toMatchObject({ loaded: true, links: { checked: 3, broken: ['/stuck'] } })
  })

  it('in a play-test: a picture that never comes is given up on, and the play-test still ends with a report', async () => {
    page(HUNG, { answer: () => null })
    const w = make()
    const play = w.playUrl({ url: HUNG, spec: null, shotsDir: null })
    const next = w.checkPage({ url: FINE })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const report = await play
    expect(report.loaded).toBe(true)
    expect(report.error).toBeUndefined()
    expect(await next).toMatchObject({ loaded: true })
  })
})

describe('a check that is stopped', () => {
  it('while it waits leaves at once and opens no window', async () => {
    page(HUNG, { loads: false })
    const w = make()
    const first = w.checkPage({ url: HUNG })
    const stop = new AbortController()
    const waiting = [
      w.checkPage({ url: FINE, signal: stop.signal }),
      w.playUrl({ url: FINE, spec: null, shotsDir: null, signal: stop.signal }),
    ].map((p) => expect(p).rejects.toMatchObject({ name: 'AbortError' }))
    await vi.advanceTimersByTimeAsync(100)
    stop.abort()
    await Promise.all(waiting)
    await vi.advanceTimersByTimeAsync(SMOKE_LOAD_TIMEOUT_MS)
    expect(await first).toMatchObject({
      loaded: false,
      error: 'The page did not load within 30 seconds',
    })
    expect(fake.windows).toHaveLength(1)
  })

  it('while the page settles gives no result (never a clean load)', async () => {
    const stop = new AbortController()
    const check = expect(make().checkPage({ url: FINE, signal: stop.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    await vi.advanceTimersByTimeAsync(500)
    stop.abort()
    await check
    expect(fake.windows[0]?.destroyed).toBe(true)
  })

  it('before it was asked for gives no result either', async () => {
    await expect(make().checkPage({ url: FINE, signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fake.windows).toHaveLength(0)
  })
})

describe('dialogs', () => {
  it('are off in a hidden window', async () => {
    const check = make().checkPage({ url: FINE })
    await vi.advanceTimersByTimeAsync(10_000)
    await check
    expect(fake.windows[0]?.prefs).toMatchObject({ disableDialogs: true, sandbox: true })
  })

  it('stay on in the preview window a person sees', async () => {
    await make().open('fine', 'app')
    expect(fake.windows).toHaveLength(1)
    expect(fake.windows[0]?.prefs).toMatchObject({ safeDialogs: true, sandbox: true })
    expect(fake.windows[0]?.prefs).not.toHaveProperty('disableDialogs')
  })
})
