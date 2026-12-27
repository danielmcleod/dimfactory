// What a Flow run tells the host, over the reducer alone: a question, a gate, a node's failure and the run's end each
// once, with the classic runs' facts; nothing again after a relaunch; what a relaunch interrupted, for the notice at
// start; and a Deny that can be undone until its grace is over.
import { describe, expect, it } from 'vitest'
import { DEFAULT_TIMEOUTS } from '@shared/config-schema.ts'
import { FLOW_CHOICE } from '@core/flow/machine.ts'
import { flowNotificationFacts } from '@core/flow/notify.ts'
import { pausedByRelaunch } from '@core/flow/recovery.ts'
import type { FlowCommand, FlowEffectOf } from '@core/flow/types.ts'
import { flowAskViews, flowAttention } from '@core/flow/view.ts'
import { FlowDriver, node, wf } from './driver.ts'

const one = wf(
  [node.start(), node.agent('a', 'writer'), node.end()],
  [
    ['start', 'a'],
    ['a', 'end'],
  ],
)

const LONG = `Bash: ${'x'.repeat(300)}`

function ask(d: FlowDriver, requestId = 'q1', detail = 'Bash: npm test'): void {
  d.send({
    t: 'adapter',
    inst: 'a#1',
    spawnNo: d.live.get('a#1') as number,
    ev: {
      type: 'ask',
      requestId,
      kind: 'shell',
      detail,
      expiresAt: d.now + 10 + DEFAULT_TIMEOUTS.askMs,
      allowSession: true,
    },
  })
}

const hung = (): FlowDriver => new FlowDriver(one, { answer: () => ({ hang: true }) }).run()
const kinds = (d: FlowDriver): string[] => d.of('notify').map((e) => e.kind)
const facts = (d: FlowDriver, e: FlowEffectOf<'notify'> | undefined) => {
  if (e === undefined) throw new Error('no notification')
  return flowNotificationFacts(e, d.s, { vendorName: (v) => (v === 'claude' ? 'Claude' : v), at: d.now })
}

describe('notifications', () => {
  it('a question, once, with its detail; one that does not fit says so', () => {
    const d = hung()
    ask(d)
    ask(d)
    expect(d.inst('a').step?.asks).toHaveLength(1)
    expect(kinds(d)).toEqual(['ask'])
    const f = facts(d, d.of('notify')[0])
    expect(f.run).toMatchObject({ runId: d.s.runId, folder: '/work' })
    expect(f.ask).toMatchObject({
      requestId: 'q1',
      vendorName: 'Claude',
      detail: 'Bash: npm test',
      allowSession: true,
      waiting: 1,
    })
    expect(f.ask?.detailCut).toBeUndefined()
    ask(d, 'q2', LONG)
    expect(facts(d, d.of('notify')[1]).ask).toMatchObject({ requestId: 'q2', detailCut: true, waiting: 2 })
  })

  it('a node’s failure once, as a failure: not again when you stop the run there', () => {
    const d = new FlowDriver(one, { answer: () => ({ fail: 'auth_required' }) }).run()
    expect(kinds(d)).toEqual(['failed'])
    expect(facts(d, d.of('notify')[0]).failed).toMatchObject({ step: 'implement', category: 'auth_required' })
    expect(facts(d, d.of('notify')[0]).failed?.title).toContain('Claude')
    d.pick('nodeFailed', FLOW_CHOICE.stop)
    expect(d.s.status).toBe('failed')
    expect(kinds(d)).toEqual(['failed', 'stopped'])
  })

  it('a gate, then the end with its time and cost', () => {
    const w = wf(
      [node.start(), node.gate('g'), node.agent('a', 'writer'), node.end()],
      [
        ['start', 'g'],
        ['g', 'a'],
        ['a', 'end'],
      ],
    )
    const d = new FlowDriver(w, { answer: () => ({ usd: 0.25 }) }).run()
    expect(kinds(d)).toEqual(['gate'])
    expect(facts(d, d.of('notify')[0]).card).toMatchObject({ kind: 'flowGate', title: 'g', blocking: true })
    d.pick('flowGate', FLOW_CHOICE.continue)
    expect(kinds(d)).toEqual(['gate', 'completed'])
    const f = facts(d, d.of('notify')[1])
    expect(f.completed).toEqual({
      outcome: 'clean',
      durationMs: (d.s.endedAt as number) - d.s.createdAt,
      costUsd: 0.25,
    })
  })

  it('a relaunch repeats none, and adds none for what it paused', () => {
    const failed = new FlowDriver(one, { answer: () => ({ fail: 'auth_required' }) }).run()
    failed.crash()
    expect(kinds(failed)).toEqual(['failed'])
    const asked = hung()
    ask(asked)
    asked.crash()
    expect(asked.s.cards.map((c) => c.view.kind)).toEqual(['flowPaused'])
    expect(kinds(asked)).toEqual(['ask'])
  })
})

