// The Flow reducer across sleep (supervisor/power.test.ts is the classic one): no step is stopped as silent and no
// question expires because the machine slept, before or after a relaunch; the timers go on from where they stood. Also
// what beside it decides if a run works: a stop before it began, what needs the user.
import { describe, expect, it } from 'vitest'
import { DEFAULT_TIMEOUTS } from '@shared/config-schema.ts'
import { FLOW_CHOICE, isWorking } from '@core/flow/machine.ts'
import type { FlowEffect } from '@core/flow/types.ts'
import { flowAttention } from '@core/flow/view.ts'
import { FlowDriver, node, wf } from './driver.ts'

const t = DEFAULT_TIMEOUTS
const HOUR = 3_600_000

const one = wf(
  [node.start(), node.agent('a', 'writer'), node.end()],
  [
    ['start', 'a'],
    ['a', 'end'],
  ],
)

const working = (): FlowDriver => new FlowDriver(one, { answer: () => ({ hang: true }) }).run()

function asking(): FlowDriver {
  const d = working()
  d.send({
    t: 'adapter',
    inst: 'a#1',
    spawnNo: d.live.get('a#1') as number,
    ev: {
      type: 'ask',
      requestId: 'q1',
      kind: 'shell',
      detail: 'npm test',
      expiresAt: d.now + 10 + t.askMs,
      allowSession: false,
    },
  })
  return d
}

const HARD = 'hard|a#1'
const ASK = 'ask|a#1|q1'
const step = (d: FlowDriver) => {
  const s = d.inst('a').step
  if (s === undefined) throw new Error('no step')
  return s
}
const armed = (fx: FlowEffect[]): string[] => fx.flatMap((e) => (e.t === 'timer' ? [e.id] : []))
const cleared = (fx: FlowEffect[]): string[] => fx.flatMap((e) => (e.t === 'clearTimer' ? [e.id] : []))

describe('sleep', () => {
  it('a working step is not stopped as silent: its hard timer goes on from where it stood', () => {
    const d = working()
    d.now += 60_000
    const due = d.s.timers[HARD] as number
    expect(cleared(d.send({ t: 'power', state: 'suspend' }))).toContain(HARD)
    const since = d.now
    // Fired at wake, before the resume is heard of.
    d.now += HOUR
    d.send({ t: 'timer', id: HARD, due })
    expect(step(d).failure).toBeUndefined()
    const fx = d.send({ t: 'power', state: 'resume' })
    expect(armed(fx)).toContain(HARD)
    expect(d.s.timers[HARD]).toBe(due + (d.now - since))
    expect(d.s.suspendedAt).toBeUndefined()
    // Silent for all its time awake: it is stopped.
    const again = d.s.timers[HARD] as number
    d.now = again
    d.send({ t: 'timer', id: HARD, due: again })
    expect(step(d).failure?.category).toBe('timeout_hard')
  })

  it('an open question keeps the time it had left, and the page is told', () => {
    const d = asking()
    const due = d.s.timers[ASK] as number
    d.now += 5_000
    d.send({ t: 'power', state: 'suspend' })
    const since = d.now
    d.now += HOUR
    d.send({ t: 'timer', id: ASK, due })
    expect(step(d).asks).toHaveLength(1)
    d.send({ t: 'power', state: 'resume' })
    const expiresAt = due + (d.now - since)
    expect(step(d).asks[0]?.expiresAt).toBe(expiresAt)
    expect(d.s.timers[ASK]).toBe(expiresAt)
    expect(d.of('emit').map((e) => e.body)).toContainEqual({
      t: 'ask-extended',
      step: step(d).key,
      requestId: 'q1',
      expiresAt,
    })
    expect(d.of('answer')).toEqual([])
    d.now = expiresAt
    d.send({ t: 'timer', id: ASK, due: expiresAt })
    expect(d.of('answer')).toMatchObject([{ requestId: 'q1', decision: 'deny' }])
  })

  it('a step that begins while suspended arms its timer at the wake', () => {
    const d = new FlowDriver(one, { answer: () => ({ hang: true }) })
    d.send({ t: 'created' })
    d.send({ t: 'power', state: 'suspend' })
    const from = d.effects.length
    d.drain()
    expect(d.live.has('a#1')).toBe(true)
    expect(armed(d.effects.slice(from))).not.toContain(HARD)
    expect(armed(d.send({ t: 'power', state: 'resume' }))).toContain(HARD)
  })

  it('a relaunch in between forgets the sleep: the resumed step has its timers', () => {
    const d = working()
    d.send({ t: 'power', state: 'suspend' })
    d.now += HOUR
    d.crash()
    expect(d.s.suspendedAt).toBeUndefined()
    const from = d.effects.length
    d.pick('flowPaused', FLOW_CHOICE.resume)
    expect(armed(d.effects.slice(from))).toContain(HARD)
    const due = d.s.timers[HARD]
    d.send({ t: 'power', state: 'resume' })
    expect(d.s.timers[HARD]).toBe(due)
  })
})

describe('the hard timer', () => {
  it('counts from the last sign of life, text included', () => {
    const d = working()
    const due = d.s.timers[HARD] as number
    d.now = due - 1_000
    d.send({
      t: 'adapter',
      inst: 'a#1',
      spawnNo: d.live.get('a#1') as number,
      ev: { type: 'text', delta: 'still here' },
    })
    d.now = due
    d.send({ t: 'timer', id: HARD, due: d.s.timers[HARD] as number })
    expect(step(d).failure).toBeUndefined()
    expect(d.s.timers[HARD]).toBeGreaterThan(d.now)
  })
})

describe('what a run needs and does', () => {
  it('stopped while it waits for the folder, it is cancelled and leaves the queue', () => {
    const d = new FlowDriver(one)
    d.send({ t: 'created' })
    d.queue.length = 0
    expect(d.s.status).toBe('queued')
    d.send({ t: 'user', cmd: { kind: 'stop' } })
    expect(d.s.status).toBe('cancelled')
    expect(d.of('unlock')).toHaveLength(1)
  })

  it('a question needs the user, and a run that waits on it still works', () => {
    const d = asking()
    expect(flowAttention(d.s)).toMatchObject([{ kind: 'ask', id: 'ask:q1', ask: { requestId: 'q1' } }])
    expect(isWorking(d.s)).toBe(true)
  })

  it('a card needs the user until it is answered; a stopped run needs nothing', () => {
    const d = new FlowDriver(one, { answer: () => ({ fail: 'auth_required' }) }).run()
    const card = d.s.cards[0]?.view
    expect(flowAttention(d.s)).toMatchObject([{ kind: 'card', cardId: card?.id, cardTitle: card?.title }])
    expect(isWorking(d.s)).toBe(false)
    d.pick('nodeFailed', FLOW_CHOICE.stop)
    expect(flowAttention(d.s)).toEqual([])
  })
})
