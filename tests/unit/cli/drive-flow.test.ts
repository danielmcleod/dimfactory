// `dimf run` / `dimf resume` following a Flow run (cli/drive-flow.ts), over the Flow reducer alone (the unit driver) and
// a fake controller: a card's default is taken once per step and a step that fails again ends the run (exit 1), never in
// a loop; a card the policy leaves open leaves the run waiting (exit 5), once the steps beside it are done; a run queued
// behind one that does not work here says so (exit 5); Ctrl+C before the run could be followed still stops it, a second
// one within 2 s kills the vendor processes (exit 130); a step's questions are answered as --asks says.
import { describe, expect, it } from 'vitest'
import type { RunPolicy } from '@core/../cli/args.ts'
import { EarlyInterrupts } from '@core/../cli/drive.ts'
import { driveFlowRun } from '@core/../cli/drive-flow.ts'
import type { CliIo } from '@core/../cli/io.ts'
import type { RunPrinter } from '@core/../cli/render.ts'
import { EXIT } from '@core/../cli/session.ts'
import type { Core } from '@core/app-core.ts'
import type { FlowController } from '@core/flow/controller.ts'
import type { FlowCommand, FlowRunState } from '@core/flow/types.ts'
import { FlowDriver, node, wf } from '../flow/driver.ts'
import type { Stubs } from '../flow/driver.ts'

/** More commands than any of these runs needs: a loop fails the test instead of hanging it. */
const TOO_MANY = 30

/** Drain, letting every automatic retry's wait pass. */
function settle(d: FlowDriver): FlowDriver {
  d.drain()
  for (let i = 0; i < TOO_MANY; i++) {
    const retry = Object.entries(d.s.timers).find(([id]) => id.startsWith('retry|'))
    if (retry === undefined) return d
    d.send({ t: 'timer', id: retry[0], due: retry[1] })
    d.drain()
  }
  throw new Error('it retries for ever')
}

interface Driven {
  code: number
  lines: string[]
  commands: FlowCommand[]
  killed: number
}

async function drive(
  d: FlowDriver,
  policy: Partial<RunPolicy>,
  o: {
    core?: Partial<Record<'blockedBy' | 'status', string>>
    pressEarly?: boolean
    after?: (press: () => void) => void
    /** The run does not hear of its commands (it takes long to stop). */
    deaf?: boolean
  } = {},
): Promise<Driven> {
  const subs = new Set<(s: FlowRunState) => void>()
  const lines: string[] = []
  const commands: FlowCommand[] = []
  const publish = (): void => {
    settle(d)
    for (const fn of [...subs]) fn(d.s)
  }
  const flow = {
    get state() {
      return d.s
    },
    subscribe: (fn: (s: FlowRunState) => void) => {
      subs.add(fn)
      return () => subs.delete(fn)
    },
    command: async (cmd: FlowCommand) => {
      await Promise.resolve()
      commands.push(cmd)
      if (commands.length > TOO_MANY) throw new Error('the CLI loops')
      if (o.deaf === true) return { ok: true, value: undefined }
      d.send({ t: 'user', cmd })
      publish()
      return { ok: true, value: undefined }
    },
  } as unknown as FlowController
  let killed = 0
  const core = {
    clock: { now: () => d.now },
    killAll: async () => {
      await Promise.resolve()
      killed += 1
    },
    scheduler: {
      blockedBy: () => (o.core?.blockedBy !== undefined ? { runId: o.core.blockedBy } : undefined),
    },
    controller: () => undefined,
    flowController: () => (o.core?.status !== undefined ? { state: { status: o.core.status } } : undefined),
    summary: () => ({ displayNo: 7 }),
  } as unknown as Core
  const presses = new Set<() => void>()
  const io = {
    env: {},
    cwd: '/work',
    onInterrupt: (fn: () => void) => {
      presses.add(fn)
      return () => presses.delete(fn)
    },
  } as unknown as CliIo
  const printer = { line: (t: string) => lines.push(t), endLine: () => undefined } as unknown as RunPrinter
  const early = new EarlyInterrupts(io)
  if (o.pressEarly === true) for (const fn of [...presses]) fn()
  const p = driveFlowRun(
    core,
    flow,
    { gates: 'stop', cards: 'stop', asks: 'deny', tty: false, ...policy },
    io,
    printer,
    early,
  )
  if (o.after !== undefined) {
    await new Promise((r) => setTimeout(r, 5))
    o.after(() => {
      for (const fn of [...presses]) fn()
    })
    publish()
  }
  const code = await Promise.race([
    p,
    new Promise<number>((_r, reject) =>
      setTimeout(() => reject(new Error(`never ended:\n${lines.join('\n')}`)), 2000),
    ),
  ])
  return { code, lines, commands, killed }
}

