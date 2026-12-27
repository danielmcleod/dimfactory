// The Split node in the Flow reducer: the planner divides the task, each part builds in its own copy (up to the
// node's parts at once, none past its cost limit), the parts' checks run one copy at a time when asked, the parts are
// merged, the merged files go into a copy made at the start and from there into the folder. Conflicts go to the merge
// agent (it may change only the conflicted files, and no marker may stay), then to a card: keep the parts that merge
// (Auto does that on its own), or stop. A planner that does not divide builds the task as one part.
import { describe, expect, it } from 'vitest'
import { parseSplitParts } from '@core/flow/machine.ts'
import type { FlowEffect, NodeInst } from '@core/flow/types.ts'
import { FlowDriver, node, wf } from './driver.ts'
import type { Stubs } from './driver.ts'

const PARTS = JSON.stringify({
  parts: [
    { title: 'Page', goal: 'Build the settings page', files: ['src/page.tsx'], keep: ['src/routes.ts'] },
    { title: 'API', goal: 'Add the settings endpoint', files: ['src/api.ts'] },
    { title: 'Docs', goal: 'Document the settings', files: ['docs/settings.md'] },
  ],
})

const flow = (extra: Record<string, unknown> = {}) =>
  wf(
    [node.start(), node.split('split', extra), node.end()],
    [
      ['start', 'split'],
      ['split', 'end'],
    ],
  )

/** The planner answers with the parts; every builder and the merge agent finish. */
function stubs(more: Partial<Stubs> = {}): Stubs {
  return {
    answer: (_inst, _s, side) =>
      side === undefined ? { text: '```json\n' + PARTS + '\n```' } : { text: 'built' },
    ...more,
  }
}

const of = <T extends FlowEffect['t']>(d: FlowDriver, t: T): Extract<FlowEffect, { t: T }>[] =>
  d.effects.filter((e): e is Extract<FlowEffect, { t: T }> => e.t === t)

const splitOf = (d: FlowDriver): NodeInst => d.inst('split')

describe('parseSplitParts', () => {
  it('reads the parts from a fenced block, tidies them, and keeps at most the cap', () => {
    const parts = parseSplitParts('Here:\n```json\n' + PARTS + '\n```', 2)
    expect(parts).toEqual([
      { title: 'Page', goal: 'Build the settings page', files: ['src/page.tsx'], keep: ['src/routes.ts'] },
      { title: 'API', goal: 'Add the settings endpoint', files: ['src/api.ts'], keep: [] },
    ])
  })

  it('names an untitled part, drops one with no goal, and reads nothing from an answer of another shape', () => {
    expect(parseSplitParts(JSON.stringify({ parts: [{ goal: 'Do it' }, { title: 'Empty' }] }), 4)).toEqual([
      { title: 'Part 1', goal: 'Do it', files: [], keep: [] },
    ])
    expect(parseSplitParts('no json here', 4)).toEqual([])
    expect(parseSplitParts(JSON.stringify({ steps: [] }), 4)).toEqual([])
  })
})

