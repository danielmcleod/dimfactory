// Codex app-server reuse (reuseAppServer): a clean pass unsubscribes its thread and leaves its process to the run's
// next pass with the same launch, which skips the spawn and the handshake; `prewarm` starts one early; `release`
// closes what is left. A refused unsubscribe or another run never reuses a process.
import { describe, expect, it } from 'vitest'
import type { StartOptions } from '../../../../src/core/adapters/types.ts'
import type { Op } from './helpers.ts'
import { checkInvariants, drive, eventsOf, fakeCodex, fakeSetup, scenario, tempDir } from './helpers.ts'

const THREAD_1 = '019a1c3e-5b2f-7c41-9d8e-0a1b2c3d4e01'
const THREAD_2 = '019a1c3e-5b2f-7c41-9d8e-0a1b2c3d4e02'
const APP_SERVER = { argvIncludes: ['app-server', '--listen'] }

const startOptions = (cwd: string, o: Partial<StartOptions> = {}): StartOptions => ({
  runId: 'run-pool',
  step: 'implement',
  cwd,
  prompt: 'Add a --version flag.',
  mode: 'autoedit',
  planNative: false,
  allowRules: [],
  askTimeoutMs: 600_000,
  trustFolder: false,
  ...o,
})

const handshake: Op[] = [
  { op: 'rpcExpect', method: 'initialize', kind: 'request', as: 'init' },
  {
    op: 'rpcResult',
    id: '$init',
    result: { userAgent: 'fake', codexHome: '/h', platformFamily: 'unix', platformOs: 'linux' },
  },
  { op: 'rpcExpect', method: 'initialized', kind: 'notification' },
]

