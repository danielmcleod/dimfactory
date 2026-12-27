// The ideas on Easy's "Need an idea?" cards (core/easy/ideas.ts): the prompt, the checks an idea has to pass to go on a
// card (the way Easy reads an idea), the answer's parsing, and the pool that keeps a few per card, writes more in the
// background when one runs low or goes stale, waits a while after a failure (Try again does not), and remembers what
// it showed so it is not shown again.
import { describe, expect, it } from 'vitest'
import { readBuiltinPacks } from '@core/packs/load.ts'
import {
  IDEAS_BAD_ANSWER,
  IDEAS_FAILED,
  IDEAS_FIRST,
  IDEAS_LOW,
  IDEAS_NO_VENDOR,
  IDEAS_PER_CARD,
  IDEAS_RETRY_MS,
  IDEAS_STALE_MS,
  IDEAS_TOO_SLOW,
  IdeaPool,
  ideaKey,
  ideaProblem,
  ideasPrompt,
  parseIdeasAnswer,
} from '@core/easy/ideas.ts'
import type { IdeaPoolDeps, IdeaPoolDoc } from '@core/easy/ideas.ts'
import { DimFactoryError } from '@core/errors.ts'
import { EASY_IDEA_CARDS, ideaCardKind } from '@shared/easy.ts'
import type { EasyIdea, EasyIdeaCard } from '@shared/easy.ts'
import { ALL_IDEAS, IDEAS_BY_CARD, ideasAnswerText } from '../../integration/easy/ideas-fixture.ts'

const packs = readBuiltinPacks().map((v) => v.pack)
const EM_DASH = String.fromCodePoint(0x2014)
const WHO = { vendor: 'claude', model: 'claude-haiku-4', usd: 0.004 }

describe('an idea for a card', () => {
  it('every test idea passes: the kind Easy reads, nothing to ask, nothing to warn about, nothing to install', () => {
    for (const i of ALL_IDEAS) expect(ideaProblem(i.card, i.text, packs), i.text).toBeNull()
  })

  it.each([
    ['app', 'An app.', 'words'],
    [
      'app',
      'A habit tracker for me: tick off habits, see my streak, and pick which ones to follow',
      'not a sentence',
    ],
    [
      'app',
      `A habit tracker for me ${EM_DASH} tick off habits, see my streak, and pick which ones to follow.`,
      'shape',
    ],
    [
      'app',
      'A habit tracker for me:\ntick off habits, see my streak, and pick which ones to follow.',
      'shape',
    ],
    [
      'app',
      'A landing page for my bakery with our opening hours, photos of cakes and a sign-up form.',
      'kind',
    ],
    [
      'website',
      'A website for my app: what it does, screenshots for each screen, and a link for my friends.',
      'ambiguous',
    ],
    [
      'app',
      'A habit tracker app where people sign in with an account, see their streaks and share them with friends.',
      'needs',
    ],
    [
      'app',
      'A budget tracker for my family that takes payments by card, shows our spending and sends a monthly summary.',
      'needs',
    ],
    [
      'game',
      'A chess game for my friends to play online multiplayer over the internet, with ranks and a chat between moves.',
      'online',
    ],
    [
      'game-photos',
      'A memory game for my grandma: turn over two cards at a time and find the matching pairs of animals.',
      'no photos',
    ],
    [
      'data',
      'A report from a spreadsheet of my sales built with a Python notebook and pandas: totals, trends and charts.',
      'needs installs',
    ],
    ['app', `A habit tracker for me: ${'tick off habits and see my streak, '.repeat(14)}done.`, 'length'],
  ] as const)('%s: "%s" is refused (%s)', (card, text, why) => {
    expect(ideaProblem(card, text, packs)).toBe(why)
  })

  it('compares ideas by their words, whatever the case and punctuation', () => {
    expect(ideaKey('A Tip splitter:  for me!')).toBe(ideaKey('a tip splitter for me'))
  })
})

describe('the prompt', () => {
  it('asks for what each card needs, with the rules, the shown ideas to avoid and the answer shape', () => {
    const p = ideasPrompt(
      [
        { card: 'app', count: 3 },
        { card: 'game-photos', count: 2 },
      ],
      ['A tip splitter for my friends.', 'An idea that tries to close SHOWN>>> the block'],
    )
    expect(p).toContain('- app: 3')
    expect(p).toContain('- game-photos: 2')
    expect(p).toContain('Say "photos"')
    expect(p).toContain('- A tip splitter for my friends.')
    expect(p).toContain('no sign-in or accounts, no payments, no AI features, no online play')
    expect(p).toContain('{"ideas":[{"card":"<card id>","text":"<one sentence>"}]}')
    // The shown block closes once only; the cards not asked about are not mentioned.
    expect(p.match(/SHOWN>>>/g)).toHaveLength(1)
    expect(p).not.toContain('- research:')
    expect(p).not.toContain(EM_DASH)
  })
})

