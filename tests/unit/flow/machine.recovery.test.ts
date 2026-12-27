// The Flow reducer when things go wrong: a relaunch inside a loop or behind a card, a retry that waits first, a node
// skipped after it changed files, a join that takes the first input while others wait on a card or have not begun,
// copies handed back however a node ends, an empty review, a check that fails again after a re-check called it
// resolved, and checks that did not run.
import { describe, expect, it } from 'vitest'
import { FLOW_CHOICE, FLOW_NOTE } from '@core/flow/machine.ts'
import { toFlowSnapshot } from '@core/flow/view.ts'
import { builtinWorkflow } from '@shared/workflow.ts'
import type { Workflow } from '@shared/workflow.ts'
import { FlowDriver, node, wf } from './driver.ts'

const MUST = '- [must] `src/a.ts:1` wrong. Fix it.'

/** start → a → b → end. */
const line = wf(
  [node.start(), node.agent('a', 'reader'), node.agent('b', 'reader'), node.end()],
  [
    ['start', 'a'],
    ['a', 'b'],
    ['b', 'end'],
  ],
)

const best = (pick: 'checks' | 'ask'): Workflow =>
  wf(
    [
      node.start(),
      node.bestOf('bo', 'writer', [{ vendor: 'claude' }, { vendor: 'claude', model: 'opus' }], pick),
      node.end(),
    ],
    [
      ['start', 'bo'],
      ['bo', 'end'],
    ],
  )

describe('relaunch', () => {
  it('pauses the node a loop repeats, not the loop: Resume goes on in the same round, once', () => {
    let hang = true
    const w = wf(
      [
        node.start(),
        node.agent('rev', 'reader', { output: 'findings' }),
        node.loop('l', {
          maxRounds: 3,
          until: { kind: 'findings', op: '==', value: 0, severity: 'must' },
        }),
        node.agent('work', 'writer'),
        node.end(),
      ],
      [
        ['start', 'rev'],
        ['rev', 'l'],
        ['l', 'work', 'body'],
        ['work', 'l'],
        ['l', 'end', 'done'],
      ],
    )
    const d = new FlowDriver(w, {
      answer: (i) => (i.node === 'rev' ? { text: MUST } : { hang }),
    }).run()
    d.crash()
    expect(d.inst('l').status).toBe('running')
    expect(d.inst('work').status).toBe('paused')
    expect(d.s.status).toBe('paused')
    expect(d.s.cards.map((c) => c.view.title)).toEqual(['Writer was paused'])
    hang = true
    d.pick('flowPaused', FLOW_CHOICE.resume)
    expect([...d.live.keys()]).toEqual(['work#1'])
    expect(d.s.loops['l']).toMatchObject({ entry: 1, round: 1 })
    expect(d.s.insts['work#2']).toBeUndefined()
  })

  it('leaves a Best of that waits for its pick alone: the pick is applied without building again', () => {
    const d = new FlowDriver(best('ask')).run()
    expect(d.inst('bo').status).toBe('waiting')
    d.crash()
    expect(d.inst('bo').status).toBe('waiting')
    expect(d.s.cards.map((c) => c.view.kind)).toEqual(['bestOfPick'])
    expect(d.of('dropCopies')).toEqual([])
    d.pick('bestOfPick', 'side-2')
    expect(d.inst('bo').picked).toBe(1)
    expect(d.s.status).toBe('completed')
    expect(d.spawns).toBe(2)
  })
})

describe('the automatic retry', () => {
  const failing = { answer: () => ({ fail: true }) }

  it('waits as long as the failure asks for, says so, and tries once', () => {
    const d = new FlowDriver(line, { ...failing, retry: false }).run()
    const a = d.inst('a')
    expect(a.status).toBe('running')
    expect(a.wait).toBe('retry')
    const due = d.s.timers['retry|a#1'] ?? 0
    expect(due - d.now).toBeGreaterThan(14_000)
    expect(d.spawns).toBe(1)
    const view = toFlowSnapshot(d.s, 0).flow?.insts['a#1']
    expect(view?.status).toBe('running')
    expect(view?.view?.reason).toBe('Trying again in 15 seconds.')
    d.send({ t: 'timer', id: 'retry|a#1', due })
    expect(d.spawns).toBe(2)
    d.drain()
    expect(d.inst('a').status).toBe('failed')
    expect(d.s.cards[0]?.view.kind).toBe('nodeFailed')
  })

  it('Stop ends the wait', () => {
    const d = new FlowDriver(line, { ...failing, retry: false }).run()
    const due = d.s.timers['retry|a#1'] ?? 0
    d.send({ t: 'user', cmd: { kind: 'stop' } })
    d.drain()
    expect(d.s.status).toBe('cancelled')
    expect(d.of('clearTimer').map((e) => e.id)).toContain('retry|a#1')
    d.send({ t: 'timer', id: 'retry|a#1', due })
    expect(d.spawns).toBe(1)
  })

  it('a quit during the wait pauses the node, and nothing starts until Resume', () => {
    const d = new FlowDriver(line, { ...failing, retry: false }).run()
    d.send({ t: 'quit' })
    expect(d.inst('a').status).toBe('paused')
    d.crash()
    expect(d.s.timers).toEqual({})
    expect(d.spawns).toBe(1)
    expect(d.s.cards.map((c) => c.view.kind)).toEqual(['flowPaused'])
  })

  it('does not repeat a failure that would only fail again (signed out)', () => {
    const d = new FlowDriver(line, { answer: () => ({ fail: 'auth_required' }) }).run()
    expect(d.spawns).toBe(1)
    expect(d.inst('a').status).toBe('failed')
    expect(d.s.cards[0]?.view.kind).toBe('nodeFailed')
  })
})

