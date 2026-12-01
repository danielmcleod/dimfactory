// reduceFlow tables: the graph walk (a straight line, joins all / any / first, a branch's yes and no, a loop's caps
// and no progress), agent outputs ({{output.<node>}}'s text and JSON), one automatic retry then the node-failed card
// (Retry, Skip node, Stop run), gates, Best of picked by checks and by the user, Stop, and the relaunch that pauses at
// the node boundary.
import { describe, expect, it } from 'vitest'
import { FLOW_CHOICE } from '@core/flow/machine.ts'
import { CHOICE } from '@core/supervisor/cards.ts'
import { FlowDriver, node, wf } from './driver.ts'

const line = wf(
  [node.start(), node.agent('a', 'writer'), node.agent('b', 'reader'), node.end()],
  [
    ['start', 'a'],
    ['a', 'b'],
    ['b', 'end'],
  ],
)

describe('reduceFlow: the walk', () => {
  it('a straight line runs each node once, in order, and completes', () => {
    const d = new FlowDriver(line).run()
    expect(d.s.status).toBe('completed')
    expect(d.ran()).toEqual(['a', 'b'])
    expect(d.spawns).toBe(2)
    expect(d.exits).toBe(2)
    expect(d.live.size).toBe(0)
    // An editing node is bracketed by snapshots; the run's base is taken first.
    expect(d.inst('a').startSnap).toBeDefined()
    expect(d.inst('a').endSnap).toBeDefined()
    expect(d.inst('b').startSnap).toBeUndefined()
    expect(d.s.snaps.latest?.commit).toBe(d.inst('a').endSnap?.commit)
    expect(d.s.lock).toBe('none')
  })

  it("keeps each agent's answer for {{output.<node>}}, and a JSON answer parsed", () => {
    const w = wf(
      [node.start(), node.agent('j', 'jsoner', { output: 'json' }), node.end()],
      [
        ['start', 'j'],
        ['j', 'end'],
      ],
    )
    const d = new FlowDriver(w, { answer: () => ({ text: '```json\n{"ok": true, "n": 2}\n```' }) }).run()
    expect(d.s.outputs['j']?.json).toEqual({ ok: true, n: 2 })
  })

  const fork = (rule: 'all' | 'any' | 'first'): ReturnType<typeof wf> =>
    wf(
      [
        node.start(),
        node.agent('x', 'reader'),
        node.agent('y', 'reader'),
        node.join('j', rule),
        node.agent('after', 'reader'),
        node.end(),
      ],
      [
        ['start', 'x'],
        ['start', 'y'],
        ['x', 'j'],
        ['y', 'j'],
        ['j', 'after'],
        ['after', 'end'],
      ],
    )

  it('a join `all` waits for both inputs', () => {
    const d = new FlowDriver(fork('all'), {
      answer: (inst) => (inst.node === 'y' ? { hang: true } : { text: 'ok' }),
    }).run()
    expect(d.inst('x').status).toBe('done')
    expect(d.s.insts['j#1']).toBeUndefined()
    expect(d.s.status).toBe('running')
  })

  it('a join `any` goes on after the first input; the other keeps running', () => {
    const d = new FlowDriver(fork('any'), {
      answer: (inst) => (inst.node === 'y' ? { hang: true } : { text: 'ok' }),
    }).run()
    expect(d.inst('j').status).toBe('done')
    expect(d.inst('after').status).toBe('done')
    expect(d.inst('y').status).toBe('running')
  })

  it('a join `first` stops the other input', () => {
    const d = new FlowDriver(fork('first'), {
      answer: (inst) => (inst.node === 'y' ? { hang: true } : { text: 'ok' }),
    }).run()
    expect(d.inst('after').status).toBe('done')
    expect(d.inst('y').status).toBe('cancelled')
    expect(d.s.status).toBe('completed')
    expect(d.spawns).toBe(d.exits)
  })

  it('a branch follows yes or no; the other path is skipped and not taken', () => {
    const build = (contains: string): ReturnType<typeof wf> =>
      wf(
        [
          node.start(),
          node.agent('a', 'reader'),
          node.branch('br', { kind: 'text', node: 'a', contains }),
          node.agent('yes', 'reader'),
          node.agent('no', 'reader'),
          node.agent('tail', 'reader'),
          node.end(),
        ],
        [
          ['start', 'a'],
          ['a', 'br'],
          ['br', 'yes', 'yes'],
          ['br', 'no', 'no'],
          ['yes', 'tail'],
          ['no', 'tail'],
          ['tail', 'end'],
        ],
      )
    const y = new FlowDriver(build('ship'), { answer: () => ({ text: 'ship it' }) }).run()
    expect(y.ran()).toEqual(['a', 'yes', 'tail'])
    expect(y.inst('no').status).toBe('skipped')
    expect(y.inst('no').dead).toBe(true)
    expect(y.inst('br').took).toBe('yes')
    const n = new FlowDriver(build('nope'), { answer: () => ({ text: 'ship it' }) }).run()
    expect(n.ran()).toEqual(['a', 'no', 'tail'])
  })
})