const oneAgent = () =>
  wf(
    [node.start(), node.agent('a', 'writer'), node.end()],
    [
      ['start', 'a'],
      ['a', 'end'],
    ],
  )
const run = (stubs: Stubs): FlowDriver => settle(new FlowDriver(oneAgent(), stubs).run())

describe('a step that fails, with --cards default', () => {
  it('is retried once and then ends the run as failed (exit 1)', async () => {
    const d = run({ answer: () => ({ fail: true }) })
    const r = await drive(d, { cards: 'default' })
    expect(r.commands.map((c) => (c.kind === 'card' ? c.choiceId : c.kind))).toEqual(['retry', 'stop'])
    expect(d.s.status).toBe('failed')
    expect(r.code).toBe(EXIT.failed)
    expect(r.lines.some((l) => l.endsWith('it failed again after the default choice.'))).toBe(true)
  })

  it('goes on when the retry works (exit 0)', async () => {
    let failing = true
    const d = run({ answer: () => (failing ? { fail: true } : { text: 'ok' }) })
    failing = false
    const r = await drive(d, { cards: 'default' })
    expect(r.commands).toHaveLength(1)
    expect(r.code).toBe(EXIT.completed)
  })
})

describe('a card left open', () => {
  it('--cards stop: the run waits on it, nothing is cancelled (exit 5), and the way on is printed', async () => {
    const d = run({ answer: () => ({ fail: true }) })
    const r = await drive(d, { cards: 'stop' })
    expect(r.commands).toEqual([])
    expect(d.s.status).toBe('waiting')
    expect(r.code).toBe(EXIT.paused)
    expect(r.lines.at(-1)).toContain(`resume ${d.s.runId} --cards default`)
  })

  it('--gates stop: the same for a gate, which points to --gates approve', async () => {
    const w = wf(
      [node.start(), node.gate('g'), node.end()],
      [
        ['start', 'g'],
        ['g', 'end'],
      ],
    )
    const left = await drive(new FlowDriver(w).run(), { gates: 'stop', cards: 'default' })
    expect(left.code).toBe(EXIT.paused)
    expect(left.lines.at(-1)).toContain('--gates approve')
    expect((await drive(new FlowDriver(w).run(), { gates: 'approve' })).code).toBe(EXIT.completed)
  })

  it('waits for the step still working beside it', async () => {
    const w = wf(
      [node.start(), node.agent('a', 'reader'), node.agent('b', 'reader'), node.join('j', 'all'), node.end()],
      [
        ['start', 'a'],
        ['start', 'b'],
        ['a', 'j'],
        ['b', 'j'],
        ['j', 'end'],
      ],
    )
    const d = new FlowDriver(w, { answer: (i) => (i.node === 'a' ? { fail: true } : { hang: true }) }).run()
    settle(d)
    let bDone = false
    const r = await drive(
      d,
      { cards: 'stop' },
      {
        after: () => {
          const spawnNo = d.inst('b').step?.spawnNo ?? 0
          d.live.delete('b#1')
          d.send({ t: 'adapter', inst: 'b#1', spawnNo, ev: { type: 'done', result: 'ok' } })
          d.send({ t: 'exit', inst: 'b#1', spawnNo, code: 0, signal: null, ranMs: 1 })
          bDone = true
        },
      },
    )
    expect(bDone).toBe(true)
    expect(d.inst('b').status).toBe('done')
    expect(r.code).toBe(EXIT.paused)
  })
})

