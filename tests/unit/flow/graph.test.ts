// The Flow engine's graph (compileGraph) and conditions (evaluate): the Built-in's loop body and its connection
// back, inputs without the back connections, the loop each node repeats in, nested loops, and every predicate kind as a
// table over a hand-made run state.
import { describe, expect, it } from 'vitest'
import { compileGraph, loopsOf, upstreamOf } from '@core/flow/graph.ts'
import { compare, evaluate, valueAt } from '@core/flow/predicates.ts'
import { builtinWorkflow } from '@shared/workflow.ts'
import type { Predicate } from '@shared/workflow.ts'
import type { Finding } from '@shared/findings.ts'
import { FlowDriver, node, wf } from './driver.ts'

describe('compileGraph', () => {
  const g = compileGraph(builtinWorkflow())

  it("the Built-in's Fix loop: its body, the connection back, and the nodes that repeat in it", () => {
    expect([...(g.body.get('fix-loop') ?? [])].sort()).toEqual(['fix', 'recheck', 'verify-2'])
    expect(g.back.get('fix-loop')?.map((e) => e.from)).toEqual(['recheck'])
    expect(g.loopOf.get('fix')).toBe('fix-loop')
    expect(g.loopOf.get('review')).toBeUndefined()
    // The connection back is not an input of the loop.
    expect(g.ins.get('fix-loop')?.map((e) => e.from)).toEqual(['gate-fix'])
    expect(g.start).toBe('start')
  })

  it("keeps each way out's handle, and a join's inputs", () => {
    expect(g.out.get('depth')?.map((e) => [e.to, e.handle])).toEqual([
      ['clarify', 'full'],
      ['direct', 'direct'],
    ])
    expect(g.ins.get('reviewers')?.map((e) => e.from)).toEqual(['review', 'critic', 'security'])
    expect(g.out.get('fix-loop')?.map((e) => e.handle)).toEqual(['body', 'done'])
  })

  it('upstreamOf lists the nearest nodes first', () => {
    const up = upstreamOf(g, 'fix')
    expect(up[0]).toBe('fix-loop')
    expect(up.indexOf('gate-fix')).toBeLessThan(up.indexOf('reviewers'))
  })

  it('a loop inside a loop: the inner loop is the innermost of its body, both of the outer one', () => {
    const w = wf(
      [
        node.start(),
        node.loop('outer', { maxRounds: 2 }),
        node.agent('a', 'writer'),
        node.loop('inner', { maxRounds: 2 }),
        node.agent('b', 'writer'),
        node.end(),
      ],
      [
        ['start', 'outer'],
        ['outer', 'a', 'body'],
        ['a', 'inner'],
        ['inner', 'b', 'body'],
        ['b', 'inner'],
        ['inner', 'outer', 'done'],
        ['outer', 'end', 'done'],
      ],
    )
    const n = compileGraph(w)
    expect(n.loopOf.get('b')).toBe('inner')
    expect(n.loopOf.get('a')).toBe('outer')
    expect(n.loopOf.get('inner')).toBe('outer')
    expect(loopsOf(n, 'b')).toEqual(['inner', 'outer'])
  })
})

describe('predicates', () => {
  const finding = (n: number, severity: 'must' | 'should', title: string): Finding => ({
    id: `f${n}`,
    n,
    severity,
    source: 'review',
    title,
    body: '',
    flags: [],
    round: 1,
  })
  const d = new FlowDriver(
    wf(
      [node.start(), node.agent('a', 'writer'), node.end()],
      [
        ['start', 'a'],
        ['a', 'end'],
      ],
    ),
  )
  const s = structuredClone(d.s)
  s.findings.list = [finding(1, 'must', '`src/a.ts:1` broken'), finding(2, 'should', 'tidy up')]
  s.checks['test'] = { inst: 'test#1', passed: false, results: [] }
  s.outputs['a'] = { inst: 'a#1', text: 'Ship it', json: { verdict: { ok: true }, list: [3, 'x'] } }
  s.spentUsd = 1.5
  s.filesChanged = 4
  const at = s.createdAt + 7 * 60_000

  const table: [Predicate, boolean][] = [
    [{ kind: 'always' }, true],
    [{ kind: 'findings', op: '==', value: 1, severity: 'must' }, true],
    [{ kind: 'findings', op: '>=', value: 2, severity: 'any' }, true],
    [{ kind: 'findings', op: '==', value: 1, severity: 'must', evidence: true }, true],
    [{ kind: 'findings', op: '==', value: 0, severity: 'should', evidence: true }, true],
    [{ kind: 'check', node: 'test', is: 'failed' }, true],
    [{ kind: 'check', node: 'test', is: 'passed' }, false],
    [{ kind: 'check', node: 'never-ran', is: 'passed' }, false],
    [{ kind: 'check', node: 'never-ran', is: 'failed' }, false],
    [{ kind: 'depth', is: 'full' }, true],
    [{ kind: 'changed', op: '>', value: 3 }, true],
    [{ kind: 'cost', op: '<', usd: 1 }, false],
    [{ kind: 'minutes', op: '>=', value: 7 }, true],
    [{ kind: 'output', node: 'a', path: 'verdict.ok', equals: true }, true],
    [{ kind: 'output', node: 'a', path: 'list[1]', equals: 'x' }, true],
    [{ kind: 'output', node: 'a', path: 'list[0]', equals: '3' }, true],
    [{ kind: 'output', node: 'a', path: 'missing', equals: true }, false],
    [{ kind: 'text', node: 'a', contains: 'ship' }, true],
    [{ kind: 'text', node: 'nobody', contains: 'ship' }, false],
    [{ kind: 'all', of: [{ kind: 'always' }, { kind: 'depth', is: 'direct' }] }, false],
    [{ kind: 'any', of: [{ kind: 'always' }, { kind: 'depth', is: 'direct' }] }, true],
    [{ kind: 'not', of: { kind: 'always' } }, false],
  ]
  it.each(table)('%j → %s', (p, want) => {
    expect(evaluate(p, { state: s, at })).toBe(want)
  })

  it('compare and valueAt', () => {
    expect([compare(1, '<', 2), compare(2, '<=', 2), compare(3, '>', 2), compare(2, '==', 3)]).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(valueAt({ a: [{ b: 1 }] }, 'a[0].b')).toBe(1)
    expect(valueAt({ a: 1 }, 'a.b')).toBeUndefined()
  })

  it('the Fix gate leaves out what it was shown and not kept; a finding found after it counts', () => {
    const t = structuredClone(s)
    t.findings.selectedIds = { seen: ['f1', 'f2'], chosen: ['f2'] }
    expect(evaluate({ kind: 'findings', op: '==', value: 0, severity: 'must' }, { state: t, at })).toBe(true)
    t.findings.list.push(finding(3, 'must', 'new'))
    expect(evaluate({ kind: 'findings', op: '==', value: 1, severity: 'must' }, { state: t, at })).toBe(true)
  })
})
