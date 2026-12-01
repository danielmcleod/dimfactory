// The "Need an idea?" cards on Easy's home: their ideas come from core (`easy.ideas`), which keeps a pool written by a
// model in the background (core/easy/ideas.ts); the app holds none of its own. Each visit to the home screen takes a
// fresh idea for every card. A card core has none for yet waits at its full size while the ideas are written, and the
// screen then asks again for just those cards; if writing failed, the line under the heading says why, with Try again.
// Show other ideas takes a fresh set (a card with nothing new keeps the idea it has). When ideas could not be written
// (no Claude or Codex signed in, offline, an error), a card with none shows a written-in idea (fallback-ideas.ts).
import { useCallback, useEffect, useRef, useState } from 'react'
import { EASY_IDEA_CARDS } from '@shared/easy.ts'
import type { EasyIdeaCard, EasyIdeasRequest, EasyIdeasStatus, EasyIntentHelper } from '@shared/easy.ts'
import { invoke } from '../../ipc/client.ts'
import { pickFallbackIdeas } from './fallback-ideas.ts'
import { IDEAS_ASK_FAILED } from './text.ts'

export interface IdeasState {
  /** The idea each card shows (a card missing here has none yet). */
  ideas: Partial<Record<EasyIdeaCard, string>>
  status: EasyIdeasStatus
  reason?: string
  writer?: EasyIntentHelper
}

/**
 * Asks in flight, by request: an ask the same as one still waiting shares its answer. Every ask takes ideas from the
 * pool, so a screen shown twice at once (React's development double mount) or left and opened again while ideas are
 * being written takes one set, not one per ask.
 */
const inFlight = new Map<string, ReturnType<typeof invoke<'easy.ideas'>>>()

function askIdeas(req: EasyIdeasRequest): ReturnType<typeof invoke<'easy.ideas'>> {
  const key = JSON.stringify(req)
  const running = inFlight.get(key)
  if (running !== undefined) return running
  const p = invoke('easy.ideas', req).finally(() => inFlight.delete(key))
  inFlight.set(key, p)
  return p
}

/** The cards with no idea to show. */
export function emptyCards(s: Pick<IdeasState, 'ideas'>): EasyIdeaCard[] {
  return EASY_IDEA_CARDS.filter((c) => s.ideas[c] === undefined)
}

/** The cards' ideas for one visit, with Show other ideas and Try again. */
export function useIdeas(): {
  state: IdeasState
  /** A written-in idea for each card, for this visit: shown on a card with none when writing failed. */
  fallback: Record<EasyIdeaCard, string>
  other: () => void
  retry: () => void
} {
  const [state, setState] = useState<IdeasState>({ ideas: {}, status: 'loading' })
  const [fallback, setFallback] = useState(() => pickFallbackIdeas())
  const now = useRef(state)
  const alive = useRef(true)

  const ask = useCallback(async (req: EasyIdeasRequest, onlyEmpty: boolean): Promise<IdeasState | null> => {
    const r = await askIdeas(req)
    if (!alive.current) return null
    const before = now.current
    let next: IdeasState
    if (!r.ok) {
      next = { ...before, status: 'failed', reason: IDEAS_ASK_FAILED }
    } else {
      const ideas = { ...before.ideas }
      for (const i of r.value.ideas) if (!onlyEmpty || ideas[i.card] === undefined) ideas[i.card] = i.text
      next = {
        ideas,
        status: r.value.status,
        ...(r.value.reason !== undefined ? { reason: r.value.reason } : {}),
        ...(r.value.writer !== undefined
          ? { writer: r.value.writer }
          : before.writer !== undefined
            ? { writer: before.writer }
            : {}),
      }
    }
    now.current = next
    setState(next)
    return next
  }, [])

  /** Ask, then wait for the cards still empty while ideas are being written. */
  const load = useCallback(
    async (req: EasyIdeasRequest): Promise<void> => {
      const first = await ask(req, false)
      if (first === null || first.status !== 'loading') return
      const missing = emptyCards(first)
      if (missing.length > 0) await ask({ cards: missing, wait: true }, true)
    },
    [ask],
  )

  useEffect(() => {
    alive.current = true
    void load({})
    return () => {
      alive.current = false
    }
  }, [load])

  const other = useCallback(() => {
    setFallback(pickFallbackIdeas())
    void load({})
  }, [load])

  const retry = useCallback(() => {
    const missing = emptyCards(now.current)
    const next: IdeasState = { ideas: now.current.ideas, status: 'loading' }
    if (now.current.writer !== undefined) next.writer = now.current.writer
    now.current = next
    setState(next)
    void ask(
      { ...(missing.length > 0 ? { cards: missing } : {}), retry: true, wait: true },
      missing.length > 0,
    )
  }, [ask])

  return { state, fallback, other, retry }
}