describe('reduceFlow: loops', () => {
  const loop = (extra: Record<string, unknown>): ReturnType<typeof wf> =>
    wf(
      [
        node.start(),
        node.loop('l', extra),
        node.agent('work', 'writer'),
        node.check('test'),
        node.agent('after', 'reader'),
        node.end(),
      ],
      [
        ['start', 'l'],
        ['l', 'work', 'body'],
        ['work', 'test'],
        ['test', 'l'],
        ['l', 'after', 'done'],
        ['after', 'end'],
      ],
    )

  it('repeats its body until `until` holds (checked after each round), then leaves by `done`', () => {
    let round = 0
    const d = new FlowDriver(
      loop({
        maxRounds: 5,
        until: {
          kind: 'all',
          of: [
            { kind: 'findings', op: '==', value: 0, severity: 'must' },
            { kind: 'check', node: 'test', is: 'passed' },
          ],
        },
      }),
      {
        verify: () => {
          round += 1
          return round >= 2
        },
      },
    ).run()
    expect(d.s.loops['l']?.round).toBe(2)
    expect(d.s.loops['l']?.stop).toBe('green')
    expect(d.inst('work', 2).round).toBe(2)
    expect(d.inst('after').status).toBe('done')
  })

  it('runs its body at least once, then stops when `until` holds', () => {
    const d = new FlowDriver(
      loop({ maxRounds: 3, until: { kind: 'check', node: 'test', is: 'passed' } }),
    ).run()
    expect(d.s.loops['l']?.round).toBe(1)
    expect(d.s.loops['l']?.stop).toBe('green')
    expect(d.inst('work').status).toBe('done')
    expect(d.s.insts['work#2']).toBeUndefined()
  })

  it('caps the rounds when the body keeps failing', () => {
    const w = wf(
      [
        node.start(),
        node.check('pre'),
        node.loop('l', { maxRounds: 2, until: { kind: 'findings', op: '==', value: 0, severity: 'must' } }),
        node.agent('work', 'writer'),
        node.check('test'),
        node.end(),
      ],
      [
        ['start', 'pre'],
        ['pre', 'l'],
        ['l', 'work', 'body'],
        ['work', 'test'],
        ['test', 'l'],
        ['l', 'end', 'done'],
      ],
    )
    const d = new FlowDriver(w, { verify: () => false }).run()
    expect(d.s.loops['l']?.stop).toBe('cap')
    expect(d.s.loops['l']?.round).toBe(2)
    expect(d.s.insts['work#3']).toBeUndefined()
    expect(d.s.outcome).toBe('fix-stopped')
  })

  it('stops a round that made no progress when asked to', () => {
    const w = wf(
      [
        node.start(),
        node.check('pre'),
        node.loop('l', {
          maxRounds: 5,
          stopOnNoProgress: true,
          until: { kind: 'findings', op: '==', value: 0, severity: 'must' },
        }),
        node.agent('work', 'writer'),
        node.check('test'),
        node.end(),
      ],
      [
        ['start', 'pre'],
        ['pre', 'l'],
        ['l', 'work', 'body'],
        ['work', 'test'],
        ['test', 'l'],
        ['l', 'end', 'done'],
      ],
    )
    const d = new FlowDriver(w, { verify: () => false }).run()
    expect(d.s.loops['l']?.stop).toBe('no-progress')
    expect(d.s.loops['l']?.round).toBe(1)
  })
})

