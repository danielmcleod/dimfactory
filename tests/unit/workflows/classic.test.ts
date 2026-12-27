// The classic engine: a workflow that keeps the Built-in's shape compiles to a config layer of run overrides (only
// what it states; `auto` sets nothing), anything else is Flow with plain reasons. Parity: the Built-in and an unchanged
// copy compile to an empty layer, and resolving with the Built-in equals resolving with no workflow for every built-in
// profile and recipe. The workflow layer sits between the recipe and the run (provenance `workflow`), and the Quick
// shape takes a workflow's Quick build agent.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunOverridesZ } from '@shared/config-schema.ts'
import type { RunOverrides } from '@shared/config-schema.ts'
import { recipeOverrides } from '@shared/recipes.ts'
import { FIX_LOOP_UNTIL, builtinWorkflow, classify } from '@shared/workflow.ts'
import type { Agent, Workflow, WorkflowClass, WorkflowNode } from '@shared/workflow.ts'
import { BUILTIN_PROFILE_NAMES } from '@core/config/defaults.ts'
import { resolve } from '@core/config/resolve.ts'
import { directLayer } from '@core/depth/decide.ts'
import { readBuiltinRecipes } from '@core/recipes/load.ts'

const DASHES = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`)

function edited(fn: (w: Workflow) => void): Workflow {
  const w = builtinWorkflow()
  fn(w)
  return w
}
const nodeOf = (w: Workflow, id: string): Record<string, unknown> =>
  w.nodes.find((n) => n.id === id) as unknown as Record<string, unknown>
/** The Built-in with node `id` changed. */
const withNode = (id: string, patch: Record<string, unknown>): Workflow =>
  edited((w) => Object.assign(nodeOf(w, id), patch))

function layerOf(c: WorkflowClass): RunOverrides {
  if (c.engine !== 'classic') throw new Error(`flow: ${c.reasons.join('; ')}`)
  expect(RunOverridesZ.safeParse(c.layer).success).toBe(true)
  return c.layer
}
function reasonsOf(c: WorkflowClass): string[] {
  if (c.engine !== 'flow') throw new Error(`classic: ${JSON.stringify(c.layer)}`)
  for (const r of c.reasons) expect(r).not.toMatch(DASHES)
  return c.reasons
}

const copyAgent = (id: string, role: Agent['role'], extra: Partial<Agent> = {}): Agent => ({
  id,
  version: 1,
  name: id,
  role,
  promptTemplate: `agent-${id}`,
  ...extra,
})

describe('parity', () => {
  it('the Built-in compiles to an empty layer', () => {
    expect(classify(builtinWorkflow())).toEqual({ engine: 'classic', layer: {} })
  })

  it('so does an unchanged copy (new id, name, basedOn, labels, notes and positions)', () => {
    const copy = edited((w) => {
      w.id = 'my-workflow'
      w.name = 'My workflow'
      w.basedOn = 'builtin'
      for (const n of w.nodes) {
        n.position = { x: n.position.x + 13, y: n.position.y - 7 }
        n.label = `My ${n.id}`
        n.note = 'moved'
      }
    })
    expect(classify(copy)).toEqual({ engine: 'classic', layer: {} })
  })

  it('resolving with the Built-in equals resolving with no workflow, for every built-in profile and recipe', () => {
    const builtin = layerOf(classify(builtinWorkflow()))
    const recipes = [undefined, ...readBuiltinRecipes().map((v) => v.recipe)]
    for (const profile of BUILTIN_PROFILE_NAMES) {
      for (const r of recipes) {
        const base = {
          profile,
          ...(r !== undefined ? { recipe: { id: r.id, value: recipeOverrides(r) } } : {}),
        }
        const without = resolve(base)
        const withBuiltin = resolve({ ...base, workflow: { id: 'builtin', value: builtin } })
        expect(withBuiltin.config, `${profile} ${r?.id ?? 'no recipe'}`).toEqual(without.config)
        expect(withBuiltin.provenance).toEqual(without.provenance)
      }
    }
  })
})

describe('the compile table: one row each', () => {
  const row = (w: Workflow, agents?: Agent[]): RunOverrides => layerOf(classify(w, agents))

  it('depth: the depth key (auto sets nothing)', () => {
    expect(row(withNode('depth', { depth: 'direct' }))).toEqual({ depth: 'direct' })
    expect(row(withNode('depth', { depth: 'full' }))).toEqual({ depth: 'full' })
    expect(row(withNode('depth', { depth: 'auto' }))).toEqual({})
  })

  it('clarify: on or off, and the plain clarifier', () => {
    expect(row(withNode('clarify', { state: 'on' }))).toEqual({ passes: { plan: { clarify: true } } })
    expect(row(withNode('clarify', { state: 'off', agent: 'plain-clarifier' }))).toEqual({
      passes: { plan: { clarify: false, clarifyPlain: true } },
    })
  })

  it('research: on or off', () => {
    expect(row(withNode('research', { state: 'off' }))).toEqual({ passes: { plan: { research: false } } })
  })

  it('plan, review, critic, security, fix: on or off', () => {
    for (const p of ['plan', 'review', 'critic', 'security', 'fix'] as const) {
      expect(row(withNode(p, { state: 'off' })), p).toEqual({ passes: { [p]: { enabled: false } } })
      expect(row(withNode(p, { state: 'on' })), p).toEqual({ passes: { [p]: { enabled: true } } })
    }
  })

  it('plan, implement, review, critic, security, fix: a copy agent, vendor, model, effort, mode, extensions', () => {
    for (const p of ['plan', 'implement', 'review', 'critic', 'security', 'fix'] as const) {
      const mode = p === 'implement' || p === 'fix' ? 'autoedit' : 'readonly'
      const w = withNode(p, {
        agent: `my-${p}`,
        vendor: 'codex',
        model: 'gpt-5.5',
        effort: 'high',
        mode,
        extensions: 'allowed',
      })
      expect(row(w, [copyAgent(`my-${p}`, p)]), p).toEqual({
        passes: {
          [p]: {
            promptTemplate: `agent-my-${p}`,
            vendor: 'codex',
            model: 'gpt-5.5',
            effort: 'high',
            mode,
            extensions: 'allowed',
          },
        },
      })
    }
    // An agent's defaults stand in where the node sets nothing; the node's own setting wins.
    const agent = copyAgent('codex-reviewer', 'review', { defaults: { vendor: 'codex', effort: 'low' } })
    expect(row(withNode('review', { agent: 'codex-reviewer', effort: 'max' }), [agent])).toEqual({
      passes: { review: { promptTemplate: 'agent-codex-reviewer', vendor: 'codex', effort: 'max' } },
    })
  })

  it('direct: its agent is the Quick build template', () => {
    expect(row(withNode('direct', { agent: 'my-quick' }), [copyAgent('my-quick', 'direct')])).toEqual({
      passes: { implement: { directTemplate: 'agent-my-quick' } },
    })
  })

  it('clarify, research, acceptance, recheck, explain: model and effort are routed', () => {
    for (const step of ['clarify', 'research', 'acceptance', 'recheck', 'explain'] as const) {
      expect(row(withNode(step, { model: 'haiku', effort: 'low' })), step).toEqual({
        passes: { routing: { [step]: { model: 'haiku', effort: 'low' } } },
      })
    }
  })

  it('the plan and Fix checks: on asks, off does not', () => {
    expect(row(withNode('gate-plan', { state: 'off' }))).toEqual({ gates: { afterPlan: false } })
    expect(row(withNode('gate-fix', { state: 'on' }))).toEqual({ gates: { beforeFix: true } })
  })

  it('tests: Test-first in the result, not a config key', () => {
    const on = classify(withNode('tests', { state: 'on' }))
    expect(on).toEqual({ engine: 'classic', layer: {}, testFirst: true })
    expect(classify(withNode('tests', { state: 'off' }))).toEqual({
      engine: 'classic',
      layer: {},
      testFirst: false,
    })
  })

  it('verify-1 and verify-2: Verify on or off together', () => {
    const both = edited((w) => {
      nodeOf(w, 'verify-1')['state'] = 'on'
      nodeOf(w, 'verify-2')['state'] = 'on'
    })
    expect(row(both)).toEqual({ verify: { enabled: true } })
    expect(reasonsOf(classify(withNode('verify-1', { state: 'off' })))).toEqual([
      'Verify and Verify after Fix are on or off together on the classic engine',
    ])
  })

  it('acceptance: the acceptance review', () => {
    expect(row(withNode('acceptance', { state: 'on' }))).toEqual({ passes: { review: { acceptance: true } } })
  })

  it("implement: continue Plan's session, or a fresh one", () => {
    expect(row(withNode('implement', { session: { continue: 'plan' } }))).toEqual({
      passes: { implement: { continuePlan: true } },
    })
    expect(row(withNode('implement', { session: 'fresh' }))).toEqual({
      passes: { implement: { continuePlan: false } },
    })
  })

  it("fix: continue Implement's session or a fresh one, and what sends a finding to Fix", () => {
    expect(row(withNode('fix', { session: 'fresh', fixTrigger: 'all' }))).toEqual({
      passes: { fix: { reuseSession: false, trigger: 'all' } },
    })
    expect(row(withNode('fix', { session: { continue: 'implement' } }))).toEqual({
      passes: { fix: { reuseSession: true } },
    })
  })

  it('fix-loop: rounds and budgets', () => {
    expect(row(withNode('fix-loop', { maxRounds: 3, maxCostUsd: 2, maxMinutes: 30 }))).toEqual({
      passes: { fix: { rounds: 3, maxCostUsd: 2, maxMinutes: 30 } },
    })
  })

  it('recheck: the re-check after Fix', () => {
    expect(row(withNode('recheck', { state: 'off' }))).toEqual({ passes: { fix: { recheck: false } } })
  })

  it('deploy: the Deploy step', () => {
    expect(row(withNode('deploy', { state: 'on' }))).toEqual({ passes: { implement: { deploy: true } } })
  })

  it('explain: on or off, and the plain explainer', () => {
    expect(row(withNode('explain', { state: 'on', agent: 'plain-explainer' }))).toEqual({
      passes: { plan: { explain: true, explainPlain: true } },
    })
  })
})

describe('Classic or Flow: the reasons', () => {
  it('a step removed says to turn it off instead', () => {
    const w = edited((wf) => {
      wf.nodes = wf.nodes.filter((n) => n.id !== 'plan')
      wf.edges = wf.edges.filter((e) => e.from !== 'plan' && e.to !== 'plan')
      wf.edges.push({ id: 'skip', from: 'research', to: 'gate-plan' })
    })
    expect(reasonsOf(classify(w))).toContain(
      'Plan was removed: turn it off instead to keep the classic engine',
    )
  })

  it('a custom node is named', () => {
    const w = edited((wf) => {
      wf.nodes.push({
        id: 'tone',
        kind: 'agent',
        agent: 'reviewer',
        state: 'auto',
        output: 'findings',
        label: 'tone check',
        position: { x: 0, y: 0 },
      } satisfies WorkflowNode)
      wf.edges.push(
        { id: 'to-tone', from: 'explain', to: 'tone' },
        { id: 'tone-end', from: 'tone', to: 'end' },
      )
    })
    expect(reasonsOf(classify(w))).toContain("Custom agent node 'tone check'")
  })

  it('steps in another order say which runs first', () => {
    const w = edited((wf) => {
      const drop = new Set([
        'e-implement-verify-1',
        'e-direct-verify-1',
        'e-verify-1-scan',
        'e-scan-acceptance',
      ])
      wf.edges = wf.edges.filter((e) => !drop.has(e.id))
      wf.edges.push(
        { id: 'a', from: 'implement', to: 'scan' },
        { id: 'b', from: 'direct', to: 'scan' },
        { id: 'c', from: 'scan', to: 'verify-1' },
        { id: 'd', from: 'verify-1', to: 'acceptance' },
      )
    })
    const reasons = reasonsOf(classify(w))
    expect(reasons).toContain('Secret scan runs before Verify here')
    expect(reasons).toContain('Implement now leads to Secret scan')
  })

  it('settings with no config key need the Flow engine', () => {
    const cases: [Workflow, string, Agent[]?][] = [
      [
        withNode('research', { agent: 'my-research' }),
        'Research: the agent my-research needs the Flow engine',
        [copyAgent('my-research', 'research')],
      ],
      [withNode('clarify', { vendor: 'codex' }), 'Clarify: a vendor of its own needs the Flow engine'],
      [withNode('clarify', { mode: 'readonly' }), 'Clarify: a mode needs the Flow engine'],
      [withNode('tests', { model: 'opus' }), 'Tests: a model of its own needs the Flow engine'],
      [
        withNode('reviewers', { rule: 'any' }),
        'Reviewers: waiting for any one of them needs the Flow engine',
      ],
      [
        withNode('fix-loop', { until: { kind: 'always' } }),
        'Fix until green: another stop rule needs the Flow engine',
      ],
      [withNode('fix-loop', { maxRounds: 5 }), 'Fix until green: more than 3 rounds needs the Flow engine'],
      [
        withNode('fix-loop', { stopOnNoProgress: false }),
        'Fix until green: going on without progress needs the Flow engine',
      ],
      [withNode('implement', { state: 'off' }), 'Implement: turning Implement off needs the Flow engine'],
      [withNode('review', { output: 'json' }), 'Review: another output (json) needs the Flow engine'],
      [withNode('fix', { session: { fork: 'implement' } }), 'Fix: this session choice needs the Flow engine'],
      [
        withNode('gate-plan', { question: 'Ready?' }),
        'Plan check: a question of its own needs the Flow engine',
      ],
      [
        withNode('depth', { when: { kind: 'always' } }),
        'How big is it?: a condition of its own needs the Flow engine',
      ],
      [withNode('verify-red', { state: 'on' }), 'Red check follows Tests on the classic engine'],
    ]
    for (const [w, reason, agents] of cases) expect(reasonsOf(classify(w, agents)), reason).toContain(reason)
    // The fix loop's own stop rule, written out again, stays classic.
    expect(classify(withNode('fix-loop', { until: structuredClone(FIX_LOOP_UNTIL) })).engine).toBe('classic')
  })
})

describe('the workflow layer in resolve', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dimf-wf-layer-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('sits above the recipe and below the run, with provenance workflow and via workflow:<id>', () => {
    const bugFix = readBuiltinRecipes().find((v) => v.recipe.id === 'bug-fix')?.recipe
    if (bugFix === undefined) throw new Error('no bug-fix')
    const layer = layerOf(classify(withNode('fix-loop', { maxRounds: 3 })))
    const r = resolve({
      home,
      recipe: { id: 'bug-fix', value: recipeOverrides(bugFix) },
      workflow: { id: 'mine', file: join(home, 'workflows', 'mine.json'), value: layer },
    })
    expect(r.config.passes.fix.rounds).toBe(3)
    expect(r.provenance['/passes/fix/rounds']).toEqual({
      source: 'workflow',
      file: join(home, 'workflows', 'mine.json'),
      via: 'workflow:mine',
    })
    const run = resolve({
      home,
      recipe: { id: 'bug-fix', value: recipeOverrides(bugFix) },
      workflow: { id: 'mine', value: layer },
      run: { passes: { fix: { rounds: 1 } } },
    })
    expect(run.config.passes.fix.rounds).toBe(1)
    expect(run.provenance['/passes/fix/rounds']?.source).toBe('run')
  })

  it("never carries a layer's own workflow key into the resolved config", () => {
    const r = resolve({ home, run: { workflow: 'mine' } })
    expect('workflow' in r.config).toBe(false)
  })

  it("the Quick shape takes a workflow's Quick build agent, even over a chosen Implement prompt", () => {
    mkdirSync(join(home, 'prompts'), { recursive: true })
    writeFileSync(join(home, 'prompts', 'agent-my-builder.md'), 'Build it: {{task}} {{plan}}\n')
    const plain = resolve({ home })
    expect(directLayer(plain.config, []).passes?.implement).toEqual({ promptTemplate: 'direct' })
    const r = resolve({
      home,
      workflow: {
        id: 'mine',
        value: {
          passes: { implement: { directTemplate: 'agent-my-quick', promptTemplate: 'agent-my-builder' } },
        },
      },
    })
    expect(r.config.passes.implement.directTemplate).toBe('agent-my-quick')
    expect(directLayer(r.config, []).passes?.implement).toEqual({ promptTemplate: 'agent-my-quick' })
    // Without a Quick build agent, a chosen Implement prompt still stays.
    const chosen = resolve({ home, run: { passes: { implement: { promptTemplate: 'agent-my-builder' } } } })
    expect(directLayer(chosen.config, []).passes?.implement).toBeUndefined()
  })
})
