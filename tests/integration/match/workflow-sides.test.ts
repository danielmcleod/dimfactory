// A Head to head whose sides name different workflows, through a real core (the fake Claude): side A's workflow asks
// questions (Clarify on), side B's does not. The sides share nothing, so side B starts at once and never asks, side A
// asks for itself; each run uses and records its own workflow, the record keeps both, and the match's view says which
// workflow each side ran.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import { readMatch } from '../../../src/core/match/store.ts'
import { homePaths } from '../../../src/core/home.ts'
import type { RunState } from '../../../src/core/supervisor/types.ts'
import type { RunOverrides } from '../../../src/shared/config-schema.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import { MATCH_TEXT } from '../../../src/shared/match.ts'
import type { CardView } from '../../../src/shared/run.ts'
import { builtinWorkflow } from '../../../src/shared/workflow.ts'
import { cleanup, hermeticEnv, makeHome, makeSandbox, makeScenario, stdinByScript } from '../run/scenario.ts'

const cores: Core[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.shutdown()
  cleanup(...dirs.splice(0))
})

function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  return r.value
}

const VERSION = 'export const version = "1.0.0"\n'
const QUESTIONS = {
  questions: [
    {
      question: 'Which output format should --version print?',
      options: ['Just the number', 'Name and number'],
    },
  ],
}
const FENCED = `One choice changes the plan.\n\n\`\`\`json\n${JSON.stringify(QUESTIONS)}\n\`\`\``

const overrides: RunOverrides = {
  profile: 'claude-only',
  gates: { afterPlan: false, beforeFix: false },
  isolation: { worktree: { install: 'never' } },
  verify: { enabled: false },
}

const hasCard =
  (kind: CardView['kind']) =>
  (s: RunState): boolean =>
    s.cards.some((c) => c.view.kind === kind)

const userText = (line: string): string => {
  const v = JSON.parse(line) as { type?: string; message?: { content?: { text?: string }[] } }
  return v.type === 'user' ? (v.message?.content?.[0]?.text ?? '') : ''
}