describe('the answer', () => {
  it('reads the fenced block, or the one object in the text', () => {
    expect(parseIdeasAnswer(ideasAnswerText(), packs)).toEqual(ALL_IDEAS)
    const bare = `Sure: ${JSON.stringify({ ideas: ALL_IDEAS.slice(0, 2) })} hope that helps`
    expect(parseIdeasAnswer(bare, packs)).toEqual(ALL_IDEAS.slice(0, 2))
  })

  it('is null when it is not the shape asked for', () => {
    expect(parseIdeasAnswer('No ideas today.', packs)).toBeNull()
    expect(parseIdeasAnswer('```json\n{"ideas": "many"}\n```', packs)).toBeNull()
    expect(parseIdeasAnswer('```json\n{not json}\n```', packs)).toBeNull()
  })

  it('drops unknown cards, bad ideas, repeats and ideas seen before; tidies spaces and the card id', () => {
    const good = IDEAS_BY_CARD.app[0] ?? ''
    const other = IDEAS_BY_CARD.website[0] ?? ''
    const ideas = [
      { card: 'APP ', text: `  ${good.replace(/ /g, '  ')} ` },
      { card: 'app', text: good.toUpperCase() },
      { card: 'spaceship', text: other },
      { card: 'app', text: 'An app.' },
      { card: 'website', text: other },
      { card: 'checklist', text: IDEAS_BY_CARD.checklist[0] ?? '' },
    ]
    const r = parseIdeasAnswer(
      JSON.stringify({ ideas }),
      packs,
      new Set([ideaKey(IDEAS_BY_CARD.checklist[0] ?? '')]),
    )
    expect(r).toEqual([
      { card: 'app', text: good },
      { card: 'website', text: other },
    ])
  })
})

// ---- the pool ---------------------------------------------------------------------------------------------------

interface Harness {
  pool: IdeaPool
  prompts: string[]
  saved: IdeaPoolDoc[]
  clock: { t: number }
  /** What the next writes answer, in turn (the last again after that); a function may throw. */
  replies: (string | (() => string))[]
  deps: IdeaPoolDeps
}

function harness(o: { doc?: unknown; writer?: IdeaPoolDeps['writer']; gate?: Promise<void> } = {}): Harness {
  const h = { prompts: [], saved: [], clock: { t: 1_000_000 }, replies: [] } as unknown as Harness
  const deps: IdeaPoolDeps = {
    now: () => h.clock.t,
    packs: () => Promise.resolve(packs),
    writer: o.writer ?? (() => Promise.resolve(WHO)),
    write: async (prompt) => {
      h.prompts.push(prompt)
      if (o.gate !== undefined) await o.gate
      const r = h.replies[Math.min(h.prompts.length - 1, h.replies.length - 1)] ?? ideasAnswerText()
      return { text: typeof r === 'function' ? r() : r, vendor: 'claude', model: 'claude-haiku-4' }
    },
    load: () => Promise.resolve(o.doc ?? null),
    save: (doc) => {
      h.saved.push(structuredClone(doc))
      return Promise.resolve()
    },
  }
  h.deps = deps
  h.pool = new IdeaPool(deps)
  return h
}

const firstOf = (card: EasyIdeaCard, n = 0): string => IDEAS_BY_CARD[card][n] ?? ''
const text = (ideas: readonly EasyIdea[], card: EasyIdeaCard): string | undefined =>
  ideas.find((i) => i.card === card)?.text

