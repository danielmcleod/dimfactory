// Flow runs in what the app asks of every run, through a real core and the fake Claude:
//   - while a Flow run holds the folder, a finished classic run's changes there cannot be reverted
//   - its question is in the attention list, can be answered from outside its page (a notification) and outlasts a sleep
//     longer than its expiry
//   - its notifications reach the host once each, and none again after a restart; a Deny can be undone
//   - retention waits while it works
//   - a queued run names the run it now waits for once the one before it ended
//   - one that ended before its index line was written gets that line at the next start
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core, CoreNotification, CreateCoreOptions } from '../../../src/core/app-core.ts'
import { createCore, isStaleAsk } from '../../../src/core/app-core.ts'
import type { FlowController } from '../../../src/core/flow/controller.ts'
import type { FlowRunState } from '../../../src/core/flow/types.ts'
import type { Logger } from '../../../src/core/log.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import type { RunSummary } from '../../../src/shared/run.ts'
import { cleanup, hermeticEnv, makeHome, makeSandbox, makeScenario } from '../run/scenario.ts'
import type { ScenarioSpec } from '../run/scenario.ts'
import { workflowOf, writeAgent, writeWorkflowFile } from './flow-scenario.ts'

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

const over = (s: { status: string }): boolean =>
  s.status === 'completed' || s.status === 'cancelled' || s.status === 'failed'

