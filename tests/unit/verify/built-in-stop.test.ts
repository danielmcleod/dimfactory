// The built-in checks (the play-test and the page-load check) as Verify commands: waiting for their turn in the app is
// never held against them (no time limit runs in core), and a stopped one is skipped, never passed or failed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageloadOutcome } from '../../../src/core/verify/pageload.ts'
import { runPageload } from '../../../src/core/verify/pageload.ts'
import type { PlaytestOutcome } from '../../../src/core/verify/playtest.ts'
import { runPlaytest } from '../../../src/core/verify/playtest.ts'
import type { VerifyCommandResult } from '../../../src/shared/verify.ts'
import { removeDir, tempDir, writeFiles } from './helpers.ts'

let folder = ''
beforeEach(() => {
  folder = tempDir('dim-factory-built-in-')
  writeFiles(folder, {
    'index.html': '<p>x</p>',
    'playtest.json': JSON.stringify({ version: 1, scenarios: [{ name: 'Opens', steps: [] }] }),
  })
})
afterEach(() => {
  vi.useRealTimers()
  removeDir(folder)
})

const seen = { url: 'http://127.0.0.1:1/', consoleErrors: [], failedLoads: [], blocked: [], durationMs: 5 }
const pageload = (loaded: boolean): PageloadOutcome => ({ kind: 'report', report: { ...seen, loaded } })
const playtest = (loaded: boolean): PlaytestOutcome => ({
  kind: 'report',
  report: {
    ...seen,
    loaded,
    hook: true,
    scenarios: loaded ? [{ name: 'Opens', must: true, status: 'pass', durationMs: 1, screenshots: [] }] : [],
    checks: [],
    measures: {},
  },
})

type Check = (signal: AbortSignal) => Promise<boolean>
const run = {
  'page-load check': (check: Check, signal?: AbortSignal): Promise<VerifyCommandResult> =>
    runPageload({
      name: 'Page loads',
      argv: ['dimf:pageload', 'index.html'],
      cwd: folder,
      write: () => undefined,
      checker: async (r) => pageload(await check(r.signal)),
      signal,
    }),
  'play-test': (check: Check, signal?: AbortSignal): Promise<VerifyCommandResult> =>
    runPlaytest({
      name: 'Play-test',
      argv: ['dimf:playtest', 'playtest.json'],
      cwd: folder,
      runId: 'r',
      logDir: folder,
      write: () => undefined,
      playtester: async (r) => playtest(await check(r.signal)),
      signal,
    }),
}

describe.each(Object.entries(run))('the %s', (_name, start) => {
  it('waits for its turn for as long as it takes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let asked = (): void => undefined
    const waiting = new Promise<void>((r) => {
      asked = r
    })
    const result = start(async (signal) => {
      asked()
      await new Promise((r) => setTimeout(r, 15 * 60_000))
      return !signal.aborted
    })
    await waiting
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect((await result).status).toBe('pass')
  })

  it.each([
    ['answers as if it had loaded', () => true],
    ['answers that it did not load', () => false],
    [
      'throws',
      () => {
        throw new DOMException('This operation was aborted', 'AbortError')
      },
    ],
  ])('stopped, is skipped when the app %s', async (_what, answer: () => boolean) => {
    const stop = new AbortController()
    const r = await start(async () => {
      stop.abort()
      await Promise.resolve()
      return answer()
    }, stop.signal)
    expect(r).toMatchObject({ status: 'skipped', reason: 'Stopped before it finished' })
  })

  it('stopped before it began, is skipped and never asks the app', async () => {
    const check = vi.fn(() => Promise.resolve(true))
    const r = await start(check, AbortSignal.abort())
    expect(r.status).toBe('skipped')
    expect(check).not.toHaveBeenCalled()
  })
})