/** thread/start → turn/start → the turn's answer, on `thread`. */
const WRITE = { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
const pass = (thread: string, n: number, sandbox: Record<string, unknown> = WRITE): Op[] => [
  { op: 'rpcExpect', method: 'thread/start', as: `ts${n}` },
  {
    op: 'rpcResult',
    id: `$ts${n}`,
    result: {
      thread: { id: thread },
      model: 'gpt-5.6-terra',
      modelProvider: 'openai',
      cwd: '/w',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox,
    },
  },
  { op: 'rpcExpect', method: 'turn/start', as: `tu${n}`, params: { threadId: thread } },
  { op: 'rpcResult', id: `$tu${n}`, result: { turn: { id: `turn-${n}`, status: 'inProgress' } } },
  {
    op: 'stdout',
    json: {
      method: 'item/agentMessage/delta',
      params: { threadId: thread, turnId: `turn-${n}`, itemId: `m${n}`, delta: `Done ${n}.` },
    },
  },
  {
    op: 'stdout',
    json: {
      method: 'turn/completed',
      params: { threadId: thread, turn: { id: `turn-${n}`, items: [], status: 'completed', error: null } },
    },
  },
]

const unsubscribe = (thread: string, n: number): Op[] => [
  { op: 'rpcExpect', method: 'thread/unsubscribe', as: `un${n}`, params: { threadId: thread } },
  { op: 'rpcResult', id: `$un${n}`, result: { status: 'unsubscribed' } },
]

const closeOps: Op[] = [{ op: 'expectEof' }, { op: 'rpcDrained' }, { op: 'exit', code: 0 }]

const appServerStarts = (entries: Record<string, unknown>[]): number =>
  entries.filter(
    (e) =>
      e['kind'] === 'start' && Array.isArray(e['argv']) && (e['argv'] as string[]).includes('app-server'),
  ).length

const errorsOf = (entries: Record<string, unknown>[]): Record<string, unknown>[] =>
  entries.filter((e) => e['kind'] === 'error')

describe('Codex app-server reuse', () => {
  it("a clean pass's process serves the run's next pass: one spawn, one handshake, two threads", async () => {
    const setup = await fakeSetup()
    const dir = scenario([
      {
        match: APP_SERVER,
        script: [
          ...handshake,
          ...pass(THREAD_1, 1),
          ...unsubscribe(THREAD_1, 1),
          ...pass(THREAD_2, 2),
          ...unsubscribe(THREAD_2, 2),
          ...closeOps,
        ],
      },
    ])
    const fake = fakeCodex(setup, dir, { adapter: { reuseAppServer: true } })
    const cwd = tempDir('codex-cwd-')
    const first = await drive(fake.adapter, startOptions(cwd))
    checkInvariants(first, { readOnly: false })
    expect(eventsOf(first.entries).at(-1)).toMatchObject({ type: 'done', result: 'Done 1.' })
    expect(first.exit).toMatchObject({ code: 0, signal: null, sawTerminal: true })
    expect(first.handle.sessionId()).toBe(THREAD_1)
    // A stop after the pass is over leaves the process alone (it waits for the next pass).
    await fake.adapter.stop(first.handle, 'user')

    const second = await drive(fake.adapter, startOptions(cwd, { step: 'fix', prompt: 'Fix it.' }))
    checkInvariants(second, { readOnly: false })
    expect(eventsOf(second.entries).at(-1)).toMatchObject({ type: 'done', result: 'Done 2.' })
    expect(second.handle.sessionId()).toBe(THREAD_2)
    // Each pass sees only its own thread's events.
    expect(JSON.stringify(second.entries)).not.toContain('Done 1.')

    await fake.adapter.release?.('run-pool')
    await new Promise((r) => setTimeout(r, 500))
    const log = fake.logEntries()
    expect(errorsOf(log)).toEqual([])
    expect(appServerStarts(log)).toBe(1)
    const methods = fake.stdinLines().map((m) => (m as { method?: string }).method)
    expect(methods.filter((m) => m === 'initialize')).toHaveLength(1)
    expect(log.some((e) => e['kind'] === 'exit')).toBe(true)
  }, 60_000)

  it("a failure is not explained by what an earlier pass's stderr said", async () => {
    const setup = await fakeSetup()
    const dir = scenario([
      {
        match: APP_SERVER,
        script: [
          ...handshake,
          { op: 'stderr', line: 'ERROR otel: export failed: 401 Unauthorized' },
          ...pass(THREAD_1, 1),
          ...unsubscribe(THREAD_1, 1),
          ...pass(THREAD_2, 2).slice(0, 4),
          { op: 'stderr', line: 'thread main panicked' },
          { op: 'exit', code: 1 },
        ],
      },
    ])
    const fake = fakeCodex(setup, dir, { adapter: { reuseAppServer: true } })
    const cwd = tempDir('codex-cwd-')
    const first = await drive(fake.adapter, startOptions(cwd))
    expect(eventsOf(first.entries).at(-1)).toMatchObject({ type: 'done', result: 'Done 1.' })
    const second = await drive(fake.adapter, startOptions(cwd))
    expect(appServerStarts(fake.logEntries())).toBe(1)
    const last = eventsOf(second.entries).at(-1)
    expect(last).toMatchObject({ type: 'error', fatal: true })
    expect(JSON.stringify(last)).toContain('panicked')
    expect(JSON.stringify(last)).not.toContain('401')
  }, 60_000)

  it('prewarm starts the process and its handshake; the pass that follows takes it', async () => {
    const setup = await fakeSetup()
    const dir = scenario([
      {
        match: APP_SERVER,
        script: [
          ...handshake,
          ...pass(THREAD_1, 1, { type: 'readOnly' }),
          ...unsubscribe(THREAD_1, 1),
          ...closeOps,
        ],
      },
    ])
    const fake = fakeCodex(setup, dir, { adapter: { reuseAppServer: true } })
    const o = startOptions(tempDir('codex-cwd-'), { step: 'review', mode: 'readonly' })
    fake.adapter.prewarm?.({ ...o, prompt: '' })
    // The handshake runs before the pass starts.
    for (let i = 0; i < 100; i++) {
      if (fake.stdinLines().some((m) => (m as { method?: string }).method === 'initialized')) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(fake.stdinLines().map((m) => (m as { method?: string }).method)).toEqual([
      'initialize',
      'initialized',
    ])
    // The read-only pass's own options (not the prewarm's empty prompt) reach the turn.
    const d = await drive(fake.adapter, o)
    expect(eventsOf(d.entries).at(-1)).toMatchObject({ type: 'done', result: 'Done 1.' })
    const turn = fake.stdinLines().find((m) => (m as { method?: string }).method === 'turn/start') as {
      params?: { input?: { text?: string }[] }
    }
    expect(turn.params?.input?.[0]?.text).toBe(o.prompt)
    await fake.adapter.release?.('run-pool')
    await new Promise((r) => setTimeout(r, 500))
    expect(errorsOf(fake.logEntries())).toEqual([])
    expect(appServerStarts(fake.logEntries())).toBe(1)
  }, 60_000)

  it('another run or a refused unsubscribe gets a new process', async () => {
    const setup = await fakeSetup()
    const refused: Op[] = [
      { op: 'rpcExpect', method: 'thread/unsubscribe', as: 'un' },
      { op: 'rpcError', id: '$un', error: { code: -32601, message: 'method not found' } },
    ]
    const dir = scenario([
      // Run A, pass 1: unsubscribe refused, so the process closes.
      { match: APP_SERVER, script: [...handshake, ...pass(THREAD_1, 1), ...refused, ...closeOps] },
      // Run A, pass 2: a new process, given back; run B's pass does not take it.
      {
        match: APP_SERVER,
        script: [...handshake, ...pass(THREAD_2, 2), ...unsubscribe(THREAD_2, 2), ...closeOps],
      },
      {
        match: APP_SERVER,
        script: [...handshake, ...pass(THREAD_1, 3), ...unsubscribe(THREAD_1, 3), ...closeOps],
      },
    ])
    const fake = fakeCodex(setup, dir, {
      adapter: { reuseAppServer: true, vendorEnv: { FAKE_CLI_STATE: tempDir('codex-state-') } },
    })
    const cwd = tempDir('codex-cwd-')
    const a1 = await drive(fake.adapter, startOptions(cwd))
    expect(eventsOf(a1.entries).at(-1)).toMatchObject({ type: 'done' })
    const a2 = await drive(fake.adapter, startOptions(cwd))
    expect(eventsOf(a2.entries).at(-1)).toMatchObject({ type: 'done', result: 'Done 2.' })
    const b = await drive(fake.adapter, startOptions(cwd, { runId: 'run-other' }))
    expect(eventsOf(b.entries).at(-1)).toMatchObject({ type: 'done', result: 'Done 3.' })
    await fake.adapter.release?.('run-pool')
    await fake.adapter.release?.('run-other')
    await new Promise((r) => setTimeout(r, 500))
    const log = fake.logEntries()
    expect(errorsOf(log)).toEqual([])
    expect(appServerStarts(log)).toBe(3)
    const pids = new Set(
      log
        .filter((e) => e['kind'] === 'start' && JSON.stringify(e['argv']).includes('app-server'))
        .map((e) => e['pid']),
    )
    expect(log.filter((e) => e['kind'] === 'exit' && pids.has(e['pid']))).toHaveLength(3)
  }, 90_000)

  it('without reuseAppServer every pass closes its process as before (no unsubscribe)', async () => {
    const setup = await fakeSetup()
    const dir = scenario([{ match: APP_SERVER, script: [...handshake, ...pass(THREAD_1, 1), ...closeOps] }])
    const fake = fakeCodex(setup, dir)
    const d = await drive(fake.adapter, startOptions(tempDir('codex-cwd-')))
    expect(eventsOf(d.entries).at(-1)).toMatchObject({ type: 'done' })
    expect(errorsOf(fake.logEntries())).toEqual([])
    expect(fake.stdinLines().map((m) => (m as { method?: string }).method)).not.toContain(
      'thread/unsubscribe',
    )
  }, 60_000)
})