describe('Skip node', () => {
  const w = wf(
    [
      node.start(),
      node.agent('a', 'writer'),
      node.check('scan', { check: 'scan' }),
      node.agent('b', 'reader', { output: 'findings' }),
      node.end(),
    ],
    [
      ['start', 'a'],
      ['a', 'scan'],
      ['scan', 'b'],
      ['b', 'end'],
    ],
  )

  it('records what a failed editing node left: the scan and the reviewers see it', () => {
    const d = new FlowDriver(w, {
      answer: (i) => (i.node === 'a' ? { fail: true } : { text: 'NO FINDINGS' }),
      card: () => ({ choiceId: FLOW_CHOICE.skip }),
    }).run()
    expect(d.inst('a').status).toBe('skipped')
    expect(d.inst('a').reason).toBe(FLOW_NOTE.skipped('Writer'))
    expect(d.of('scan')).toHaveLength(1)
    const diff = d.of('spawn').find((e) => e.inst === 'b#1')?.diff
    expect(diff?.from).toBe(d.s.snaps.base?.commit)
    expect(diff?.to).toBe(d.inst('a').endSnap?.commit)
    expect(diff?.to).not.toBe(diff?.from)
    expect(d.s.filesChanged).toBe(1)
    expect(d.s.status).toBe('completed')
  })

  it('does the same for one that was paused', () => {
    const d = new FlowDriver(w, {
      answer: (i) => (i.node === 'a' ? { hang: true } : { text: 'NO FINDINGS' }),
    }).run()
    d.crash()
    d.pick('flowPaused', FLOW_CHOICE.skip)
    expect(d.inst('a').status).toBe('skipped')
    expect(d.of('scan')).toHaveLength(1)
    expect(d.s.status).toBe('completed')
  })
})

describe('a join that takes the first input', () => {
  it('closes the card of an input that failed: the run ends and gives the folder back', () => {
    const w = wf(
      [
        node.start(),
        node.agent('x', 'reader'),
        node.agent('y', 'reader'),
        node.join('j', 'first'),
        node.end(),
      ],
      [
        ['start', 'x'],
        ['start', 'y'],
        ['x', 'j'],
        ['y', 'j'],
        ['j', 'end'],
      ],
    )
    const d = new FlowDriver(w, { answer: (i) => (i.node === 'y' ? { fail: true } : { hang: true }) }).run()
    expect(d.s.cards.map((c) => c.view.kind)).toEqual(['nodeFailed'])
    d.finish('x#1')
    expect(d.s.cards).toEqual([])
    expect(d.inst('y').status).toBe('cancelled')
    expect(d.s.status).toBe('completed')
    expect(d.s.lock).toBe('none')
  })

  const chain = (extra: [string, string][] = []): Workflow =>
    wf(
      [
        node.start(),
        node.agent('a', 'reader'),
        node.agent('b', 'reader'),
        node.agent('c', 'reader'),
        node.join('j', 'first'),
        node.agent('side', 'reader'),
        node.end(),
      ],
      [
        ['start', 'a'],
        ['a', 'b'],
        ['b', 'j'],
        ['start', 'c'],
        ['c', 'j'],
        ['j', 'side'],
        ['side', 'end'],
        ...extra,
      ],
    )

  it('stops the whole way to it, and never begins the rest of that way', () => {
    const d = new FlowDriver(chain(), { answer: (i) => ({ hang: i.node === 'a' }) }).run()
    expect(d.inst('a').status).toBe('cancelled')
    expect(d.inst('b').status).toBe('skipped')
    expect(d.of('spawn').map((e) => e.inst)).toEqual(['a#1', 'c#1', 'side#1'])
    expect(d.s.status).toBe('completed')
  })

  it('lets a node that also leads somewhere else go on', () => {
    const d = new FlowDriver(chain([['a', 'end']]), { answer: (i) => ({ hang: i.node === 'a' }) }).run()
    expect(d.live.has('a#1')).toBe(true)
    expect(d.s.insts['b#1']?.status).toBe('skipped')
    d.finish('a#1')
    expect(d.inst('a').status).toBe('done')
    expect(d.s.status).toBe('completed')
  })

  it('stops the sides of a Best of that lost, and hands back their copies', () => {
    const w = wf(
      [
        node.start(),
        node.bestOf('bo', 'writer', [{ vendor: 'claude' }, { vendor: 'claude', model: 'opus' }], 'checks'),
        node.agent('c', 'reader'),
        node.join('j', 'first'),
        node.end(),
      ],
      [
        ['start', 'bo'],
        ['start', 'c'],
        ['bo', 'j'],
        ['c', 'j'],
        ['j', 'end'],
      ],
    )
    const d = new FlowDriver(w, { answer: () => ({ hang: true }) }).run()
    expect(d.live.size).toBe(3)
    d.finish('c#1')
    expect(d.live.size).toBe(0)
    expect(d.inst('bo').status).toBe('cancelled')
    expect(d.leftCopies()).toEqual([])
    expect(d.s.status).toBe('completed')
  })
})

