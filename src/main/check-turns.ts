// The hidden checks (play-test, page-load check, Try it for me, Before I share it) take turns: one window at a time.
//
// - A check's time limit starts with its turn, never while it waits for the ones ahead.
// - A check whose signal aborts while it waits leaves the queue at once; the ones behind it still wait for the ones
//   ahead of it. Stopped (waiting or in its turn), it rejects with the signal's reason: there is no result to report.
// - The work gets a signal of its own, aborted by a stop or by the time limit; it closes its window on it. Work that
//   still does not end WIND_UP_MS later (a call into the page that never answers) is let go, so a stuck check never
//   blocks the next one.

/** How long a check that was stopped or ran out of time may take to end before the next one starts without it. */
export const WIND_UP_MS = 8_000

/** Answered by `until` for what did not come in time. */
export const LATE = Symbol('late')

/**
 * What `p` gives, or LATE once `ms` have passed or `signal` aborts. A throw of `p` before that is passed on; whatever
 * it does afterwards counts for nothing.
 */
export function until<T>(
  p: Promise<T>,
  o: { ms?: number; signal?: AbortSignal | undefined },
): Promise<T | typeof LATE> {
  return new Promise((resolve, reject) => {
    const late = (): void => {
      clean()
      resolve(LATE)
    }
    const timer = o.ms === undefined ? undefined : setTimeout(late, o.ms)
    const clean = (): void => {
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', late)
    }
    p.then(
      (v) => {
        clean()
        resolve(v)
      },
      (err: unknown) => {
        clean()
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
    if (o.signal?.aborted === true) late()
    else o.signal?.addEventListener('abort', late, { once: true })
  })
}

/** Wait `ms`, or less when `signal` aborts. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  await until(new Promise<never>(() => undefined), { ms, signal })
}

/** A check that ran out of its time and did not end by itself. */
export class TurnTimeout extends Error {}

export class CheckTurns {
  /** Resolves once every check so far is over. Never rejects. */
  #last: Promise<void> = Promise.resolve()

  /** Run `work` once the checks before it are over (see the header). */
  async run<T>(
    o: { limitMs: number; signal?: AbortSignal | undefined },
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const before = this.#last
    let over = (): void => undefined
    const mine = new Promise<void>((r) => {
      over = r
    })
    this.#last = before.then(() => mine)
    await until(before, { signal: o.signal })
    if (o.signal?.aborted === true) {
      over()
      o.signal.throwIfAborted()
    }

    const turn = new AbortController()
    const stop = (): void => turn.abort(o.signal?.reason)
    o.signal?.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => turn.abort(new TurnTimeout('The check ran out of time')), o.limitMs)
    const done = work(turn.signal)
    const settled = done.then(
      () => undefined,
      () => undefined,
    )
    const ended = (async (): Promise<typeof LATE> => {
      await until(settled, { signal: turn.signal })
      if (turn.signal.aborted) await until(settled, { ms: WIND_UP_MS })
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', stop)
      over()
      return LATE
    })()
    const got = await until(Promise.race([done, ended]), { signal: o.signal })
    o.signal?.throwIfAborted()
    if (got === LATE) throw new TurnTimeout('The check ran out of time and was closed')
    return got
  }
}