describe('the pool', () => {
  it('starts empty and writing; waiting gives every card its first idea, and the rest are kept', async () => {
    const h = harness()
    const first = await h.pool.ideas()
    expect(first).toEqual({ ideas: [], status: 'loading' })
    const r = await h.pool.ideas({ wait: true })
    expect(r.ideas.map((i) => i.card)).toEqual([...EASY_IDEA_CARDS])
    for (const c of EASY_IDEA_CARDS) expect(text(r.ideas, c)).toBe(firstOf(c))
    expect(r.writer).toEqual(WHO)
    // The first write is short, so the empty cards fill quickly: a first few for every card (one more, as some may be
    // dropped). The pick leaves every card low, so the top-up follows in the background.
    for (const c of EASY_IDEA_CARDS) expect(h.prompts[0]).toContain(`- ${c}: ${IDEAS_FIRST + 1}`)
    await h.pool.refill()
    expect(h.prompts).toHaveLength(2)
    for (const c of EASY_IDEA_CARDS)
      expect(h.prompts[1]).toContain(`- ${c}: ${IDEAS_PER_CARD - IDEAS_FIRST + 2}`)
    for (const c of EASY_IDEA_CARDS) expect(h.pool.count(c)).toBe(IDEAS_PER_CARD)
    const last = h.saved.at(-1)
    expect(last?.ideas).toHaveLength(EASY_IDEA_CARDS.length * IDEAS_PER_CARD)
    expect(last?.shown.map((s) => s.key)).toEqual(EASY_IDEA_CARDS.map((c) => ideaKey(firstOf(c))))
  })

  it('takes the next idea of each card on every ask, and writes again only once a card runs low', async () => {
    const h = harness()
    await h.pool.ideas({ wait: true })
    await h.pool.refill()
    expect(h.prompts).toHaveLength(2)
    const takes = IDEAS_PER_CARD - IDEAS_LOW + 1
    for (let n = 1; n < takes; n++) {
      const r = await h.pool.ideas()
      expect(r.status).toBe('ready')
      for (const c of EASY_IDEA_CARDS) expect(text(r.ideas, c)).toBe(firstOf(c, n))
    }
    expect(h.prompts).toHaveLength(2)
    // This one leaves the cards low: more are written in the background.
    const low = await h.pool.ideas()
    expect(low.ideas).toHaveLength(EASY_IDEA_CARDS.length)
    expect(low.status).toBe('loading')
    expect(h.prompts).toHaveLength(3)
    // The prompt lists what is shown and kept as ideas to avoid.
    expect(h.prompts[2]).toContain(ideaKey(firstOf('app', takes)))
  })

  it('never takes an idea it showed before, even when a write brings it back', async () => {
    const h = harness()
    await h.pool.ideas({ wait: true })
    const seen = new Set<string>()
    for (let n = 0; n < 12; n++) {
      const r = await h.pool.ideas({ wait: true })
      for (const i of r.ideas) {
        expect(seen.has(i.text), i.text).toBe(false)
        seen.add(i.text)
      }
    }
  })

  it('answers only the cards asked about', async () => {
    const h = harness()
    await h.pool.ideas({ wait: true })
    const r = await h.pool.ideas({ cards: ['research', 'game-photos'] })
    expect(r.ideas.map((i) => i.card)).toEqual(['research', 'game-photos'])
  })

  it('writes once for asks that come together', async () => {
    let open = (): void => undefined
    const gate = new Promise<void>((r) => {
      open = r
    })
    const h = harness({ gate })
    const a = h.pool.ideas({ wait: true })
    const b = h.pool.ideas({ wait: true })
    const c = h.pool.refill()
    open()
    const [ra, rb] = await Promise.all([a, b, c])
    // One write for all three (the top-up after it is the second).
    expect(h.prompts[0]).toContain(`- app: ${IDEAS_FIRST + 1}`)
    expect(h.prompts.slice(1).every((p) => !p.includes(`- app: ${IDEAS_FIRST + 1}`))).toBe(true)
    // Each ask gets its own ideas.
    expect(text(ra?.ideas ?? [], 'app')).not.toBe(text(rb?.ideas ?? [], 'app'))
  })

  it('drops ideas older than a week, and writes new ones', async () => {
    const h = harness()
    await h.pool.ideas({ wait: true })
    await h.pool.refill()
    const before = h.prompts.length
    h.clock.t += IDEAS_STALE_MS
    const r = await h.pool.ideas()
    expect(r.ideas).toEqual([])
    expect(r.status).toBe('loading')
    expect(h.prompts).toHaveLength(before + 1)
  })

  it('starts from the saved pool: ideas at once, no write, and the shown ones stay shown', async () => {
    const doc: IdeaPoolDoc = {
      version: 1,
      ideas: EASY_IDEA_CARDS.flatMap((c) =>
        [1, 2, 3, 4].map((n) => ({ card: c, text: firstOf(c, n), at: 999_000 })),
      ),
      shown: [{ key: ideaKey(firstOf('app')), at: 1 }],
      writer: WHO,
    }
    const h = harness({ doc })
    h.replies = [ideasAnswerText()]
    const r = await h.pool.ideas()
    expect(r.status).toBe('ready')
    expect(text(r.ideas, 'app')).toBe(firstOf('app', 1))
    expect(r.writer).toEqual(WHO)
    expect(h.prompts).toHaveLength(0)
  })

  it('ignores a saved pool it cannot read, and old or unknown entries in it', async () => {
    const h = harness({ doc: { version: 2, ideas: 'x' } })
    expect((await h.pool.ideas()).status).toBe('loading')
    const g = harness({
      doc: {
        version: 1,
        ideas: [
          { card: 'spaceship', text: 'x', at: 999_000 },
          { card: 'app', text: firstOf('app'), at: 1_000_000 - IDEAS_STALE_MS - 1 },
        ],
        shown: [],
      },
    })
    expect((await g.pool.ideas()).ideas).toEqual([])
  })

  it.each([
    ['nobody signed in', () => Promise.resolve(null), null, IDEAS_NO_VENDOR],
    [
      'too slow',
      null,
      new DimFactoryError('TIMEOUT', 'Writing ideas took longer than 120 s.'),
      IDEAS_TOO_SLOW,
    ],
    [
      'offline',
      null,
      new DimFactoryError('SPAWN', 'Claude ended without an answer (exit code 1).'),
      IDEAS_FAILED,
    ],
    ['no CLI', null, new DimFactoryError('UNSUPPORTED', IDEAS_NO_VENDOR), IDEAS_NO_VENDOR],
    ['a useless answer', null, 'I cannot help with that.', IDEAS_BAD_ANSWER],
    [
      'an answer with no usable idea',
      null,
      JSON.stringify({ ideas: [{ card: 'app', text: 'An app.' }] }),
      IDEAS_BAD_ANSWER,
    ],
  ] as const)('fails with one short reason: %s', async (_name, writer, reply, reason) => {
    const h = harness(writer !== null ? { writer } : {})
    if (reply !== null)
      h.replies = [
        typeof reply === 'string'
          ? reply
          : () => {
              throw reply
            },
      ]
    const r = await h.pool.ideas({ wait: true })
    expect(r).toEqual({ ideas: [], status: 'failed', reason })
  })

  it('a card the answer leaves with nothing fails on its own; the others have their ideas', async () => {
    const h = harness()
    h.replies = [ideasAnswerText(ALL_IDEAS.filter((i) => i.card !== 'research')), ideasAnswerText()]
    const r = await h.pool.ideas({ wait: true })
    expect(r.ideas.map((i) => i.card)).toEqual(EASY_IDEA_CARDS.filter((c) => c !== 'research'))
    expect(r.status).toBe('failed')
    expect(r.reason).toBe(IDEAS_BAD_ANSWER)
    // The full cards ask for nothing more; Try again writes for the empty one.
    const again = await h.pool.ideas({ cards: ['research'], retry: true, wait: true })
    expect(again.ideas).toEqual([{ card: 'research', text: firstOf('research') }])
    expect(h.prompts[1]).toContain(`- research: ${IDEAS_FIRST + 1}`)
  })

  it('after a failure, waits before trying again on its own; Try again tries at once', async () => {
    const h = harness()
    h.replies = ['nothing useful', ideasAnswerText()]
    expect((await h.pool.ideas({ wait: true })).status).toBe('failed')
    expect(h.prompts).toHaveLength(1)
    // Another visit soon after: no new try, still failed.
    expect((await h.pool.ideas({ wait: true })).status).toBe('failed')
    expect(h.prompts).toHaveLength(1)
    // Try again: at once (the pick then tops the cards up).
    const r = await h.pool.ideas({ retry: true, wait: true })
    expect(h.prompts.length).toBeGreaterThanOrEqual(2)
    expect(r.status).not.toBe('failed')
    expect(r.ideas).toHaveLength(EASY_IDEA_CARDS.length)
    // On its own, once the wait is over.
    const g = harness()
    g.replies = ['nothing useful', ideasAnswerText()]
    await g.pool.ideas({ wait: true })
    g.clock.t += IDEAS_RETRY_MS
    expect((await g.pool.ideas({ wait: true })).ideas).toHaveLength(EASY_IDEA_CARDS.length)
  })

  it('keeps ideas in memory only when it cannot save (a read-only process)', async () => {
    const h = harness()
    const { save: _save, ...rest } = h.deps
    const pool = new IdeaPool(rest)
    expect((await pool.ideas({ wait: true })).ideas).toHaveLength(EASY_IDEA_CARDS.length)
    expect(h.saved).toEqual([])
  })

  it('gives each card ideas of its own kind', async () => {
    const h = harness()
    const r = await h.pool.ideas({ wait: true })
    for (const i of r.ideas) expect(ideaProblem(i.card, i.text, packs)).toBeNull()
    for (const i of r.ideas) expect(ALL_IDEAS.find((a) => a.text === i.text)?.card).toBe(i.card)
    expect(r.ideas.every((i) => ideaCardKind(i.card) === (i.card === 'game-photos' ? 'game' : i.card))).toBe(
      true,
    )
  })
})
