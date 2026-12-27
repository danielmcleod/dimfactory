// The ideas on Easy's "Need an idea?" cards, written by a model in the background: none are written into the app. One
// cheap, read-only call (Help me choose's route, in a Dim Factory-owned folder, on the cheapest model the catalog
// prices, at low effort where the model has it) writes a few ideas for every card that is running low; each is checked
// here the way Easy reads an idea (its kind, nothing to ask about, nothing the prompt check would warn about, a template
// that needs nothing installed), and a bad or repeated one is dropped. The pool keeps a few per card in
// `<home>/easy/ideas.json` with the ideas shown lately, so the next start of the app has ideas at once and does not
// show them again. Writing starts at launch (in Easy) and after every pick that leaves a card low; ideas older than a
// week are dropped. A failure waits a while before the next try on its own; Try again tries at once.
import { z } from 'zod'
import type { Pack } from '../../shared/brief.ts'
import { EASY_IDEA_CARDS, EASY_IDEA_TEXT_MAX, ideaCardKind, isEasyIdeaCard } from '../../shared/easy.ts'
import type {
  EasyIdea,
  EasyIdeaCard,
  EasyIdeasRequest,
  EasyIdeasView,
  EasyIntentHelper,
} from '../../shared/easy.ts'
import { PROMPT_LONG_WORDS, checkPrompt, promptWords } from '../../shared/prompt-check.ts'
import { DimFactoryError } from '../errors.ts'
import { detectNeeds } from './needs.ts'
import { ambiguousKinds, asksOnlinePlay, chooseTemplate, detectKind } from './resolve.ts'

/** About how many tokens one set of ideas takes (the cost line): the prompt and about forty short sentences. */
export const IDEAS_TOKENS = 5000
/** The ideas a card keeps ready. */
export const IDEAS_PER_CARD = 5
/** A card with fewer than this many left is written for again. */
export const IDEAS_LOW = 2
/** The ideas a card with none gets first: one to show and one spare, a short answer that comes back quickly. */
export const IDEAS_FIRST = 2
/** Ideas older than this are dropped (a week). */
export const IDEAS_STALE_MS = 7 * 24 * 60 * 60 * 1000
/** After a failure, how long before writing is tried again on its own (Try again does not wait). */
export const IDEAS_RETRY_MS = 10 * 60 * 1000
/** How many shown ideas are remembered, so they are not shown again soon. */
export const IDEAS_SHOWN_KEEP = 150
/** How many of those the prompt lists as ones to avoid. */
const IDEAS_AVOID_IN_PROMPT = 40
/** The fewest and most words an idea may have: enough to say who it is for and what it does, short enough to check. */
export const IDEA_WORDS_MIN = 12
export const IDEA_WORDS_MAX = PROMPT_LONG_WORDS

export const IDEAS_LABEL = 'Writing ideas'
export const IDEAS_NO_VENDOR = 'New ideas need Claude or Codex signed in.'
export const IDEAS_TOO_SLOW = 'Writing new ideas took too long.'
export const IDEAS_FAILED = 'New ideas could not be written. Check your connection, then try again.'
export const IDEAS_BAD_ANSWER = 'The ideas that came back could not be used.'

/** What each card's ideas are, for the prompt, with the words that make Easy read it as the card's kind. */
const CARD_BRIEF: Readonly<Record<EasyIdeaCard, string>> = {
  app: 'a small app that runs in the browser on a phone or computer and does one job. Name it with one of: app, tracker, planner, timer, calculator, converter, generator, splitter',
  website:
    'a website people read and look at, for a small business, club or person. Name it with one of: website, landing page, homepage, portfolio',
  document:
    'written pages to read, for customers, staff, members or guests. Name it with one of: help guide, user guide, handbook, manual, tutorial, FAQ',
  data: 'a report with numbers and charts from a spreadsheet or CSV the person already has. Name it with one of: a report from a spreadsheet, a data report, a report from a CSV',
  research:
    'a memo that compares two or three named options for someone and recommends one. Name it with one of: research memo comparing, decision memo, pros and cons',
  checklist:
    'steps to follow in order for a routine or a one-off job. Name it with one of: checklist, step by step checklist, packing list, chore chart',
  game: 'a game for one device in the browser: an arcade game, a puzzle, a board or card game, a quiz or a short story with choices. Name it with: game (or quiz, trivia, puzzle, text adventure, platformer, arcade game)',
  'game-photos':
    'a game made with the player\'s own photos (a memory game, a matching pairs game, a sliding or jigsaw puzzle, a photo quiz). Say "photos", and name it with: game (or puzzle, quiz)',
}