describe('reduceFlow: Split', () => {
  it('divides, builds every part in its own copy, merges, writes the merge in and finishes', () => {
    const d = new FlowDriver(flow(), stubs()).run()
    expect(d.s.status).toBe('completed')
    const inst = splitOf(d)
    expect(inst.status).toBe('done')
    expect(inst.split?.parts.map((p) => p.title)).toEqual(['Page', 'API', 'Docs'])
    // The planner, then one builder per part, each in its copy.
    const spawns = of(d, 'spawn')
    expect(spawns[0]?.split).toBe('divide')
    expect(spawns[0]?.cwd).toBeUndefined()
    expect(spawns.slice(1).map((s) => [s.split, s.part, s.cwd])).toEqual([
      ['part', 0, '/copies/20261129T120000Z-abcd.split.1.p1'],
      ['part', 1, '/copies/20261129T120000Z-abcd.split.1.p2'],
      ['part', 2, '/copies/20261129T120000Z-abcd.split.1.p3'],
    ])
    // Every part merged onto the node's start, then a copy at the start takes the merged files, then the apply.
    const merge = of(d, 'merge')[0]
    expect(merge?.base).toBe(inst.startSnap?.tree)
    expect(merge?.parts.map((p) => p.part)).toEqual([0, 1, 2])
    expect(merge?.onConflict).toBe('markers')
    const fill = of(d, 'fill')[0]
    expect(fill?.from).toBe(inst.startSnap?.tree)
    expect(fill?.to).toBe(inst.split?.merge?.tree)
    const adopt = of(d, 'adopt')[0]
    expect(adopt?.side).toBe(3)
    expect(adopt?.copyId).toBe('20261129T120000Z-abcd.split.1.merge')
    // No conflict: the merge agent never runs; every copy is removed.
    expect(spawns.filter((s) => s.split === 'merge')).toEqual([])
    const dropped = of(d, 'dropCopies').flatMap((x) => x.copies.map((c) => c.copyId))
    expect(dropped).toHaveLength(4)
    expect(inst.result).toContain('Split into 3 parts.')
    expect(inst.result).toContain('Merged: Page; API; Docs.')
    expect(d.spawns).toBe(d.exits)
  })

  it('builds no more parts at once than its concurrency', () => {
    let live = 0
    let most = 0
    const d = new FlowDriver(flow({ concurrency: 1 }), stubs())
    const send = d.send.bind(d)
    d.send = (ev) => {
      const effects = send(ev)
      for (const e of effects) if (e.t === 'spawn' && e.split === 'part') most = Math.max(most, (live += 1))
      if (ev.t === 'exit' && ev.side !== undefined) live -= 1
      return effects
    }
    d.run()
    expect(d.s.status).toBe('completed')
    expect(most).toBe(1)
    expect(of(d, 'spawn').filter((s) => s.split === 'part')).toHaveLength(3)
  })

  it('builds the whole task as one part when the planner does not divide it', () => {
    const d = new FlowDriver(
      flow(),
      stubs({ answer: (_i, _s, side) => ({ text: side === undefined ? 'It is one change.' : 'built' }) }),
    ).run()
    expect(d.s.status).toBe('completed')
    const inst = splitOf(d)
    expect(inst.split?.whole).toBe(true)
    expect(inst.split?.parts).toEqual([{ title: 'The whole task', goal: 'add a flag', files: [], keep: [] }])
    expect(d.s.notes.some((n) => n.includes('built as one part'))).toBe(true)
    expect(inst.result).toContain('Built as one part.')
  })

  it("runs each part's checks one copy at a time when asked, before the merge", () => {
    const d = new FlowDriver(flow({ partChecks: 'serial' }), stubs())
    const order: string[] = []
    const send = d.send.bind(d)
    d.send = (ev) => {
      const effects = send(ev)
      for (const e of effects)
        if (e.t === 'verify' || e.t === 'merge') order.push(e.t === 'verify' ? `v${e.side}` : 'merge')
      return effects
    }
    d.run()
    expect(d.s.status).toBe('completed')
    expect(order).toEqual(['v0', 'v1', 'v2', 'merge'])
  })

  it('a conflict goes to the merge agent in the merge copy; with no markers left the merge is written in', () => {
    const d = new FlowDriver(
      flow(),
      stubs({
        merge: () => ({ conflicts: [{ part: 1, paths: ['src/routes.ts'] }] }),
        changed: (e, s) =>
          e.side !== undefined && e.side.i === s.insts[e.side.inst]?.split?.mergeSide
            ? ['src/routes.ts']
            : ['src/a.ts'],
      }),
    ).run()
    expect(d.s.status).toBe('completed')
    const merger = of(d, 'spawn').find((s) => s.split === 'merge')
    expect(merger?.cwd).toBe('/copies/20261129T120000Z-abcd.split.1.merge')
    // Its changes are counted from the merged files, and only the conflicted files are checked for markers.
    const end = of(d, 'snapshot').find((s) => s.side?.i === 3)
    expect(end?.changedFrom).toBe(splitOf(d).split?.mergedSnap?.commit)
    expect(of(d, 'markers')[0]?.paths).toEqual(['src/routes.ts'])
    expect(of(d, 'adopt')[0]?.side).toBe(3)
    expect(splitOf(d).result).toContain('The merge agent settled: src/routes.ts.')
  })

  it('a merge agent that changes other files opens the card; keeping the parts that merge leaves the conflict out', () => {
    const d = new FlowDriver(
      flow(),
      stubs({
        merge: (e) =>
          e.onConflict === 'markers'
            ? { conflicts: [{ part: 1, paths: ['src/routes.ts'] }] }
            : { skipped: [1] },
        changed: (e, s) =>
          e.side !== undefined && e.side.i === s.insts[e.side.inst]?.split?.mergeSide
            ? ['src/routes.ts', 'src/other.ts']
            : ['src/a.ts'],
      }),
    ).run()
    const card = d.s.cards[0]?.view
    expect(card?.kind).toBe('splitConflict')
    expect(card?.body).toContain('outside the conflicts: src/other.ts')
    expect(card?.body).toContain('API: src/routes.ts')
    expect(splitOf(d).status).toBe('waiting')
    d.send({ t: 'user', cmd: { kind: 'card', cardId: card?.id ?? '', choiceId: 'split-keep' } })
    d.drain()
    expect(d.s.status).toBe('completed')
    // Merged again leaving the conflicting part out, in a second merge copy; the first one is removed.
    const merges = of(d, 'merge')
    expect(merges.map((m) => m.onConflict)).toEqual(['markers', 'skip'])
    expect(
      of(d, 'copy')
        .filter((c) => c.copyId.includes('.merge'))
        .map((c) => c.copyId),
    ).toEqual(['20261129T120000Z-abcd.split.1.merge', '20261129T120000Z-abcd.split.1.merge-2'])
    expect(splitOf(d).result).toContain('Merged: Page; Docs.')
    expect(splitOf(d).result).toContain('Left out: API.')
  })

  it('markers the merge agent left open the card; Stop run stops it', () => {
    const d = new FlowDriver(
      flow(),
      stubs({
        merge: () => ({ conflicts: [{ part: 0, paths: ['src/routes.ts'] }] }),
        changed: () => ['src/routes.ts'],
        markers: () => ['src/routes.ts'],
      }),
    ).run()
    const card = d.s.cards[0]?.view
    expect(card?.body).toContain('Conflict markers are still in: src/routes.ts.')
    d.send({ t: 'user', cmd: { kind: 'card', cardId: card?.id ?? '', choiceId: 'stop' } })
    d.drain()
    expect(d.s.status).not.toBe('completed')
    expect(of(d, 'adopt')).toEqual([])
  })

  it('asks straight away when the node says so, and Auto keeps the parts that merge without asking', () => {
    const conflict = {
      merge: (e: { onConflict: string }) =>
        e.onConflict === 'markers' ? { conflicts: [{ part: 2, paths: ['x.ts'] }] } : { skipped: [2] },
    }
    const asked = new FlowDriver(flow({ onConflict: 'ask' }), stubs(conflict)).run()
    expect(asked.s.cards[0]?.view.kind).toBe('splitConflict')
    expect(of(asked, 'spawn').some((s) => s.split === 'merge')).toBe(false)
    const auto = new FlowDriver(flow({ onConflict: 'ask' }), stubs(conflict), {
      overrides: { auto: true },
    }).run()
    expect(auto.s.status).toBe('completed')
    expect(auto.s.cards).toEqual([])
    expect(auto.s.notes.some((n) => n.includes('The parts that conflicted were left out.'))).toBe(true)
  })

  it('starts no part past its cost limit', () => {
    const d = new FlowDriver(
      flow({ concurrency: 1, maxCostUsd: 1 }),
      stubs({
        answer: (_i, _s, side) =>
          side === undefined ? { text: PARTS, usd: 0.5 } : { text: 'built', usd: 0.6 },
      }),
    ).run()
    expect(d.s.status).toBe('completed')
    const parts = (splitOf(d).sides ?? []).slice(0, 3).map((x) => x.status)
    expect(parts).toEqual(['done', 'skipped', 'skipped'])
    expect(of(d, 'merge')[0]?.parts.map((p) => p.part)).toEqual([0])
    expect(d.s.notes.some((n) => n.includes('reached its cost limit'))).toBe(true)
  })

  it('a part that fails is built once more in its copy, and then nothing is missing', () => {
    let tries = 0
    const d = new FlowDriver(
      flow(),
      stubs({
        answer: (_i, _s, side) =>
          side === undefined
            ? { text: PARTS }
            : side === 1 && tries++ === 0
              ? { fail: true }
              : { text: 'ok' },
      }),
    ).run()
    expect(d.s.status).toBe('completed')
    expect(of(d, 'spawn').filter((s) => s.part === 1)).toHaveLength(2)
    expect(of(d, 'copy')).toHaveLength(4)
    expect(splitOf(d).split?.merge?.merged).toEqual([0, 1, 2])
    expect(d.s.notes).toEqual(['Writer (API) failed (it broke); Dim Factory tried it once more.'])
    expect(d.s.outcome).toBe('clean')
  })

  const apiFails: Partial<Stubs> = {
    answer: (_i, _s, side) =>
      side === undefined ? { text: PARTS } : side === 1 ? { fail: true } : { text: 'ok' },
  }

  it('a part that fails twice is asked about, never dropped silently', () => {
    const d = new FlowDriver(flow(), stubs(apiFails)).run()
    const card = d.s.cards[0]?.view
    expect(card?.kind).toBe('splitConflict')
    expect(card?.body).toContain('API failed (it broke).')
    expect(of(d, 'merge')).toEqual([])
    d.pick('splitConflict', 'split-keep')
    expect(d.s.status).toBe('completed')
    expect(of(d, 'merge')[0]?.parts.map((p) => p.part)).toEqual([0, 2])
    expect(d.s.notes).toContain('Writer: not in the result: API.')
    expect(d.s.outcome).toBe('findings-open')
    expect(d.leftCopies()).toEqual([])
  })

  it('in Auto the run goes on without it, and says what is missing', () => {
    const d = new FlowDriver(flow(), stubs(apiFails), { overrides: { auto: true } }).run()
    expect(d.s.status).toBe('completed')
    expect(d.s.cards).toEqual([])
    expect(d.s.notes).toContain('Writer: API failed (it broke). Dim Factory went on with the rest.')
    expect(d.s.notes).toContain('Writer: not in the result: API.')
    expect(d.s.outcome).toBe('findings-open')
  })

  it('a part git could not merge is asked about, with the files; the others still settle their conflicts', () => {
    const d = new FlowDriver(
      flow(),
      stubs({
        merge: (e) =>
          e.parts.length === 3
            ? { skipped: [1], left: [{ part: 1, paths: ['src/util.ts'] }] }
            : { conflicts: [{ part: 2, paths: ['src/a.ts'] }] },
      }),
    ).run()
    expect(d.s.cards[0]?.view.body).toContain('API could not be merged with the others (src/util.ts).')
    d.pick('splitConflict', 'split-keep')
    expect(d.s.status).toBe('completed')
    expect(of(d, 'merge').map((m) => [m.onConflict, m.parts.map((p) => p.part)])).toEqual([
      ['markers', [0, 1, 2]],
      ['markers', [0, 2]],
    ])
    expect(splitOf(d).result).toContain('The merge agent settled: src/a.ts.')
    expect(d.s.notes).toContain('Writer: not in the result: API.')
  })

  it('parts whose own checks failed: merge every part, or leave them out', () => {
    const run = (o: Partial<Stubs> = {}): FlowDriver =>
      new FlowDriver(
        flow({ partChecks: 'serial' }),
        stubs({ verify: (_i, _s, side) => side !== 1, ...o }),
      ).run()
    const all = run()
    expect(all.s.cards[0]?.view.body).toContain('The checks failed for API.')
    expect(of(all, 'merge')).toEqual([])
    all.pick('splitConflict', 'split-anyway')
    expect(splitOf(all).split?.merge?.merged).toEqual([0, 1, 2])
    expect(all.s.status).toBe('completed')
    const without = run().pick('splitConflict', 'split-keep')
    expect(splitOf(without).split?.merge?.merged).toEqual([0, 2])
    expect(without.s.outcome).toBe('findings-open')
    const auto = new FlowDriver(
      flow({ partChecks: 'serial' }),
      stubs({ verify: (_i, _s, side) => side !== 1 }),
      { overrides: { auto: true } },
    ).run()
    expect(splitOf(auto).split?.merge?.merged).toEqual([0, 1, 2])
    expect(auto.s.notes.some((n) => n.includes('The checks failed for API. Merged anyway'))).toBe(true)
  })

  it('a merge that fails is retried once from the planner, then fails the node with a card', () => {
    const d = new FlowDriver(flow(), stubs({ merge: () => ({ fail: true }) })).run()
    expect(of(d, 'spawn').filter((s) => s.split === 'divide')).toHaveLength(2)
    expect(d.s.cards[0]?.view.kind).toBe('nodeFailed')
    expect(splitOf(d).status).toBe('failed')
  })
})