describe('what a relaunch interrupted', () => {
  it('names the nodes that were working, once', () => {
    const d = hung()
    const before = d.s
    d.crash()
    expect(pausedByRelaunch(before, d.s)).toEqual({
      runId: d.s.runId,
      displayNo: 1,
      steps: ['implement'],
      nodes: ['Writer'],
    })
    const again = d.s
    d.crash()
    expect(pausedByRelaunch(again, d.s)).toBeUndefined()
  })

  it('nothing for a node paused by a normal quit, or a run that waits on its card', () => {
    const quit = hung()
    quit.send({ t: 'quit' })
    quit.drain()
    const before = quit.s
    expect(quit.inst('a').status).toBe('paused')
    quit.crash()
    expect(pausedByRelaunch(before, quit.s)).toBeUndefined()
    const failed = new FlowDriver(one, { answer: () => ({ fail: 'auth_required' }) }).run()
    const open = failed.s
    failed.crash()
    expect(pausedByRelaunch(open, failed.s)).toBeUndefined()
  })
})

describe('Deny and its Undo', () => {
  const DENY = 'deny|a#1|q1'
  const ASK = 'ask|a#1|q1'
  const deny = (d: FlowDriver, over: Partial<Extract<FlowCommand, { kind: 'answer' }>> = {}) =>
    d.send({ t: 'user', cmd: { kind: 'answer', requestId: 'q1', decision: 'deny', via: 'app', ...over } })
  const undo = (d: FlowDriver) => d.send({ t: 'user', cmd: { kind: 'undo-deny', requestId: 'q1' } })

  it('from the app it waits 3 s: Undo takes it back, with the time it had left', () => {
    const d = hung()
    ask(d)
    const due = d.s.timers[ASK]
    deny(d)
    expect(d.of('answer')).toEqual([])
    expect(d.s.timers[ASK]).toBeUndefined()
    expect(d.s.timers[DENY]).toBe(d.now + 3_000)
    expect(flowAskViews(d.s)[0]?.pendingDenyUntil).toBe(d.now + 3_000)
    expect(flowAttention(d.s)).toEqual([])
    expect(undo(d).some((e) => e.t === 'result')).toBe(false)
    expect(d.s.timers[DENY]).toBeUndefined()
    expect(d.s.timers[ASK]).toBe(due)
    expect(flowAttention(d.s)).toHaveLength(1)
    expect(undo(d)).toContainEqual(expect.objectContaining({ t: 'result', code: 'NOT_FOUND' }))
  })

  it('once the grace is over the vendor hears it, once, and the pass goes on', () => {
    const d = hung()
    ask(d)
    deny(d, { graceMs: 5_000 })
    deny(d, { graceMs: 5_000 })
    const due = d.s.timers[DENY] as number
    d.now = due
    d.send({ t: 'timer', id: DENY, due })
    expect(d.of('answer')).toMatchObject([{ requestId: 'q1', decision: 'deny' }])
    expect(d.of('emit').map((e) => e.body)).toContainEqual(
      expect.objectContaining({
        t: 'ask-resolved',
        requestId: 'q1',
        by: 'user',
        via: 'app',
        decision: 'deny',
      }),
    )
    expect(d.inst('a').step?.status).toBe('running')
    expect(d.s.timers['hard|a#1']).toBeDefined()
  })

  it('from a notification or the CLI it goes at once; an Allow overrides a Deny that waits', () => {
    const cli = hung()
    ask(cli)
    deny(cli, { via: 'notification' })
    expect(cli.of('answer')).toMatchObject([{ decision: 'deny' }])
    const d = hung()
    ask(d)
    deny(d)
    deny(d, { decision: 'allow' })
    expect(d.of('answer')).toMatchObject([{ decision: 'allow' }])
    expect(d.s.timers[DENY]).toBeUndefined()
  })

  it('a sleep in the grace neither loses the Deny nor lets the question expire', () => {
    const d = hung()
    ask(d)
    deny(d)
    const due = d.s.timers[DENY] as number
    d.send({ t: 'power', state: 'suspend' })
    d.now += 3_600_000
    d.send({ t: 'power', state: 'resume' })
    expect(d.s.timers[ASK]).toBeUndefined()
    d.send({ t: 'timer', id: DENY, due })
    expect(d.of('answer')).toMatchObject([{ decision: 'deny' }])
  })

  it('a pass that ends in the grace leaves no timer behind', () => {
    const d = hung()
    ask(d)
    deny(d)
    d.finish('a#1')
    expect(d.s.status).toBe('completed')
    expect(Object.keys(d.s.timers)).toEqual([])
  })
})
