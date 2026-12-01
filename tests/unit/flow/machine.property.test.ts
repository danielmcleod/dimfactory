// fast-check invariants of reduceFlow over random answers (each pass done or failed, each check passed or failed, each
// card answered one way or another) on workflows that use every node kind: one live process per instance and side,
// exactly one exit per spawn, a loop never past its most rounds, the run always settles (completed, failed,
// cancelled, or waiting on a card it opened), and a settled run holds no lock and no live process.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { FLOW_CHOICE } from '@core/flow/machine.ts'
import { CHOICE } from '@core/supervisor/cards.ts'
import { builtinWorkflow } from '@shared/workflow.ts'
import type { Workflow } from '@shared/workflow.ts'
import { FlowDriver, node, wf } from './driver.ts'

const everyKind = (): Workflow =>
  wf(
    [
      node.start(),
      node.agent('a', 'writer'),
      node.branch('br', { kind: 'findings', op: '==', value: 0, severity: 'any' }),
      node.agent('x', 'reader', { output: 'findings' }),
      node.agent('y', 'reader', { output: 'findings' }),
      node.join('j', 'all'),
      node.gate('g'),
      node.loop('l', {
        maxRounds: 3,
        stopOnNoProgress: true,
        until: { kind: 'check', node: 't', is: 'passed' },
      }),
      node.agent('fixer', 'fixer', { role: 'fix' }),
      node.check('t'),
      node.bestOf('bo', 'writer', [{ vendor: 'claude' }, { vendor: 'claude', model: 'opus' }], 'checks'),
      node.agent('side', 'reader'),
      node.end(),
    ],
    [
      ['start', 'a'],
      ['a', 'br'],
      ['br', 'x', 'yes'],
      ['br', 'side', 'no'],
      ['x', 'j'],
      ['side', 'y'],
      ['y', 'j'],
      ['j', 'g'],
      ['g', 'l'],
      ['l', 'fixer', 'body'],
      ['fixer', 't'],
      ['t', 'l'],
      ['l', 'bo', 'done'],
      ['bo', 'end'],
    ],
  )

const answers = fc.record({
  fails: fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }),
  checks: fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }),
  findings: fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }),
  cards: fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 40, maxLength: 40 }),
})

interface Answers {
  fails: boolean[]
  checks: boolean[]
  findings: boolean[]
  cards: string[]
}

function drive(w: Workflow, a: Answers): FlowDriver {
  let spawn = 0
  let check = 0
  let card = 0
  const d = new FlowDriver(
    w,
    {
      answer: () => {
        const i = spawn++ % 40
        if (a.fails[i] === true) return { fail: true }
        return { text: a.findings[i] === true ? '- [must] `src/a.ts:1` wrong. Fix it.' : 'NO FINDINGS' }
      },
      verify: () => a.checks[check++ % 40] === true,
      card: (c) => {
        const pick = a.cards[card++ % 40]
        if (c.kind === 'gate:beforeFix')
          return { choiceId: pick === 'c' ? CHOICE.skipFix : CHOICE.continueFix }
        if (c.kind === 'gate:afterPlan') return { choiceId: CHOICE.approve }
        // Retry a bounded number of times, so a run of failures still ends.
        if (c.kind === 'nodeFailed')
          return {
            choiceId:
              pick === 'a' && card < 20
                ? FLOW_CHOICE.retry
                : pick === 'c'
                  ? FLOW_CHOICE.stop
                  : FLOW_CHOICE.skip,
          }
        if (c.kind === 'flowGate') return { choiceId: pick === 'c' ? FLOW_CHOICE.stop : FLOW_CHOICE.continue }
        return { choiceId: c.defaultChoice ?? c.choices[0]?.id ?? '' }
      },
    },
    { overrides: { gates: { afterPlan: true, beforeFix: true }, verify: { enabled: true } }, depth: 'full' },
  )
  return d.run(20_000)
}

function invariants(d: FlowDriver): void {
  const s = d.s
  expect(['completed', 'failed', 'cancelled']).toContain(s.status)
  expect(d.live.size).toBe(0)
  expect(d.spawns).toBe(d.exits)
  expect(s.lock).toBe('none')
  expect(Object.keys(s.requests)).toEqual([])
  for (const [id, l] of Object.entries(s.loops)) {
    expect([id, l.round <= l.max]).toEqual([id, true])
    const insts = s.order.map((x) => s.insts[x]).filter((x) => x?.ctx?.startsWith(`${id}@`) === true)
    for (const x of insts) expect(x?.round).toBeLessThanOrEqual(l.max)
  }
  for (const id of s.order) {
    const inst = s.insts[id]
    expect(['done', 'skipped', 'cancelled', 'failed']).toContain(inst?.status)
  }
}

describe('reduceFlow invariants (fast-check)', () => {
  it('every node kind: one process per instance, one exit per spawn, rounds within their cap, a settled run', () => {
    fc.assert(
      fc.property(answers, (a) => {
        invariants(drive(everyKind(), a))
      }),
      { numRuns: 150 },
    )
  })

  it('the Built-in workflow under random answers settles the same way', () => {
    fc.assert(
      fc.property(answers, (a) => {
        invariants(drive(builtinWorkflow(), a))
      }),
      { numRuns: 80 },
    )
  })
})
