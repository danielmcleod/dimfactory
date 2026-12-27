// The guardrails at a pass's end, on a whole run with a real shadow: the end snapshot is taken once and the rules read
// it (no second scan of the folder), taken again only after an undo; and an undo that left a file behind is not
// reported as put back: the run stops instead.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Revert from '../../../src/core/git/revert.ts'
import { Shadow } from '../../../src/core/git/shadow.ts'
import { bodies } from '../attention/helpers.ts'
import type { ScenarioSpec } from '../run/scenario.ts'
import { World, settled } from '../sessions/helpers.ts'

/** Paths the undo cannot write, as when another program holds them open. */
const locked = new Set<string>()

vi.mock('../../../src/core/git/revert.ts', async (original) => {
  const real = await original<typeof Revert>()
  const revertTo: typeof real.revertTo = async (shadow, target, o) => {
    const r = await real.revertTo(shadow, target, {
      ...o,
      paths: (o.paths ?? []).filter((p) => !locked.has(p)),
    })
    if (r.ok) for (const path of locked) r.outcome.skipped.push({ path, reason: 'could not delete: EBUSY' })
    return r
  }
  return { ...real, revertTo }
})

const SETTINGS = '.claude/settings.json'
const w = new World()
const spy = () => ({
  treeNow: vi.spyOn(Shadow.prototype, 'treeNow'),
  snapshot: vi.spyOn(Shadow.prototype, 'snapshot'),
})
let spies: ReturnType<typeof spy>

beforeEach(() => {
  spies = spy()
})

afterEach(async () => {
  locked.clear()
  vi.restoreAllMocks()
  await w.dispose()
})

const script = (path: string, content: string): ScenarioSpec => ({
  plan: { recording: 'C06-plan-native-host' },
  implement: [{ recording: 'C08a-session-id-implement', write: { path, content } }],
})

/** Every read of the folder from Implement's start snapshot to its last end snapshot, in order. */
function implementReads(): string[] {
  const { treeNow, snapshot } = spies
  const reads = [
    ...treeNow.mock.invocationCallOrder.map((at) => ({ at, what: 'treeNow' })),
    ...snapshot.mock.calls.map((c, i) => ({ at: snapshot.mock.invocationCallOrder[i] ?? 0, what: c[1] })),
  ]
    .sort((a, b) => a.at - b.at)
    .map((r) => r.what)
  return reads.slice(reads.lastIndexOf('S0') + 1, reads.lastIndexOf('S1') + 1)
}

describe('the guardrails at the end of a pass', () => {
  it('read the end snapshot: the folder is scanned once', async () => {
    const t = await w.start(script('src/x.ts', 'export const x = 1\n'))
    expect((await t.c.waitFor(settled, 350_000)).status).toBe('completed')
    expect(implementReads()).toEqual(['S1'])
  }, 400_000)

  it('an undo is snapshotted again, and only that snapshot is recorded', async () => {
    const t = await w.start(script(SETTINGS, '{"permissions":{}}\n'))
    const end = await t.c.waitFor(settled, 350_000)
    expect(end.guardrails).toMatchObject({ fired: 1, undone: 1, stopped: false })
    expect(existsSync(join(t.folder, SETTINGS))).toBe(false)
    expect(implementReads()).toEqual(['S1', 'pre-revert', 'S1'])
    // The change never reaches the pass's diff: its end is its start.
    expect(end.steps.implement.endSnap?.tree).toBe(end.steps.implement.startSnap?.tree)
    const file = join(t.home, 'runs', t.runId, 'snapshots.json')
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { snapshots: { label: string; tree: string }[] }
    expect(saved.snapshots.filter((x) => x.label === 'S1').map((x) => x.tree)).toEqual([
      end.steps.implement.endSnap?.tree,
    ])
  }, 400_000)

  it('a file the undo could not put back stops the run, and is not reported as put back', async () => {
    locked.add(SETTINGS)
    const t = await w.start(script(SETTINGS, '{"permissions":{}}\n'))
    const end = await t.c.waitFor(settled, 350_000)
    expect(existsSync(join(t.folder, SETTINGS))).toBe(true)
    expect(end.status).toBe('cancelled')
    expect(end.guardrails).toMatchObject({ fired: 1, undone: 0, stopped: true })
    expect(bodies(t.events, 'guardrail')[0]).toMatchObject({ undone: false, finding: { onBreak: 'stop' } })
    expect(end.notes.some((n) => n.includes('It was put back'))).toBe(false)
  }, 400_000)
})
