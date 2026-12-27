// Easy's written-in card ideas (shown only when ideas could not be written): every one passes the checks a written idea
// must pass (its card's kind, nothing to ask about, nothing the prompt check warns about, a template that needs nothing
// installed), there are several per card, and a pick gives each card one of its own.
import { describe, expect, it } from 'vitest'
import { readBuiltinPacks } from '@core/packs/load.ts'
import { ideaKey, ideaProblem } from '@core/easy/ideas.ts'
import { EASY_IDEA_CARDS } from '@shared/easy.ts'
import { FALLBACK_IDEAS, pickFallbackIdeas } from '@renderer/pages/easy/fallback-ideas.ts'

const packs = readBuiltinPacks().map((v) => v.pack)

describe("Easy's written-in card ideas", () => {
  it.each(EASY_IDEA_CARDS)('%s: several ideas, each one a written idea would pass for', (card) => {
    const list = FALLBACK_IDEAS[card]
    expect(list.length).toBeGreaterThanOrEqual(5)
    expect(new Set(list.map(ideaKey)).size).toBe(list.length)
    for (const text of list) expect(ideaProblem(card, text, packs), text).toBeNull()
  })

  it('a pick gives each card one of its own ideas, at either end of the random range', () => {
    for (const r of [0, 0.5, 0.999999]) {
      const p = pickFallbackIdeas(() => r)
      for (const c of EASY_IDEA_CARDS) expect(FALLBACK_IDEAS[c]).toContain(p[c])
    }
  })
})