/** The cards' delimiters for avoided ideas; an idea carrying them could close the block early. */
const AVOID_DELIMITER = /<<<\s*SHOWN|SHOWN\s*>>>/gi

/** The prompt: how many ideas each card needs, the rules an idea follows, ideas to avoid, one JSON block as the answer. */
export function ideasPrompt(
  need: readonly { card: EasyIdeaCard; count: number }[],
  avoid: readonly string[],
): string {
  return [
    'Write ideas for people who have never made software and want something made for them in one go.',
    'Answer from this text only. Do not change or run anything, do not read files and do not use any tool.',
    '',
    'Each idea is one plain sentence that a beginner could have written about their own life, work or family:',
    '- It starts by naming the thing to make (for example "A habit tracker", "A landing page", "A packing list").',
    '- It says who it is for (for example "for my class", "for our running club", "for new staff at my cafe").',
    '- After a colon, it lists the two or three main things it does or holds, separated by commas.',
    `- It has ${IDEA_WORDS_MIN} to ${IDEA_WORDS_MAX - 10} words and ends with a full stop. No em dashes, no lists, no line breaks.`,
    '- It can be made in one go with no server: no sign-in or accounts, no payments, no AI features, no online play,',
    '  no app store. It works on its own in a browser, or as pages, a report or a checklist.',
    '- Every idea is different from the others and from the shown ideas below, in subject as well as in words.',
    '- Use only the naming words given for its card, and no naming words of another card.',
    '',
    'Cards (id: what its ideas are):',
    ...need.map((n) => `- ${n.card}: ${CARD_BRIEF[n.card]}`),
    '',
    'How many ideas to write for each card:',
    ...need.map((n) => `- ${n.card}: ${n.count}`),
    '',
    'Shown ideas (do not repeat them or their subjects):',
    '<<<SHOWN',
    ...avoid.slice(0, IDEAS_AVOID_IN_PROMPT).map((t) => `- ${t.replace(AVOID_DELIMITER, '')}`),
    'SHOWN>>>',
    '',
    'Output exactly one ```json fenced block and nothing else, in this shape:',
    '```json',
    '{"ideas":[{"card":"<card id>","text":"<one sentence>"}]}',
    '```',
  ].join('\n')
}

const AnswerZ = z.object({
  ideas: z.array(z.object({ card: z.string(), text: z.string() }).passthrough()).max(200),
})

const FENCE = /```[ \t]*([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)```/

function answerObject(text: string): unknown {
  const src = text.replace(/\r\n?/g, '\n')
  const block = FENCE.exec(src)
  const body =
    block !== null
      ? (block[2] ?? '')
      : src.includes('{') && src.lastIndexOf('}') > src.indexOf('{')
        ? src.slice(src.indexOf('{'), src.lastIndexOf('}') + 1)
        : null
  if (body === null) return null
  try {
    return JSON.parse(body) as unknown
  } catch {
    return null
  }
}

const NO_TOOLCHAIN = { node: false, python: false }
const PHOTOS = /\bphotos?\b/i
/** The needs that would make Easy ask questions or build a server: an idea for the cards has none of them. */
const ASKING_NEEDS = new Set(['ai', 'payments', 'login'])

/** An idea's text as it is compared with others: lower case, words only. */
export function ideaKey(text: string): string {
  return promptWords(text.toLowerCase()).join(' ')
}