describe('reduceFlow: failures and cards', () => {
  it('retries a failed node once, then opens the node-failed card', () => {
    const d = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'b' ? { fail: true } : { text: 'ok' }),
    }).run()
    expect(d.inst('b').status).toBe('failed')
    expect(d.inst('b').retried).toBe(true)
    expect(d.spawns).toBe(3)
    const card = d.s.cards[0]?.view
    expect(card?.kind).toBe('nodeFailed')
    expect(card?.choices.map((c) => c.id)).toEqual([FLOW_CHOICE.retry, FLOW_CHOICE.skip, FLOW_CHOICE.stop])
    expect(d.s.status).toBe('waiting')
  })

  it('Skip node passes through; Retry runs it again; Stop run ends it as failed', () => {
    const skip = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'b' ? { fail: true } : { text: 'ok' }),
      card: () => ({ choiceId: FLOW_CHOICE.skip }),
    }).run()
    expect(skip.inst('b').status).toBe('skipped')
    expect(skip.s.status).toBe('completed')
    let tries = 0
    const retry = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'b' && ++tries <= 2 ? { fail: true } : { text: 'ok' }),
      card: () => ({ choiceId: FLOW_CHOICE.retry }),
    }).run()
    expect(retry.inst('b').status).toBe('done')
    expect(retry.s.status).toBe('completed')
    const stop = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'b' ? { fail: true } : { text: 'ok' }),
      card: () => ({ choiceId: FLOW_CHOICE.stop }),
    }).run()
    expect(stop.s.status).toBe('failed')
    expect(stop.s.failure?.node).toBe('b')
  })

  it('a custom gate asks Continue or Stop', () => {
    const w = wf(
      [node.start(), node.gate('g', { question: 'Ready?' }), node.agent('a', 'reader'), node.end()],
      [
        ['start', 'g'],
        ['g', 'a'],
        ['a', 'end'],
      ],
    )
    const open = new FlowDriver(w).run()
    expect(open.s.cards[0]?.view.kind).toBe('flowGate')
    expect(open.s.cards[0]?.view.body).toBe('Ready?')
    expect(open.s.status).toBe('waiting')
    const go = new FlowDriver(w, { card: () => ({ choiceId: FLOW_CHOICE.continue }) }).run()
    expect(go.s.status).toBe('completed')
    expect(go.inst('a').status).toBe('done')
    const stop = new FlowDriver(w, { card: () => ({ choiceId: FLOW_CHOICE.stop }) }).run()
    expect(stop.s.status).toBe('cancelled')
  })

  it('the plan gate takes an edited plan for {{plan}}', () => {
    const w = wf(
      [
        node.start(),
        node.agent('plan', 'planner', { role: 'plan', output: 'plan' }),
        { id: 'gate-plan', kind: 'gate', role: 'gate-plan', state: 'on', position: { x: 0, y: 0 } },
        node.agent('a', 'writer'),
        node.end(),
      ],
      [
        ['start', 'plan'],
        ['plan', 'gate-plan'],
        ['gate-plan', 'a'],
        ['a', 'end'],
      ],
    )
    const d = new FlowDriver(w, {
      answer: () => ({ text: 'Step 1' }),
      card: (c) =>
        c.kind === 'gate:afterPlan' ? { choiceId: CHOICE.approve, input: 'Step 1, edited' } : undefined,
    }).run()
    expect(d.s.plan).toMatchObject({ text: 'Step 1, edited', original: 'Step 1', edited: true })
    expect(d.s.status).toBe('completed')
  })

  it('Stop interrupts what runs and cancels the run once it exited', () => {
    const d = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'a' ? { hang: true } : { text: 'ok' }),
    }).run()
    expect(d.inst('a').status).toBe('running')
    d.send({ t: 'user', cmd: { kind: 'stop' } })
    d.drain()
    expect(d.s.status).toBe('cancelled')
    expect(d.inst('a').status).toBe('cancelled')
    expect(d.live.size).toBe(0)
    expect(d.s.insts['b#1']).toBeUndefined()
  })
})

