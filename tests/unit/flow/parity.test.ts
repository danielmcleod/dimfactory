// Parity: the Built-in workflow run through reduceFlow with stub answers visits its nodes in the classic engine's
// order (STEP_KEYS), turns off what the settings turn off (`auto` as the settings say), skips a Fix with nothing to
// fix as the classic engine does, and repeats Fix, its check and the re-check until green.
import { describe, expect, it } from 'vitest'
import { STEP_KEYS } from '@shared/run.ts'
import type { StepKey } from '@shared/run.ts'
import { builtinWorkflow } from '@shared/workflow.ts'
import { CHOICE } from '@core/supervisor/cards.ts'
import { FlowDriver } from './driver.ts'

/** The classic step a Built-in node stands for. */
const STEP_OF: Readonly<Record<string, StepKey>> = {
  'verify-red': 'verify:red',
  'verify-1': 'verify:1',
  'verify-2': 'verify:2',
  direct: 'implement',
}
const stepOf = (node: string): StepKey | undefined =>
  STEP_OF[node] ?? ((STEP_KEYS as readonly string[]).includes(node) ? (node as StepKey) : undefined)

/** Each step's first visit, in the order the run reached them. */
function firstVisits(nodes: readonly string[]): StepKey[] {
  const out: StepKey[] = []
  for (const n of nodes) {
    const k = stepOf(n)
    if (k !== undefined && !out.includes(k)) out.push(k)
  }
  return out
}

const inClassicOrder = (steps: readonly StepKey[]): boolean =>
  steps.every((k, i) => i === 0 || STEP_KEYS.indexOf(steps[i - 1] as StepKey) < STEP_KEYS.indexOf(k))

const OVERRIDES = {
  depth: 'full',
  gates: { afterPlan: true, beforeFix: true },
  verify: { enabled: true, commands: [{ name: 'check', run: ['node', 'check.mjs'] }] },
  passes: { review: { enabled: true }, critic: { enabled: true }, fix: { rounds: 3 } },
}

const approve = (c: {
  kind: string
  payload: unknown
}): { choiceId: string; input?: string[] } | undefined => {
  if (c.kind === 'gate:afterPlan') return { choiceId: CHOICE.approve }
  if (c.kind === 'gate:beforeFix')
    return { choiceId: CHOICE.continueFix, input: (c.payload as { selected: string[] }).selected }
  return undefined
}

describe('parity: the Built-in workflow through the Flow engine', () => {
  it('a clean run: Plan, its gate, Implement, Verify, the scan, the reviewers; Fix skipped with nothing to fix', () => {
    const d = new FlowDriver(
      builtinWorkflow(),
      { card: approve, answer: () => ({ text: 'NO FINDINGS' }) },
      { overrides: OVERRIDES, depth: 'full' },
    ).run()
    expect(d.s.status).toBe('completed')
    const visited = firstVisits(d.ran())
    expect(inClassicOrder(visited)).toBe(true)
    expect(visited).toEqual(['plan', 'implement', 'verify:1', 'scan', 'review', 'critic'])
    expect(d.inst('gate-plan').status).toBe('done')
    // Nothing to fix: Fix, its check and the re-check are skipped, and so is the Fix gate.
    expect(d.inst('gate-fix').status).toBe('skipped')
    expect(d.inst('fix').reason).toBe('nothing to fix')
    expect(d.inst('verify-2').reason).toBe('no changes since the last check')
    expect(d.inst('recheck').reason).toBe('nothing to check')
    // Off by default: Clarify, Research, Tests, the red check, the acceptance review, Deploy, Explain.
    for (const n of ['clarify', 'research', 'tests', 'verify-red', 'acceptance', 'deploy', 'explain']) {
      expect([n, d.inst(n).status, d.inst(n).reason]).toEqual([n, 'skipped', 'off'])
    }
    // The Quick build's path is not taken.
    expect(d.inst('direct').dead).toBe(true)
    expect(d.s.outcome).toBe('clean')
  })

  it('findings: the Fix gate, then Fix, Verify after Fix and the re-check until green, in the classic order', () => {
    let reviewed = 0
    const d = new FlowDriver(
      builtinWorkflow(),
      {
        card: approve,
        answer: (inst) => {
          if (inst.node === 'review' && reviewed++ === 0)
            return {
              text: [
                '- [must] `src/cli.ts:12` The flag prints nothing. Print it.',
                '- [must] `test/cli.test.ts:1` No test covers the flag. Add one.',
              ].join('\n'),
            }
          // Each re-check finds the first finding it was asked about resolved: one per round.
          if (inst.node === 'recheck') return { text: 'F1 resolved' }
          return { text: 'NO FINDINGS' }
        },
      },
      { overrides: OVERRIDES, depth: 'full' },
    ).run()
    expect(d.s.status).toBe('completed')
    const visited = firstVisits(d.ran())
    expect(inClassicOrder(visited)).toBe(true)
    expect(visited).toEqual([
      'plan',
      'implement',
      'verify:1',
      'scan',
      'review',
      'critic',
      'fix',
      'verify:2',
      'recheck',
    ])
    expect(d.inst('gate-fix').status).toBe('done')
    expect(d.s.loops['fix-loop']).toMatchObject({ round: 2, stop: 'green' })
    expect(d.inst('fix', 2).status).toBe('done')
    expect(d.s.insts['fix#3']).toBeUndefined()
    expect(d.s.outcome).toBe('fixed')
  })

  it('Quick: the depth branch takes the direct path (the Quick build, then the same checks)', () => {
    const d = new FlowDriver(
      builtinWorkflow(),
      { card: approve },
      { overrides: OVERRIDES, depth: 'direct' },
    ).run()
    expect(d.s.status).toBe('completed')
    const visited = firstVisits(d.ran())
    expect(visited[0]).toBe('implement')
    expect(d.inst('direct').status).toBe('done')
    expect(d.inst('plan').dead).toBe(true)
    expect(inClassicOrder(visited)).toBe(true)
  })
})