describe('a run in the queue', () => {
  const queued = (): FlowDriver => {
    const d = new FlowDriver(oneAgent())
    d.send({ t: 'created' })
    d.queue.length = 0
    return d
  }

  it('behind one that does not work in this process: exit 5 with which', async () => {
    const d = queued()
    expect(d.s.status).toBe('queued')
    const r = await drive(d, {}, { core: { blockedBy: 'other', status: 'waiting' } })
    expect(r.code).toBe(EXIT.paused)
    expect(r.lines.at(-1)).toContain('Queued behind run #7 other, which is not running in this process.')
  })

  it('behind one that works here: it waits its turn', async () => {
    const d = queued()
    const r = await drive(
      d,
      {},
      { core: { blockedBy: 'other', status: 'running' }, after: () => d.queue.push({ t: 'lock-acquired' }) },
    )
    expect(r.code).toBe(EXIT.completed)
  })
})

it('Ctrl+C pressed while the run was being started stops it (exit 4)', async () => {
  const d = run({ answer: () => ({ hang: true }) })
  const r = await drive(d, {}, { pressEarly: true })
  expect(r.commands).toEqual([{ kind: 'stop' }])
  expect(r.code).toBe(EXIT.cancelled)
})

describe('Ctrl+C', () => {
  it('a second press within 2 s kills the vendor processes and leaves at once (exit 130)', async () => {
    const d = run({ answer: () => ({ hang: true }) })
    const r = await drive(
      d,
      {},
      {
        deaf: true,
        after: (press) => {
          press()
          press()
        },
      },
    )
    expect(r.commands).toEqual([{ kind: 'stop' }])
    expect(r.killed).toBe(1)
    expect(r.code).toBe(EXIT.hardInterrupt)
    expect(r.lines).toEqual(
      expect.arrayContaining([
        'Stopping the run (press Ctrl+C again within 2 s to kill it)…',
        'Killing all vendor processes…',
      ]),
    )
  })

  it('one press stops the run and kills nothing (exit 4)', async () => {
    const d = run({ answer: () => ({ hang: true }) })
    const r = await drive(d, {}, { after: (press) => press() })
    expect(r.commands).toEqual([{ kind: 'stop' }])
    expect(r.killed).toBe(0)
    expect(r.code).toBe(EXIT.cancelled)
  })
})

describe('a step’s question', () => {
  const asking = (): FlowDriver => {
    const d = run({ answer: () => ({ hang: true }) })
    d.send({
      t: 'adapter',
      inst: 'a#1',
      spawnNo: d.live.get('a#1') as number,
      ev: {
        type: 'ask',
        requestId: 'q1',
        kind: 'shell',
        detail: 'npm test',
        expiresAt: d.now + 600_000,
        allowSession: true,
      },
    })
    return d
  }

  it.each(['allow', 'deny'] as const)('--asks %s answers it, once', async (asks) => {
    const d = asking()
    const r = await drive(d, { asks, asksFromFlag: true }, { after: () => d.finish('a#1') })
    expect(r.commands).toEqual([{ kind: 'answer', requestId: 'q1', decision: asks, via: 'cli' }])
    expect(r.lines.filter((l) => l.startsWith('? ') && l.includes(' asks (shell): npm test'))).toEqual([
      `? a asks (shell): npm test  -> ${asks === 'allow' ? 'allowed once' : 'denied'} (--asks ${asks})`,
    ])
    expect(r.code).toBe(EXIT.completed)
  })

  it('--asks ask without a terminal leaves it open, and says so', async () => {
    const d = asking()
    const r = await drive(d, { asks: 'ask' }, { after: () => d.finish('a#1') })
    expect(r.commands).toEqual([])
    expect(r.lines.some((l) => l.includes('waiting (no terminal to ask'))).toBe(true)
  })
})
