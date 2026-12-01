// A Split workflow end to end on the fake Claude CLI: the planner (read-only, Dim Factory's own prompt) divides the task
// into two parts, each part's builder writes its files in its own copy, the parts are merged three-way, and the merged
// files land in the folder through the finalize apply, the copies removed. Two parts that both add one file conflict:
// the merge agent settles the file in the merge copy (markers gone) and that is what lands.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import type { FlowRunState } from '../../../src/core/flow/types.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import { cleanup, hermeticEnv } from '../run/scenario.ts'
import { flowWorld, makeFlowScenario, workflowOf, writeAgent, writeWorkflowFile } from './flow-scenario.ts'
import type { FlowCase } from './flow-scenario.ts'

const cores: Core[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.shutdown()
  cleanup(...dirs.splice(0))
})

function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  return r.value
}

const over = (s: FlowRunState): boolean =>
  s.status === 'completed' || s.status === 'cancelled' || s.status === 'failed'

const PARTS = {
  parts: [
    { title: 'Page', goal: 'Write the page', files: ['src/page.ts'] },
    { title: 'API', goal: 'Write the API', files: ['src/api.ts'] },
  ],
}
const PLANNER: FlowCase = {
  when: 'Divide this task into parts',
  text: '```json\n' + JSON.stringify(PARTS) + '\n```',
}

async function run(edit: FlowCase[]): Promise<{ s: FlowRunState; folder: string }> {
  const sc = await makeFlowScenario({ edit, read: [PLANNER] })
  const { home, folder } = await flowWorld(sc, { 'README.md': '# app\n' })
  dirs.push(sc.dir, home, folder)
  // A read-only planner that is not Plan (Plan runs in Claude's own plan mode) and a custom builder.
  writeAgent(home, { id: 'divider', name: 'Divider', role: 'review' }, 'MARK-DIVIDER\n\n{{task}}\n')
  writeAgent(home, { id: 'part-builder', name: 'Part builder', role: 'implement' }, 'MARK-PART\n\n{{task}}\n')
  writeWorkflowFile(
    home,
    workflowOf(
      'split-flow',
      [
        { id: 'start', kind: 'start' },
        {
          id: 'parts',
          kind: 'split',
          planner: 'divider',
          builder: 'part-builder',
          maxParts: 4,
          partChecks: 'off',
          onConflict: 'merge-agent',
        },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'parts'],
        ['parts', 'end'],
      ],
    ),
  )
  const core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
  cores.push(core)
  const { runId } = value(
    await core.invoke('runs.start', {
      folder,
      task: 'add a settings page and its API',
      overrides: { profile: 'claude-only', gates: { afterPlan: false, beforeFix: false } },
      workflow: 'split-flow',
    }),
  )
  const flow = core.flowController(runId)
  if (flow === undefined) throw new Error('no Flow controller')
  const s = await flow.waitFor(over, 240_000)
  await flow.settle(15_000)
  return { s, folder }
}

describe('Split runs', () => {
  it('divides, builds each part in its copy, merges, and writes both parts into the folder', async () => {
    const { s, folder } = await run([
      {
        when: 'You build part 1 of',
        write: { path: 'src/page.ts', content: 'export const page = 1\n' },
        text: 'PAGE',
      },
      {
        when: 'You build part 2 of',
        write: { path: 'src/api.ts', content: 'export const api = 2\n' },
        text: 'API',
      },
    ])
    expect(s.status, JSON.stringify(s.notes)).toBe('completed')
    const inst = s.insts['parts#1']
    expect(inst?.split?.parts.map((p) => p.title)).toEqual(['Page', 'API'])
    expect(inst?.split?.merge?.merged).toEqual([0, 1])
    expect(inst?.split?.merge?.conflicts).toEqual([])
    expect(readFileSync(join(folder, 'src', 'page.ts'), 'utf8')).toBe('export const page = 1\n')
    expect(readFileSync(join(folder, 'src', 'api.ts'), 'utf8')).toBe('export const api = 2\n')
    expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('# app\n')
    for (const side of inst?.sides ?? []) expect(existsSync(side.copyPath ?? '/nope')).toBe(false)
    expect(inst?.result).toContain('Merged: Page; API.')
  }, 300_000)

  it('two parts that add one file conflict; the merge agent settles it and that is what lands', async () => {
    const { s, folder } = await run([
      {
        when: 'Several builders built parts',
        write: { path: 'src/shared.ts', content: 'export const both = [1, 2]\n' },
        text: 'SETTLED',
      },
      {
        when: 'You build part 1 of',
        write: { path: 'src/shared.ts', content: 'export const one = 1\n' },
        text: 'ONE',
      },
      {
        when: 'You build part 2 of',
        write: { path: 'src/shared.ts', content: 'export const two = 2\n' },
        text: 'TWO',
      },
    ])
    expect(s.status, JSON.stringify(s.notes)).toBe('completed')
    const inst = s.insts['parts#1']
    expect(inst?.split?.merge?.conflicts.flatMap((c) => c.paths)).toEqual(['src/shared.ts'])
    expect(readFileSync(join(folder, 'src', 'shared.ts'), 'utf8')).toBe('export const both = [1, 2]\n')
    expect(inst?.result).toContain('The merge agent settled: src/shared.ts.')
  }, 300_000)
})
