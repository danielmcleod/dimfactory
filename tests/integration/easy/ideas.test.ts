// The ideas on Easy's "Need an idea?" cards, written in the background, end to end on Claude (the real adapter spawning
// the fake CLI): one read-only, ephemeral call in a Dim Factory-owned folder under `tmp/easy-ideas` (removed after), the
// ideas prompt as its message, the answer checked and kept in the pool's file, and a pool started from that file that
// has ideas at once with no call. The run scenarios answer such a call by its folder alone, so it never takes the entry
// of another read-only pass.
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdapterRegistry } from '../../../src/core/adapters/registry.ts'
import { readOnlyAnswer } from '../../../src/core/brief/suggest.ts'
import type { SuggestDeps } from '../../../src/core/brief/suggest.ts'
import {
  IDEAS_FIRST,
  IDEAS_LABEL,
  IDEAS_NO_VENDOR,
  IDEAS_PER_CARD,
  IdeaPool,
} from '../../../src/core/easy/ideas.ts'
import type { IdeaPoolDeps } from '../../../src/core/easy/ideas.ts'
import { homePaths } from '../../../src/core/home.ts'
import { readBuiltinPacks } from '../../../src/core/packs/load.ts'
import { readJsonFile, writeJsonAtomic } from '../../../src/core/store/atomic.ts'
import { EASY_IDEA_CARDS } from '../../../src/shared/easy.ts'
import { fakeAdapter, fakeSetup, flagValue } from '../adapters/helpers.ts'
import { makeScenario } from '../run/scenario.ts'
import { IDEAS_BY_CARD } from './ideas-fixture.ts'

interface LogEntry {
  pid: number
  kind: string
  argv?: string[]
  cwd?: string
  line?: string
  script?: string
}

const packs = readBuiltinPacks().map((v) => v.pack)
const norm = (p: string): string => p.replace(/[\\/]+/g, '/').toLowerCase()

const readLog = (file: string): LogEntry[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as LogEntry)
    : []

function promptOf(log: LogEntry[], pid: number | undefined): string {
  const frame = log
    .filter((e) => e.pid === pid && e.kind === 'stdin')
    .map((e) => JSON.parse(e.line ?? '{}') as { type?: string; message?: { content?: { text?: string }[] } })
    .find((f) => f.type === 'user')
  return frame?.message?.content?.[0]?.text ?? ''
}

async function setup(spec: Parameters<typeof makeScenario>[0] = {}): Promise<{
  deps: SuggestDeps
  home: string
  log: string
}> {
  const fs = await fakeSetup()
  const s = await makeScenario(spec)
  const registry = new AdapterRegistry()
  registry.register(fakeAdapter(fs, { vendorEnv: s.env }))
  const home = mkdtempSync(join(tmpdir(), 'card-ideas-home-'))
  return { deps: { home, registry, isReady: () => Promise.resolve(true) }, home, log: s.log }
}

function pool(deps: SuggestDeps, file: string): IdeaPool {
  const d: IdeaPoolDeps = {
    now: Date.now,
    packs: () => Promise.resolve(packs),
    writer: () => Promise.resolve({ vendor: 'claude', model: 'haiku', usd: 0.004 }),
    write: (prompt, who) =>
      readOnlyAnswer(deps, {
        vendor: who.vendor,
        model: who.model,
        prompt,
        area: 'easy-ideas',
        label: IDEAS_LABEL,
        noVendor: IDEAS_NO_VENDOR,
      }),
    load: async () => {
      const r = await readJsonFile(file)
      return r.kind === 'ok' ? r.value : null
    },
    save: (doc) => writeJsonAtomic(file, doc),
  }
  return new IdeaPool(d)
}

describe("Easy's card ideas on Claude (fake CLI)", () => {
  it('one read-only call in its own folder writes them; the pool keeps them; a new pool starts from its file', async () => {
    const { deps, home, log: logFile } = await setup()
    const file = join(home, 'ideas.json')
    const p = pool(deps, file)
    const first = await p.ideas({ wait: true })
    // Every card has its idea; the pick left the cards low, so the top-up is being written.
    expect(first.status).toBe('loading')
    expect(first.ideas.map((i) => i.text)).toEqual(EASY_IDEA_CARDS.map((c) => IDEAS_BY_CARD[c][0]))
    await p.refill()

    const log = readLog(logFile)
    const starts = log.filter((e) => e.kind === 'start' && e.argv?.includes('--permission-prompts'))
    expect(starts).toHaveLength(2)
    const start = starts[0]
    expect(flagValue(start?.argv ?? [], '--permission-mode')).toBe('dontAsk')
    expect(flagValue(start?.argv ?? [], '--model')).toBe('haiku')
    expect(start?.argv).toContain('--no-session-persistence')
    const cwd = start?.cwd ?? ''
    const owned = norm(join(realpathSync.native(homePaths(home).tmpDir), 'easy-ideas'))
    expect(norm(cwd).startsWith(`${owned}/`)).toBe(true)
    expect(existsSync(cwd)).toBe(false)
    const prompt = promptOf(log, start?.pid)
    // The first call is short: a first few for each card, so the cards fill quickly.
    for (const c of EASY_IDEA_CARDS) expect(prompt).toContain(`- ${c}: ${IDEAS_FIRST + 1}`)

    // The file holds the rest and what was shown; a new pool (the next start of the app) has ideas with no call.
    const saved = (await readJsonFile(file)) as {
      kind: string
      value: { ideas: unknown[]; shown: unknown[] }
    }
    expect(saved.value.ideas).toHaveLength(EASY_IDEA_CARDS.length * IDEAS_PER_CARD)
    expect(saved.value.shown).toHaveLength(EASY_IDEA_CARDS.length)
    const next = await pool(deps, file).ideas()
    expect(next.status).toBe('ready')
    expect(next.ideas.map((i) => i.text)).toEqual(EASY_IDEA_CARDS.map((c) => IDEAS_BY_CARD[c][1]))
    expect(
      readLog(logFile).filter((e) => e.kind === 'start' && e.argv?.includes('--permission-prompts')),
    ).toHaveLength(2)
  })

  it("the run scenario answers an idea call by its folder, and another pass's read-only call as before", async () => {
    const { deps } = await setup()
    // A read-only call elsewhere on the same model takes the reviewer's entry, not the ideas.
    const other = await readOnlyAnswer(deps, {
      vendor: 'claude',
      model: 'sonnet',
      prompt: 'Review this.',
      area: 'easy-think',
      label: 'Review',
      noVendor: IDEAS_NO_VENDOR,
    })
    expect(other.text.trim()).toBe('NO FINDINGS')
    const ideas = await readOnlyAnswer(deps, {
      vendor: 'claude',
      model: 'sonnet',
      prompt: 'Write ideas.',
      area: 'easy-ideas',
      label: IDEAS_LABEL,
      noVendor: IDEAS_NO_VENDOR,
    })
    expect(ideas.text).toContain('"ideas"')
  })

  it('a scenario with no ideas fails the call, and the pool says why', async () => {
    const { deps, home } = await setup({ ideas: 'Sorry, no ideas.' })
    const r = await pool(deps, join(home, 'ideas.json')).ideas({ wait: true })
    expect(r).toEqual({ ideas: [], status: 'failed', reason: 'The ideas that came back could not be used.' })
  })
})