describe('copies', () => {
  it('Stop hands back the copies of sides that were still building', () => {
    const d = new FlowDriver(best('checks'), { answer: () => ({ hang: true }) }).run()
    d.send({ t: 'user', cmd: { kind: 'stop' } })
    d.drain()
    expect(d.s.status).toBe('cancelled')
    expect(d.of('copy')).toHaveLength(2)
    expect(d.leftCopies()).toEqual([])
  })

  it('a second attempt builds in copies of its own, and the first ones go', () => {
    let spawn = 0
    const d = new FlowDriver(best('checks'), { answer: () => (spawn++ < 2 ? { fail: true } : {}) }).run()
    expect(d.s.status).toBe('completed')
    const ids = d.of('copy').map((e) => e.copyId)
    expect(new Set(ids).size).toBe(4)
    expect(d.leftCopies()).toEqual([])
  })

  it('a crash hands back what was built, and a copy that was still being made', () => {
    const d = new FlowDriver(best('checks'), { answer: () => ({ hang: true }) })
    d.send({ t: 'created' })
    // The lock, the base, the start, then the first of the two copies.
    while (d.s.insts['bo#1']?.sides?.[0]?.copyPath === undefined) {
      const ev = d.queue.shift()
      if (ev === undefined) throw new Error('no copy was made')
      d.send(ev)
    }
    d.crash()
    const dropped = d.of('dropCopies').flatMap((e) => e.copies)
    expect(dropped.map((c) => c.path !== undefined)).toEqual([true, false])
    expect(d.leftCopies()).toEqual([])
    d.pick('flowPaused', FLOW_CHOICE.skip)
    expect(d.s.status).toBe('completed')
  })
})

describe('reviews', () => {
  const w = wf(
    [node.start(), node.agent('rev', 'reader', { output: 'findings' }), node.end()],
    [
      ['start', 'rev'],
      ['rev', 'end'],
    ],
  )

  it('an empty answer is a failure, not a clean review', () => {
    const d = new FlowDriver(w, { answer: () => ({ text: '' }) }).run()
    expect(d.spawns).toBe(2)
    expect(d.inst('rev').status).toBe('failed')
    expect(d.s.cards[0]?.view.body).toBe(FLOW_NOTE.noFindingsAnswer)
    expect(d.s.findings.bySource['rev']).toBeUndefined()
    expect(d.s.outcome).toBeUndefined()
  })

  it('a second answer that says something is taken', () => {
    let n = 0
    const d = new FlowDriver(w, { answer: () => ({ text: n++ === 0 ? ' \n' : 'NO FINDINGS' }) }).run()
    expect(d.s.status).toBe('completed')
    expect(d.s.outcome).toBe('clean')
  })
})

