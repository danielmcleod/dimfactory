// The hidden checks' turns (src/main/check-turns.ts): one at a time, a time limit that starts with the turn, a stopped
// check that leaves the queue at once, and a stuck one that never blocks the next.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CheckTurns, LATE, TurnTimeout, WIND_UP_MS, until } from '../../../src/main/check-turns.ts'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const never = (): Promise<never> => new Promise(() => undefined)
const after = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms))

describe('CheckTurns', () => {
  it('runs one check at a time, in order, and goes on after one that throws', async () => {
    const turns = new CheckTurns()
    const seen: string[] = []
    const work = (name: string) => async (): Promise<string> => {
      seen.push(`${name} starts`)
      await after(100, null)
      seen.push(`${name} ends`)
      if (name === 'a') throw new Error('a broke')
      return name
    }
    const a = turns.run({ limitMs: 1000 }, work('a')).catch((e: unknown) => (e as Error).message)
    const b = turns.run({ limitMs: 1000 }, work('b'))
    await vi.advanceTimersByTimeAsync(250)
    expect(await a).toBe('a broke')
    expect(await b).toBe('b')
    expect(seen).toEqual(['a starts', 'a ends', 'b starts', 'b ends'])
  })

  it("starts a check's limit with its turn, not while it waits", async () => {
    const turns = new CheckTurns()
    const a = turns.run({ limitMs: 10_000 }, () => after(5000, 'a'))
    const b = turns.run({ limitMs: 1000 }, () => after(900, 'b'))
    await vi.advanceTimersByTimeAsync(6000)
    expect(await a).toBe('a')
    expect(await b).toBe('b')
  })

  it('lets a waiting check leave when it is stopped; the next still waits for the one before', async () => {
    const turns = new CheckTurns()
    const stop = new AbortController()
    const seen: string[] = []
    const a = turns.run({ limitMs: 10_000 }, () => after(5000, 'a'))
    const b = turns.run({ limitMs: 1000, signal: stop.signal }, () => {
      seen.push('b')
      return Promise.resolve('b')
    })
    const c = turns.run({ limitMs: 1000 }, () => {
      seen.push('c')
      return Promise.resolve('c')
    })
    const left = expect(b).rejects.toMatchObject({ name: 'AbortError' })
    stop.abort()
    await left
    await vi.advanceTimersByTimeAsync(4000)
    expect(seen).toEqual([])
    await vi.advanceTimersByTimeAsync(1000)
    expect(await a).toBe('a')
    expect(await c).toBe('c')
    expect(seen).toEqual(['c'])
  })

  it('a check that never ends is let go after its limit, and the next one runs', async () => {
    const turns = new CheckTurns()
    let signal: AbortSignal | undefined
    const stuck = turns.run({ limitMs: 1000 }, (s) => {
      signal = s
      return never()
    })
    const next = turns.run({ limitMs: 1000 }, () => Promise.resolve('next'))
    const gone = expect(stuck).rejects.toBeInstanceOf(TurnTimeout)
    await vi.advanceTimersByTimeAsync(999)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(WIND_UP_MS)
    await gone
    expect(await next).toBe('next')
  })

  it('a check that winds up on its limit still gives its report', async () => {
    const turns = new CheckTurns()
    const r = turns.run({ limitMs: 1000 }, async (s) => {
      await until(never(), { signal: s })
      return 'out of time, so far'
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await r).toBe('out of time, so far')
  })

  it('stopped in its turn it rejects at once, even stuck, and the next one follows', async () => {
    const turns = new CheckTurns()
    const stop = new AbortController()
    const stuck = turns.run({ limitMs: 60_000, signal: stop.signal }, never)
    const next = turns.run({ limitMs: 1000 }, () => Promise.resolve('next'))
    await vi.advanceTimersByTimeAsync(10)
    const gone = expect(stuck).rejects.toMatchObject({ name: 'AbortError' })
    stop.abort()
    await gone
    await vi.advanceTimersByTimeAsync(WIND_UP_MS)
    expect(await next).toBe('next')
  })
})

describe('until', () => {
  it('gives the answer, passes a throw on, and is LATE by time or by a signal', async () => {
    expect(await until(Promise.resolve(1), { ms: 10 })).toBe(1)
    await expect(until(Promise.reject(new Error('no')), { ms: 10 })).rejects.toThrow('no')
    const late = until(never(), { ms: 10 })
    await vi.advanceTimersByTimeAsync(10)
    expect(await late).toBe(LATE)
    expect(await until(never(), { signal: AbortSignal.abort() })).toBe(LATE)
  })
})