async function until(pred: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 60_000
  while (!pred()) {
    if (Date.now() > end) throw new Error(`never: ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

interface World {
  core: Core
  home: string
  folder: string
}

async function open(home: string, o: Partial<CreateCoreOptions> = {}): Promise<Core> {
  const core = await createCore({
    home,
    host: { kind: 'app' },
    env: hermeticEnv({ DIM_FACTORY_E2E: '1' }),
    ...o,
  })
  cores.push(core)
  return core
}

/** A home with the Flow workflow `one-step` (one editing agent). */
async function boot(spec: ScenarioSpec, o: Partial<CreateCoreOptions> = {}): Promise<World> {
  const sc = await makeScenario(spec)
  const { home } = await makeHome(sc)
  const folder = makeSandbox()
  dirs.push(home, sc.dir, folder)
  writeAgent(home, { id: 'writer', name: 'Writer', role: 'implement' }, '{{task}}\n')
  writeWorkflowFile(
    home,
    workflowOf(
      'one-step',
      [
        { id: 'start', kind: 'start' },
        { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'writer'],
        ['writer', 'end'],
      ],
    ),
  )
  return { core: await open(home, o), home, folder }
}

async function startFlow(w: World): Promise<FlowController> {
  const { runId } = value(
    await w.core.invoke('runs.start', {
      folder: w.folder,
      task: 'add a flag',
      overrides: { profile: 'claude-only' },
      workflow: 'one-step',
    }),
  )
  const c = w.core.flowController(runId)
  if (c === undefined) throw new Error('no Flow controller')
  return c
}

const asks = (s: FlowRunState) => Object.values(s.insts).flatMap((i) => i.step?.asks ?? [])
const live = (s: FlowRunState): boolean => Object.values(s.insts).some((i) => i.step?.proc?.live === true)

const write = { path: 'src/version.ts', content: 'export const version = "0.1.0"\n' }

describe('a Flow run beside the others', () => {
  it('holds its folder against a revert; its question needs the user and outlasts a sleep', async () => {
    const w = await boot({
      plan: { recording: 'C06-plan-native-host' },
      implement: [{ recording: 'C08a-session-id-implement', write }, { recording: 'C04a-ask-allow' }],
    })
    const { core } = w
    const classic = value(
      await core.invoke('runs.start', {
        folder: w.folder,
        task: 'add a --version flag',
        overrides: { profile: 'claude-only', gates: { afterPlan: false } },
      }),
    )
    const cc = core.controller(classic.runId)
    if (cc === undefined) throw new Error('no controller')
    // C03's PowerShell ask, as a user would answer it.
    cc.subscribe((s) => {
      for (const a of Object.values(s.steps).flatMap((x) => x.asks))
        void core.invoke('asks.answer', { runId: s.runId, requestId: a.requestId, decision: 'allow' })
    })
    expect((await cc.waitFor(over, 120_000)).status).toBe('completed')
    await cc.settle(15_000)

    const c = await startFlow(w)
    const s = await c.waitFor((x) => asks(x).length > 0 || over(x), 60_000)
    const ask = asks(s)[0]
    if (ask === undefined) throw new Error(`no ask; run ${s.status}`)
    const { requestId } = ask

    const busy = await core.invoke('diff.revert', { runId: classic.runId, paths: 'all' })
    expect(busy.ok ? 'reverted' : busy.error).toMatchObject({
      code: 'FOLDER_BUSY',
      message: expect.stringContaining(`Run #${s.displayNo} is using this folder.`) as string,
    })
    expect(readFileSync(join(w.folder, write.path), 'utf8')).toBe(write.content)

    expect(core.attention().needsYou).toBe(1)
    expect(core.attention().items).toMatchObject([{ kind: 'ask', runId: c.runId, ask: { requestId } }])

    const { askMs } = s.config.timeouts
    await core.power('suspend')
    value(await core.advanceClock(askMs + 60_000))
    expect(asks(c.state)).toHaveLength(1)
    await core.power('resume')
    expect(asks(c.state)[0]?.expiresAt).toBeGreaterThanOrEqual(ask.expiresAt + askMs + 60_000)
    expect(core.askPending(c.runId, requestId)).toBe(true)

    value(await core.answerAsk({ runId: c.runId, requestId, decision: 'allow' }))
    expect(isStaleAsk(await core.answerAsk({ runId: c.runId, requestId, decision: 'deny' }))).toBe(true)
    // C04a's second question, answered on the run's page.
    const second = await c.waitFor((x) => asks(x).length > 0 || over(x), 60_000)
    const next = asks(second)[0]?.requestId as string
    value(await core.invoke('asks.answer', { runId: c.runId, requestId: next, decision: 'allow' }))
    expect((await c.waitFor(over, 60_000)).status).toBe('completed')
    await c.settle(15_000)
    expect(core.attention()).toEqual({ needsYou: 0, items: [] })
    expect(value(await core.invoke('diff.revert', { runId: classic.runId, paths: 'all' })).deleted).toEqual([
      write.path,
    ])
  }, 300_000)

  it('tells the host of a question, a failure and the end, once each; a Deny can be undone', async () => {
    const notes: CoreNotification[] = []
    const host = { kind: 'app' as const, notify: (n: CoreNotification) => void notes.push(n) }
    const w = await boot(
      { implement: [{ recording: 'C09b-logged-out' }, { recording: 'C04a-ask-allow' }] },
      { host },
    )
    const first = await startFlow(w)
    const failed = await first.waitFor((x) => x.cards.length > 0 || over(x), 60_000)
    await first.settle(15_000)
    expect(notes.map((n) => n.kind)).toEqual(['failed'])
    expect(notes[0]).toMatchObject({ runId: first.runId, failed: { step: 'implement' } })
    const cardId = failed.cards[0]?.view.id as string

    // The next start: the card is still open, and nothing is told twice.
    await cores.pop()?.shutdown()
    const core = await open(w.home, { host })
    const c = core.flowController(first.runId)
    if (c === undefined) throw new Error('the Flow run was not reopened')
    await c.settle(15_000)
    expect(c.state.cards.map((x) => x.view.id)).toEqual([cardId])
    expect(notes).toHaveLength(1)
    expect(core.recovery.paused).toEqual([])

    value(await core.invoke('cards.resolve', { runId: c.runId, cardId, choiceId: 'retry' }))
    const s = await c.waitFor((x) => asks(x).length > 0 || over(x), 60_000)
    const requestId = asks(s)[0]?.requestId as string
    expect(notes.at(-1)).toMatchObject({ kind: 'ask', requestId, ask: { requestId, vendor: 'claude' } })
    const deny = { runId: c.runId, requestId, decision: 'deny' as const, graceMs: 5_000 }
    value(await core.invoke('asks.answer', deny))
    expect(core.askPending(c.runId, requestId)).toBe(false)
    expect(core.attention().needsYou).toBe(0)
    value(await core.invoke('asks.undo', { runId: c.runId, requestId }))
    expect(core.askPending(c.runId, requestId)).toBe(true)
    value(await core.advanceClock(6_000))
    expect(asks(c.state)).toHaveLength(1)
    value(await core.invoke('asks.answer', { runId: c.runId, requestId, decision: 'allow' }))
    const second = await c.waitFor((x) => asks(x).length > 0 || over(x), 60_000)
    const next = asks(second)[0]?.requestId as string
    value(await core.invoke('asks.answer', { runId: c.runId, requestId: next, decision: 'allow' }))
    expect((await c.waitFor(over, 60_000)).status).toBe('completed')
    await c.settle(15_000)
    expect(notes.map((n) => n.kind)).toEqual(['failed', 'ask', 'ask', 'completed'])
    expect(notes.at(-1)?.completed?.outcome).toBe(c.state.outcome)
  }, 240_000)

  it('retention waits while it works', async () => {
    let passes = 0
    const log: Logger = {
      debug: () => undefined,
      info: (msg) => {
        if (msg === 'retention pass') passes += 1
      },
      warn: () => undefined,
      error: () => undefined,
      child: () => log,
      flush: () => Promise.resolve(),
    }
    const w = await boot(
      { implement: [{ recording: 'C08a-session-id-implement', delayMs: 60_000 }] },
      { host: { kind: 'app', log }, retention: { bootDelayMs: 100, intervalMs: 100 } },
    )
    await until(() => passes > 0, 'a pass while idle')
    const c = await startFlow(w)
    await c.waitFor(live, 60_000)
    // One may have begun just before.
    await new Promise((r) => setTimeout(r, 500))
    const before = passes
    await new Promise((r) => setTimeout(r, 2_000))
    expect(live(c.state)).toBe(true)
    expect(passes).toBe(before)
  }, 180_000)

  it('the queue: a stop takes a run out of it, and the next one names the run it waits for now', async () => {
    const slow = { recording: 'C08a-session-id-implement', delayMs: 60_000 }
    const w = await boot({ implement: [slow, slow] })
    const a = await startFlow(w)
    await a.waitFor(live, 60_000)
    const b = await startFlow(w)
    const c = await startFlow(w)
    const d = await startFlow(w)
    await until(() => w.core.summary(d.runId)?.blockedBy !== undefined, 'the last one is queued')
    const names = w.core.summary(d.runId)?.blockedBy
    value(await b.command({ kind: 'stop' }))
    expect(b.state.status).toBe('cancelled')
    value(await a.command({ kind: 'stop' }))
    await c.waitFor(live, 60_000)
    await until(() => w.core.summary(d.runId)?.blockedBy === c.runId, 'the last one names the one that works')
    expect(names).not.toBe(c.runId)
  }, 180_000)

  it('one that ended before its index line was written is over at the next start', async () => {
    const w = await boot({ implement: [{ recording: 'C08a-session-id-implement' }] })
    const c = await startFlow(w)
    const end = await c.waitFor(over, 60_000)
    expect(end.status).toBe('completed')
    await c.settle(15_000)
    await cores.pop()?.shutdown()
    // The line as it was while the run worked.
    const file = join(w.home, 'runs', 'index.jsonl')
    const last = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { op: string; s?: RunSummary })
      .filter((x) => x.op === 'put' && x.s?.runId === c.runId)
      .at(-1)?.s as RunSummary
    const { endedAt: _e, outcome: _o, ...rest } = last
    writeFileSync(file, `${JSON.stringify({ v: 1, op: 'put', s: { ...rest, status: 'running' } })}\n`)
    const core = await open(w.home)
    await until(() => core.summary(c.runId)?.status === 'completed', 'the line is written')
  }, 180_000)
})