describe('checks', () => {
  const OVERRIDES = {
    depth: 'full',
    gates: { afterPlan: false, beforeFix: false },
    verify: { enabled: true, commands: [{ name: 'check', run: ['node', 'check.mjs'] }] },
    passes: { review: { enabled: true }, critic: { enabled: false }, fix: { rounds: 3 } },
  }

  it('a failure a re-check called resolved is open again when the check fails again', () => {
    const w = wf(
      [
        node.start(),
        node.agent('rev', 'reader', { output: 'findings' }),
        node.check('pre'),
        node.loop('l', {
          maxRounds: 4,
          until: {
            kind: 'all',
            of: [
              { kind: 'findings', op: '==', value: 0, severity: 'must' },
              { kind: 'check', node: 'post', is: 'passed' },
            ],
          },
        }),
        node.agent('fix', 'fixer', { role: 'fix' }),
        node.check('post'),
        node.agent('again', 'rechecker', { role: 'recheck', state: 'on', output: 'findings' }),
        node.end(),
      ],
      [
        ['start', 'rev'],
        ['rev', 'pre'],
        ['pre', 'l'],
        ['l', 'fix', 'body'],
        ['fix', 'post'],
        ['post', 'again'],
        ['again', 'l'],
        ['l', 'end', 'done'],
      ],
    )
    // The check fails, passes after round 1, fails again after round 2 and passes after round 3.
    const verdicts = [false, true, false, true]
    let checks = 0
    const given: string[][] = []
    const d = new FlowDriver(w, {
      verify: () => verdicts[checks++] ?? true,
      answer: (i) => {
        if (i.node === 'rev') return { text: MUST }
        if (i.node === 'fix') given.push((i.given ?? []).map((f) => f.source))
        // It calls the check resolved from round 1 on, the review's finding from round 2.
        if (i.node === 'again') return { text: i.round === 1 ? 'F1 open: no\nF2 resolved' : 'F1 resolved' }
        return { text: 'done' }
      },
    }).run()
    expect(d.s.status).toBe('completed')
    expect(given).toEqual([['review', 'verify'], ['review'], ['verify']])
    expect(d.s.loops['l']).toMatchObject({ round: 3, stop: 'green' })
    expect(d.s.outcome).toBe('fixed')
  })

  it('the re-check is asked about reviews only: the check itself says whether it passes', () => {
    let checks = 0
    const d = new FlowDriver(
      builtinWorkflow(),
      { verify: () => checks++ > 0, answer: () => ({ text: 'NO FINDINGS' }) },
      { overrides: OVERRIDES, depth: 'full' },
    ).run()
    expect(d.inst('fix').status).toBe('done')
    expect(d.inst('recheck').reason).toBe('nothing to check')
    expect(d.s.findings.resolved).toEqual([])
    expect(d.s.outcome).toBe('fixed')
  })

  const single = wf(
    [node.start(), node.agent('a', 'writer'), node.check('test'), node.end()],
    [
      ['start', 'a'],
      ['a', 'test'],
      ['test', 'end'],
    ],
  )

  it('commands that did not run are neither passed nor failed, and a note names them', () => {
    const d = new FlowDriver(single, { verify: () => 'skipped-untrusted' }).run()
    expect(d.s.status).toBe('completed')
    expect(d.s.outcome).toBe('findings-open')
    expect(d.inst('test').check?.passed).toBe(false)
    expect(d.s.notes).toEqual([
      'test: check did not run, so it does not count as passed. Not trusted for this project yet.',
    ])
    // Checks that ran and passed are as before.
    expect(new FlowDriver(single).run().s.outcome).toBe('clean')
  })

  it.each(['passed', 'failed'] as const)(
    'a branch on "%s" takes neither for a check that did not run',
    (is) => {
      const w = wf(
        [
          node.start(),
          node.check('test'),
          node.branch('br', { kind: 'check', node: 'test', is }),
          node.agent('yes', 'reader'),
          node.agent('no', 'reader'),
          node.end(),
        ],
        [
          ['start', 'test'],
          ['test', 'br'],
          ['br', 'yes', 'yes'],
          ['br', 'no', 'no'],
          ['yes', 'end'],
          ['no', 'end'],
        ],
      )
      expect(new FlowDriver(w, { verify: () => 'skipped-untrusted' }).run().ran()).toEqual(['test', 'no'])
    },
  )

  it('a loop stops when only a check that did not run keeps it from green', () => {
    const w = wf(
      [
        node.start(),
        node.loop('l', { maxRounds: 5, until: { kind: 'check', node: 'test', is: 'passed' } }),
        node.agent('work', 'writer'),
        node.check('test'),
        node.end(),
      ],
      [
        ['start', 'l'],
        ['l', 'work', 'body'],
        ['work', 'test'],
        ['test', 'l'],
        ['l', 'end', 'done'],
      ],
    )
    const d = new FlowDriver(w, { verify: () => 'skipped-untrusted' }).run()
    expect(d.s.loops['l']).toMatchObject({ round: 1, stop: 'no-progress' })
    expect(d.s.outcome).toBe('findings-open')
    expect(d.s.notes.some((n) => n.includes('another round could not confirm anything'))).toBe(true)
  })
})