/**
 * Why an idea cannot go on a card (null: it can): it must read the way Easy reads ideas, as the card's kind with
 * nothing to ask about, be one sentence of the right length, and start from a template that needs nothing installed.
 */
export function ideaProblem(card: EasyIdeaCard, text: string, packs: readonly Pack[]): string | null {
  if (text.length === 0 || text.length > EASY_IDEA_TEXT_MAX) return 'length'
  // A line break, or an em dash (UI copy never has one).
  if (/[\r\n\u2014]/.test(text)) return 'shape'
  if (!text.endsWith('.')) return 'not a sentence'
  const words = promptWords(text).length
  if (words < IDEA_WORDS_MIN || words > IDEA_WORDS_MAX) return 'words'
  const kind = ideaCardKind(card)
  const guess = detectKind(text, packs)
  if (guess.kind !== kind || guess.source !== 'words') return 'kind'
  if (ambiguousKinds(text, packs).length > 0) return 'ambiguous'
  if (checkPrompt({ task: text, folder: 'new' }).length > 0) return 'prompt check'
  if (chooseTemplate(kind, text, NO_TOOLCHAIN).fallback !== undefined) return 'needs installs'
  if (detectNeeds(text, kind).some((n) => ASKING_NEEDS.has(n.need))) return 'needs'
  if (kind === 'game' && asksOnlinePlay(text)) return 'online'
  if (card === 'game-photos' && !PHOTOS.test(text)) return 'no photos'
  return null
}

/** The ideas in an answer that can go on a card, in order, without repeats (null: the answer is not the shape asked). */
export function parseIdeasAnswer(
  text: string,
  packs: readonly Pack[],
  seen: ReadonlySet<string> = new Set(),
): EasyIdea[] | null {
  const r = AnswerZ.safeParse(answerObject(text))
  if (!r.success) return null
  const keys = new Set(seen)
  const out: EasyIdea[] = []
  for (const raw of r.data.ideas) {
    const card = raw.card.trim().toLowerCase()
    const idea = raw.text.replace(/\s+/g, ' ').trim()
    if (!isEasyIdeaCard(card) || ideaProblem(card, idea, packs) !== null) continue
    const key = ideaKey(idea)
    if (keys.has(key)) continue
    keys.add(key)
    out.push({ card, text: idea })
  }
  return out
}

// ---- the pool -------------------------------------------------------------------------------------------------------

/** What `<home>/easy/ideas.json` holds. */
const PoolDocZ = z.object({
  version: z.literal(1),
  ideas: z.array(z.object({ card: z.string(), text: z.string(), at: z.number() })),
  shown: z.array(z.object({ key: z.string(), at: z.number() })),
  writer: z
    .object({ vendor: z.string(), model: z.string().nullable(), usd: z.number().nullable() })
    .optional(),
})
export type IdeaPoolDoc = z.infer<typeof PoolDocZ>

export interface IdeaPoolDeps {
  now: () => number
  packs: () => Promise<readonly Pack[]>
  /** Who would write the ideas (no tokens; null: nobody is ready). */
  writer: () => Promise<EasyIntentHelper | null>
  /** One read-only answer to the prompt (throws a DimFactoryError with UI copy). */
  write: (
    prompt: string,
    who: EasyIntentHelper,
  ) => Promise<{ text: string; vendor: string; model: string | null }>
  /** The saved pool (null: none yet, or unreadable). */
  load: () => Promise<unknown>
  /** Save the pool (absent: kept in memory only, as in a read-only process). */
  save?: (doc: IdeaPoolDoc) => Promise<void>
  log?: {
    info: (m: string, d?: Record<string, unknown>) => void
    warn: (m: string, d?: Record<string, unknown>) => void
  }
}

interface PoolIdea extends EasyIdea {
  at: number
}

/** The reason a failed write gives the person. */
function failureReason(err: unknown): string {
  if (err instanceof DimFactoryError) {
    if (err.code === 'UNSUPPORTED') return IDEAS_NO_VENDOR
    if (err.code === 'TIMEOUT') return IDEAS_TOO_SLOW
    if (err.code === 'VALIDATION') return IDEAS_BAD_ANSWER
  }
  return IDEAS_FAILED
}