describe('Head to head with a workflow on each side (core + fake Claude)', () => {
  it('sides on different workflows ask and research for themselves, start together, and record their workflow', async () => {
    const sc = await makeScenario({
      clarify: [{ recording: 'C02-review-shape', text: FENCED }],
      plan: [{ recording: 'C06-plan-native-host' }, { recording: 'C06-plan-native-host' }],
      implement: [
        { recording: 'C08a-session-id-implement', write: { path: 'src/version.ts', content: VERSION } },
        { recording: 'C08a-session-id-implement', write: { path: 'src/version.ts', content: VERSION } },
      ],
    })
    const { home } = await makeHome(sc)
    // Side A's workflow asks questions; side B's is the Built-in, which (with these settings) does not.
    const asker = { ...builtinWorkflow(), id: 'asker', name: 'Asks first', basedOn: 'builtin' }
    ;(asker.nodes.find((n) => n.id === 'clarify') as { state: string }).state = 'on'
    mkdirSync(join(home, 'workflows'), { recursive: true })
    writeFileSync(join(home, 'workflows', 'asker.json'), JSON.stringify(asker, null, 2))
    const folder = makeSandbox({ git: false })
    dirs.push(home, sc.dir, folder)
    const core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
    cores.push(core)

    const m = value(
      await core.invoke('matches.start', {
        folder,
        task: 'add a --version flag',
        overrides,
        // Clarify runs on side A's Plan model, which is how the fake tells it from the other read-only passes.
        sides: [
          { vendor: 'claude', model: 'haiku', workflow: 'asker' },
          { vendor: 'claude', model: 'opus', workflow: 'builtin' },
        ],
      }),
    )
    // Nothing to wait for: side B has its run at once.
    const bId = m.sides[1].runId ?? ''
    expect(bId).not.toBe('')
    const rec = await readMatch(homePaths(home), m.matchId)
    expect(rec?.pending).toBeUndefined()
    expect(rec?.shared).toBeUndefined()
    expect(rec?.sides.map((s) => s.contestant.workflow)).toEqual(['asker', 'builtin'])

    // Side A asks for itself.
    const a = core.controller(m.sides[0].runId)
    const asking = await a?.waitFor(hasCard('clarify'), 120_000)
    const card = asking?.cards.find((c) => c.view.kind === 'clarify')?.view
    value(
      await core.invoke('cards.resolve', {
        runId: m.sides[0].runId,
        cardId: card?.id ?? '',
        choiceId: 'answer',
        input: ['Name and number'],
      }),
    )
    const done = (s: RunState): boolean =>
      s.isolation?.finalize?.state === 'pending' || s.endedAt !== undefined
    const [sa, sb] = await Promise.all([
      a?.waitFor(done, 120_000),
      core.controller(bId)?.waitFor(done, 120_000),
    ])
    expect(sa?.workflow?.id).toBe('asker')
    expect(sb?.workflow?.id).toBe('builtin')
    // Side B never asked, and nothing was shared into it.
    expect(sb?.config.clarify).toBeUndefined()
    expect(sb?.steps.clarify.reason).not.toBe(MATCH_TEXT.sharedStep)
    expect(sb?.notes).not.toContain(MATCH_TEXT.sharedNote)
    const scripts = stdinByScript(sc.entries())
    expect(scripts.has('clarify-1.script.jsonl')).toBe(true)
    expect(scripts.has('clarify-2.script.jsonl')).toBe(false)
    const plans = ['plan-1.script.jsonl', 'plan-2.script.jsonl'].map(
      (p) => (scripts.get(p) ?? []).map(userText).find((x) => x !== '') ?? '',
    )
    expect(plans.filter((p) => p.includes('Answer: Name and number'))).toHaveLength(1)

    const view = value(await core.invoke('matches.get', { matchId: m.matchId }))
    expect(view.sides.map((s) => s.workflowUsed)).toEqual([
      { id: 'asker', name: 'Asks first' },
      { id: 'builtin', name: 'Built-in' },
    ])
    expect(view.waiting).toBe(false)
  }, 300_000)

  it('a rematch whose challenger names a workflow replays the run on it, from where it began', async () => {
    const sc = await makeScenario({
      plan: [{ recording: 'C06-plan-native-host' }, { recording: 'C06-plan-native-host' }],
      implement: [
        { recording: 'C08a-session-id-implement', write: { path: 'src/version.ts', content: VERSION } },
        { recording: 'C08a-session-id-implement', write: { path: 'src/version.ts', content: VERSION } },
      ],
    })
    const { home } = await makeHome(sc)
    const quiet = { ...builtinWorkflow(), id: 'quiet', name: 'No security', basedOn: 'builtin' }
    ;(quiet.nodes.find((n) => n.id === 'security') as { state: string }).state = 'off'
    mkdirSync(join(home, 'workflows'), { recursive: true })
    writeFileSync(join(home, 'workflows', 'quiet.json'), JSON.stringify(quiet, null, 2))
    const folder = makeSandbox({ git: false })
    dirs.push(home, sc.dir, folder)
    const core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
    cores.push(core)
    const ended = (s: RunState): boolean =>
      s.status === 'completed' || s.status === 'failed' || s.status === 'cancelled'

    const first = value(await core.invoke('runs.start', { folder, task: 'add a --version flag', overrides }))
    expect((await core.controller(first.runId)?.waitFor(ended, 120_000))?.status).toBe('completed')
    const m = value(
      await core.invoke('matches.rematch', {
        runId: first.runId,
        challenger: { vendor: 'claude', model: 'opus', workflow: 'quiet' },
      }),
    )
    const b = await core.controller(m.sides[1].runId ?? '')?.waitFor(ended, 120_000)
    expect(b?.status, JSON.stringify(b?.notes)).toBe('completed')
    expect(b?.workflow?.id).toBe('quiet')
    expect(b?.matchOf).toEqual({ matchId: m.matchId, side: 'b', rematch: true })
    expect(b?.isolation?.finalize?.state).toBe('kept')
    // Kept to be read, never offered to be applied.
    expect(b?.notes).toContain(MATCH_TEXT.notApplied)
    const rec = await readMatch(homePaths(home), m.matchId)
    expect(rec?.sides[1].contestant).toEqual({ vendor: 'claude', model: 'opus', workflow: 'quiet' })
  }, 300_000)
})