describe('reduceFlow: Best of', () => {
  const best = (pick: 'checks' | 'ask'): ReturnType<typeof wf> =>
    wf(
      [
        node.start(),
        node.bestOf(
          'bo',
          'writer',
          [
            { vendor: 'claude', model: 'sonnet' },
            { vendor: 'claude', model: 'opus' },
          ],
          pick,
        ),
        node.end(),
      ],
      [
        ['start', 'bo'],
        ['bo', 'end'],
      ],
    )

  it('builds each side in its own copy, checks them, and keeps the side that passed', () => {
    const d = new FlowDriver(best('checks'), { verify: (_i, _s, side) => side === 1 }).run()
    const bo = d.inst('bo')
    expect(bo.status).toBe('done')
    expect(bo.picked).toBe(1)
    expect(bo.sides?.map((x) => x.status)).toEqual(['done', 'done'])
    expect(bo.sides?.map((x) => x.passed)).toEqual([false, true])
    const adopt = d.effects.find((e) => e.t === 'adopt')
    expect(adopt).toMatchObject({ t: 'adopt', side: 1, copyId: `${d.s.runId}.bo.1.2` })
    expect(d.effects.some((e) => e.t === 'dropCopies')).toBe(true)
    expect(bo.endSnap).toBeDefined()
    expect(d.spawns).toBe(2)
  })

  it('ties go to the cheaper side', () => {
    const d = new FlowDriver(best('checks'), {
      verify: () => true,
      answer: (_i, _s, side) => ({ text: 'ok', usd: side === 0 ? 0.5 : 0.1 }),
    }).run()
    expect(d.inst('bo').picked).toBe(1)
  })

  it('pick `ask` opens a card with a choice per side', () => {
    const d = new FlowDriver(best('ask')).run()
    const card = d.s.cards[0]?.view
    expect(card?.kind).toBe('bestOfPick')
    expect(card?.choices.map((c) => c.id)).toEqual(['side-1', 'side-2', 'stop'])
    d.send({ t: 'user', cmd: { kind: 'card', cardId: card?.id ?? '', choiceId: 'side-1' } })
    d.drain()
    expect(d.inst('bo').picked).toBe(0)
    expect(d.s.status).toBe('completed')
  })
})

describe('reduceFlow: relaunch', () => {
  it('pauses a node that was running and opens Resume / Skip / Stop; Resume runs it again', () => {
    const d = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'a' ? { hang: true } : { text: 'ok' }),
    }).run()
    expect(d.inst('a').status).toBe('running')
    // A new process: the old one's processes are gone (the driver forgets them).
    d.live.clear()
    d.send({ t: 'relaunch' })
    d.drain()
    expect(d.effects.some((e) => e.t === 'sweep')).toBe(true)
    expect(d.inst('a').status).toBe('paused')
    expect(d.inst('a').pause).toBe('interrupted')
    const card = d.s.cards.find((c) => c.view.kind === 'flowPaused')?.view
    expect(card?.choices.map((c) => c.id)).toEqual([FLOW_CHOICE.resume, FLOW_CHOICE.skip, FLOW_CHOICE.stop])
    expect(d.s.status).toBe('paused')
    // Nothing starts on its own.
    expect(d.queue.length).toBe(0)
    d.stubs.answer = () => ({ text: 'ok' })
    d.send({ t: 'user', cmd: { kind: 'card', cardId: card?.id ?? '', choiceId: FLOW_CHOICE.resume } })
    d.drain()
    expect(d.inst('a').status).toBe('done')
    expect(d.s.status).toBe('completed')
  })

  it('Skip node passes the paused node through', () => {
    const d = new FlowDriver(line, {
      answer: (inst) => (inst.node === 'a' ? { hang: true } : { text: 'ok' }),
    }).run()
    d.live.clear()
    d.send({ t: 'relaunch' })
    d.drain()
    const card = d.s.cards[0]?.view
    d.send({ t: 'user', cmd: { kind: 'card', cardId: card?.id ?? '', choiceId: FLOW_CHOICE.skip } })
    d.drain()
    expect(d.inst('a').status).toBe('skipped')
    expect(d.inst('b').status).toBe('done')
  })
})