/** The ideas for Easy's cards: a few per card, refilled in the background, each shown once. */
export class IdeaPool {
  readonly #d: IdeaPoolDeps
  #ideas: PoolIdea[] = []
  #shown: { key: string; at: number }[] = []
  #writer: EasyIntentHelper | undefined
  #loaded: Promise<void> | null = null
  #writing: Promise<void> | null = null
  #failure: { reason: string; at: number } | null = null

  constructor(deps: IdeaPoolDeps) {
    this.#d = deps
  }

  #load(): Promise<void> {
    this.#loaded ??= (async () => {
      const raw = await this.#d.load().catch(() => null)
      const doc = PoolDocZ.safeParse(raw)
      if (!doc.success) return
      const now = this.#d.now()
      this.#ideas = doc.data.ideas.flatMap((i) =>
        isEasyIdeaCard(i.card) && now - i.at < IDEAS_STALE_MS
          ? [{ card: i.card, text: i.text, at: i.at }]
          : [],
      )
      this.#shown = doc.data.shown.slice(-IDEAS_SHOWN_KEEP)
      if (doc.data.writer !== undefined) this.#writer = doc.data.writer
    })()
    return this.#loaded
  }

  async #save(): Promise<void> {
    if (this.#d.save === undefined) return
    const doc: IdeaPoolDoc = {
      version: 1,
      ideas: this.#ideas,
      shown: this.#shown,
      ...(this.#writer !== undefined ? { writer: this.#writer } : {}),
    }
    await this.#d.save(doc).catch((err: unknown) => {
      this.#d.log?.warn('easy ideas not saved', { err: err instanceof Error ? err.message : String(err) })
    })
  }

  /** How many fresh ideas a card has. */
  count(card: EasyIdeaCard): number {
    const now = this.#d.now()
    return this.#ideas.filter((i) => i.card === card && now - i.at < IDEAS_STALE_MS).length
  }

  /**
   * What to write: while a card has nothing to show, a first few for each such card only (a short answer, so the cards
   * fill quickly; the first pick leaves them low, which tops them up); otherwise what each card needs to be full again
   * (cards that are not low need nothing).
   */
  #need(): { card: EasyIdeaCard; count: number }[] {
    const empty = EASY_IDEA_CARDS.filter((c) => this.count(c) === 0)
    if (empty.length > 0) return empty.map((card) => ({ card, count: IDEAS_FIRST }))
    const low = EASY_IDEA_CARDS.filter((c) => this.count(c) < IDEAS_LOW)
    if (low.length === 0) return []
    // Once anything is written, every card short of full is topped up in the same call.
    return EASY_IDEA_CARDS.map((card) => ({ card, count: IDEAS_PER_CARD - this.count(card) })).filter(
      (n) => n.count > 0,
    )
  }

  /** The ideas are being written now. */
  get writing(): boolean {
    return this.#writing !== null
  }

  /**
   * Start writing when a card is low (the running write when one is); `force` tries straight after a failure. Never
   * rejects: a failure is kept for the view.
   */
  async refill(force = false): Promise<void> {
    await this.#load()
    return this.#start(force)
  }

  /** refill once the pool is loaded: the write starts at once, so `writing` is true straight after. */
  #start(force: boolean): Promise<void> {
    if (this.#writing !== null) return this.#writing
    const now = this.#d.now()
    this.#ideas = this.#ideas.filter((i) => now - i.at < IDEAS_STALE_MS)
    const need = this.#need()
    if (need.length === 0) return Promise.resolve()
    if (!force && this.#failure !== null && now - this.#failure.at < IDEAS_RETRY_MS) return Promise.resolve()
    this.#writing = this.#write(need).finally(() => {
      this.#writing = null
    })
    return this.#writing
  }

  async #write(need: { card: EasyIdeaCard; count: number }[]): Promise<void> {
    try {
      const who = await this.#d.writer()
      if (who === null) throw new DimFactoryError('UNSUPPORTED', IDEAS_NO_VENDOR)
      const avoid = [...this.#ideas.map((i) => i.text), ...[...this.#shown].reverse().map((s) => s.key)]
      // A few more than needed: some may be dropped.
      const ask = need.map((n) => ({ card: n.card, count: n.count + 1 }))
      const [answer, packs] = await Promise.all([
        this.#d.write(ideasPrompt(ask, avoid), who),
        this.#d.packs(),
      ])
      const seen = new Set([...this.#ideas.map((i) => ideaKey(i.text)), ...this.#shown.map((s) => s.key)])
      const ideas = parseIdeasAnswer(answer.text, packs, seen)
      if (ideas === null || ideas.length === 0) throw new DimFactoryError('VALIDATION', IDEAS_BAD_ANSWER)
      const at = this.#d.now()
      const room = new Map(need.map((n) => [n.card, n.count]))
      for (const i of ideas) {
        const left = room.get(i.card) ?? 0
        if (left <= 0) continue
        room.set(i.card, left - 1)
        this.#ideas.push({ ...i, at })
      }
      this.#writer = { vendor: answer.vendor, model: answer.model, usd: who.usd }
      // A card the answer left with nothing says so (with Try again) instead of waiting for ever.
      this.#failure = EASY_IDEA_CARDS.some((c) => this.count(c) === 0)
        ? { reason: IDEAS_BAD_ANSWER, at: this.#d.now() }
        : null
      this.#d.log?.info('easy ideas written', {
        vendor: answer.vendor,
        model: answer.model,
        ideas: ideas.length,
      })
      await this.#save()
    } catch (err) {
      this.#failure = { reason: failureReason(err), at: this.#d.now() }
      this.#d.log?.warn('easy ideas not written', {
        code: err instanceof DimFactoryError ? err.code : 'INTERNAL',
      })
    }
  }

  /** Take the oldest fresh idea of each card named (cards with none are left out), and remember them as shown. */
  #take(cards: readonly EasyIdeaCard[]): EasyIdea[] {
    const now = this.#d.now()
    const out: EasyIdea[] = []
    for (const card of cards) {
      const at = this.#ideas.findIndex((i) => i.card === card && now - i.at < IDEAS_STALE_MS)
      if (at < 0) continue
      const [idea] = this.#ideas.splice(at, 1)
      if (idea === undefined) continue
      out.push({ card: idea.card, text: idea.text })
      this.#shown.push({ key: ideaKey(idea.text), at: now })
    }
    if (this.#shown.length > IDEAS_SHOWN_KEEP) this.#shown = this.#shown.slice(-IDEAS_SHOWN_KEEP)
    return out
  }

  /** `easy.ideas`: a fresh idea for each card named, writing more in the background (and waiting for them if asked). */
  async ideas(req: EasyIdeasRequest = {}): Promise<EasyIdeasView> {
    await this.#load()
    const cards = req.cards ?? [...EASY_IDEA_CARDS]
    const taken = this.#take(cards)
    let missing = cards.filter((c) => !taken.some((t) => t.card === c))
    const writing = this.#start(req.retry === true)
    if (req.wait === true && missing.length > 0) {
      await writing
      taken.push(...this.#take(missing))
      missing = cards.filter((c) => !taken.some((t) => t.card === c))
      // What was just taken leaves cards low: write again in the background.
      void this.#start(false)
    }
    if (taken.length > 0) await this.#save()
    const status =
      this.#writing !== null ? 'loading' : this.#failure !== null && missing.length > 0 ? 'failed' : 'ready'
    return {
      ideas: cards.flatMap((c) => taken.filter((t) => t.card === c)),
      status,
      ...(status === 'failed' && this.#failure !== null ? { reason: this.#failure.reason } : {}),
      ...(this.#writer !== undefined ? { writer: this.#writer } : {}),
    }
  }
}
