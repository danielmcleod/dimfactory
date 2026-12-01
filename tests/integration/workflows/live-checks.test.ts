// The composer's live paths take the workflow (core, a temp home): config.resolve, estimates.get, preflight.run and
// depth.decide resolve with a classic workflow's layer when it is named (and with the settings' default when none
// is), so the pass rows, the estimate and the depth show what the run would do; a workflow a run could not use now (a
// Flow one, an unknown id) resolves as with none instead of failing the checks (the composer says why).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { builtinWorkflow } from '../../../src/shared/workflow.ts'
import type { Workflow, WorkflowNode } from '../../../src/shared/workflow.ts'
import { cleanup } from '../run/scenario.ts'
import { VerifyWorld, value } from '../verify/helpers.ts'

const world = new VerifyWorld()
const dirs: string[] = []
afterEach(async () => {
  await world.dispose()
  cleanup(...dirs.splice(0))
})

function copyOf(id: string, change: (w: Workflow) => void = () => undefined): Workflow {
  const w = { ...builtinWorkflow(), id, name: id, basedOn: 'builtin' }
  change(w)
  return w
}
const setState = (w: Workflow, node: string, state: string): void => {
  ;(w.nodes.find((n) => n.id === node) as { state: string }).state = state
}
function write(dir: string, w: Workflow): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${w.id}.json`)
  writeFileSync(file, JSON.stringify(w, null, 2))
  return file
}

const OVERRIDES = { profile: 'claude-only' }

describe('the live checks with a workflow (core)', () => {
  it('config.resolve, estimates.get, preflight.run and depth.decide take a named workflow and the default', async () => {
    const w = await world.setup({ plan: { recording: 'C06-plan-native-host' } })
    const userDir = join(w.home, 'workflows')
    const file = write(
      userDir,
      copyOf('careful', (c) => setState(c, 'critic', 'off')),
    )
    write(
      userDir,
      copyOf('quick', (c) => {
        ;(c.nodes.find((n) => n.id === 'depth') as { depth: string }).depth = 'direct'
      }),
    )
    write(
      userDir,
      copyOf('flowing', (c) => {
        c.nodes.push({
          id: 'tone',
          kind: 'agent',
          agent: 'reviewer',
          state: 'auto',
          output: 'findings',
          position: { x: 0, y: 0 },
        } satisfies WorkflowNode)
        c.edges.push({ id: 'a', from: 'explain', to: 'tone' }, { id: 'b', from: 'tone', to: 'end' })
      }),
    )
    const { core } = await world.boot(w.home)
    const folder = w.folder

    // Named: its layer, with provenance `workflow`.
    const named = value(
      await core.invoke('config.resolve', { folder, overrides: OVERRIDES, workflow: 'careful' }),
    )
    expect(named.config.passes.critic.enabled).toBe(false)
    expect(named.provenance['/passes/critic/enabled']).toEqual({
      source: 'workflow',
      file,
      via: 'workflow:careful',
    })
    const none = value(await core.invoke('config.resolve', { folder, overrides: OVERRIDES }))
    expect(none.config.passes.critic.enabled).toBe(true)

    // The estimate leaves Critic out with the workflow, keeps it without.
    const withWf = value(
      await core.invoke('estimates.get', { folder, overrides: OVERRIDES, workflow: 'careful' }),
    )
    const without = value(await core.invoke('estimates.get', { folder, overrides: OVERRIDES }))
    expect(without.steps.critic).toBeDefined()
    expect(withWf.steps.critic).toBeUndefined()

    // preflight.run answers with the workflow's config.
    const pre = await core.invoke('preflight.run', { folder, overrides: OVERRIDES, workflow: 'careful' })
    expect(pre.ok).toBe(true)

    // depth.decide: a workflow whose depth branch is always Quick decides Quick.
    const depth = value(
      await core.invoke('depth.decide', {
        folder,
        task: 'Build a complete inventory system with users, roles and reports',
        overrides: OVERRIDES,
        workflow: 'quick',
      }),
    )
    expect(depth.depth).toBe('direct')

    // A Flow workflow or an unknown id: the checks answer as with none.
    const flow = value(
      await core.invoke('config.resolve', { folder, overrides: OVERRIDES, workflow: 'flowing' }),
    )
    expect(flow.config.passes.critic.enabled).toBe(true)
    const unknown = await core.invoke('estimates.get', { folder, overrides: OVERRIDES, workflow: 'nope' })
    expect(unknown.ok).toBe(true)

    // The default (the user file's key) is used when none is named.
    value(await core.invoke('workflows.setDefault', { scope: 'user', id: 'careful' }))
    const byDefault = value(await core.invoke('config.resolve', { folder, overrides: OVERRIDES }))
    expect(byDefault.config.passes.critic.enabled).toBe(false)
    const estDefault = value(await core.invoke('estimates.get', { folder, overrides: OVERRIDES }))
    expect(estDefault.steps.critic).toBeUndefined()
    // The run's own pick still wins over the default.
    const builtin = value(
      await core.invoke('config.resolve', { folder, overrides: OVERRIDES, workflow: 'builtin' }),
    )
    expect(builtin.config.passes.critic.enabled).toBe(true)
  }, 120_000)
})
