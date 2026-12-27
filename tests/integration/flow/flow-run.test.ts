// Flow runs through a real core and the fake Claude (flow-scenario.ts picks each answer by a marker in the prompt):
//   - a custom agent reads another node's answer through {{output.<node>}} (and the run's diff), runs.get returns the
//     graph and each node's state, run.json is a Flow run's (engine flow, no classic state), events.jsonl carries the
//     nodes, and runs.list names the workflow and its engine; a lost runs index is rebuilt with the Flow run in it
//   - two reviewers joined (all), then a loop that fixes in two rounds: Fix, a check and the built-in re-check
//   - a Best of node builds two sides in copies of the folder, checks both and keeps the side that passed
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import { grantTrust } from '../../../src/core/config/trust.ts'
import type { FlowController } from '../../../src/core/flow/controller.ts'
import type { FlowRunState } from '../../../src/core/flow/types.ts'
import type { Result } from '../../../src/shared/ipc.ts'
import type { RunEnvelope } from '../../../src/shared/run.ts'
import { cleanup, hermeticEnv } from '../run/scenario.ts'
import { CHECK_SCRIPT } from '../verify/helpers.ts'
import { flowWorld, makeFlowScenario, workflowOf, writeAgent, writeWorkflowFile } from './flow-scenario.ts'
import type { FlowScenarioSpec } from './flow-scenario.ts'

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

const OVERRIDES = {
  profile: 'claude-only',
  gates: { afterPlan: false, beforeFix: false },
  verify: { enabled: true, commands: [{ name: 'check', run: ['node', 'check.mjs'] }] },
}

/** The folders with snapshots in this home. */
const shadowsIn = (home: string): string[] =>
  readdirSync(join(home, 'shadow'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)

const over = (s: FlowRunState): boolean =>
  s.status === 'completed' || s.status === 'cancelled' || s.status === 'failed'

async function start(
  spec: FlowScenarioSpec,
  setup: (home: string) => void,
  workflow: string,
  files: Record<string, string> = { 'check.mjs': CHECK_SCRIPT },
): Promise<{
  core: Core
  flow: FlowController
  runId: string
  home: string
  folder: string
  events: RunEnvelope[]
}> {
  const sc = await makeFlowScenario(spec)
  const { home, folder } = await flowWorld(sc, files)
  dirs.push(sc.dir, home, folder)
  setup(home)
  await grantTrust(
    folder,
    { kind: 'command', command: { kind: 'verify', argv: ['node', 'check.mjs'], cwdRel: '.' } },
    {
      home,
    },
  )
  const core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
  cores.push(core)
  const events: RunEnvelope[] = []
  core.bus.attach({ name: 't', run: (e) => events.push(e) })
  const { runId } = value(
    await core.invoke('runs.start', { folder, task: 'add a --version flag', overrides: OVERRIDES, workflow }),
  )
  const flow = core.flowController(runId)
  if (flow === undefined) throw new Error('no Flow controller')
  return { core, flow, runId, home, folder, events }
}

describe('Flow runs', () => {
  it('a custom agent reads another node’s answer ({{output.<node>}}); runs.get, run.json and events.jsonl', async () => {
    const w = await start(
      {
        edit: [
          { when: 'MARK-WRITER', write: { path: 'notes.txt', content: 'hello\n' }, text: 'WROTE-NOTES-42' },
        ],
        read: [{ when: 'MARK-SUMMARIZER', text: 'SUMMARY-OK' }],
      },
      (home) => {
        writeAgent(home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
        writeAgent(
          home,
          { id: 'summarizer', name: 'Summarizer', role: 'review' },
          'MARK-SUMMARIZER\n\nThe writer said:\n{{output.writer}}\n\n<diff>\n{{diff}}\n</diff>\n',
        )
        writeWorkflowFile(
          home,
          workflowOf(
            'notes-flow',
            [
              { id: 'start', kind: 'start' },
              { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
              { id: 'summarizer', kind: 'agent', agent: 'summarizer', state: 'auto', output: 'none' },
              { id: 'end', kind: 'end' },
            ],
            [
              ['start', 'writer'],
              ['writer', 'summarizer'],
              ['summarizer', 'end'],
            ],
          ),
        )
      },
      'notes-flow',
    )
    const s = await w.flow.waitFor(over, 120_000)
    await w.flow.settle(15_000)
    expect(s.status, JSON.stringify(s.notes)).toBe('completed')
    expect(s.outputs['writer']?.text).toBe('WROTE-NOTES-42')
    expect(s.outputs['summarizer']?.text).toBe('SUMMARY-OK')
    // The summarizer's prompt carries the writer's answer and what it changed.
    const prompts = readdirSync(join(w.home, 'runs', w.runId, 'prompts'))
    const file = prompts.find((f) => f.startsWith('summarizer-1-'))
    expect(file, prompts.join(', ')).toBeDefined()
    const prompt = readFileSync(join(w.home, 'runs', w.runId, 'prompts', file as string), 'utf8')
    expect(prompt).toContain('WROTE-NOTES-42')
    expect(prompt).toContain('notes.txt')
    expect(existsSync(join(w.folder, 'notes.txt'))).toBe(true)

    // runs.get: the graph and each node's state.
    const snap = value(await w.core.invoke('runs.get', { runId: w.runId }))
    expect(snap.flow?.engine).toBe('flow')
    expect(snap.flow?.nodes.map((n) => n.id)).toEqual(['start', 'writer', 'summarizer', 'end'])
    expect(snap.flow?.insts['writer#1']?.status).toBe('done')
    expect(snap.flow?.insts['writer#1']?.view?.vendor).toBe('claude')
    expect(snap.flow?.latest['summarizer']).toBe('summarizer#1')
    expect(snap.summary.workflow).toMatchObject({ id: 'notes-flow', engine: 'flow' })
    expect(snap.summary.status).toBe('completed')
    expect(snap.steps.implement.status).toBe('skipped')

    // run.json: a Flow run's (no classic state).
    const doc = JSON.parse(readFileSync(join(w.home, 'runs', w.runId, 'run.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(doc['engine']).toBe('flow')
    expect(doc['state']).toBeUndefined()
    expect((doc['flow'] as FlowRunState).insts['summarizer#1']?.status).toBe('done')
    const resolved = JSON.parse(
      readFileSync(join(w.home, 'runs', w.runId, 'resolved.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(resolved['engine']).toBe('flow')
    expect(resolved['workflow']).toMatchObject({ id: 'notes-flow', engine: 'flow' })
    // events.jsonl: the node instances' bodies, through the same bus.
    const lines = readFileSync(join(w.home, 'runs', w.runId, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { seq: number; body?: { t: string; node?: string; status?: string } })
    expect(lines[0]?.seq).toBe(0)
    const bodies = lines.slice(1).map((l) => l.body)
    expect(
      bodies.some((b) => b?.t === 'step-status' && b.node === 'writer#1' && b.status === 'running'),
    ).toBe(true)
    expect(bodies.some((b) => b?.t === 'ev' && b.node === 'summarizer#1')).toBe(true)
    expect(bodies.at(-1)).toMatchObject({ t: 'run-status', status: 'completed' })
    // runs.list and the index name the workflow.
    const list = value(await w.core.invoke('runs.list', {}))
    expect(list.items.find((x) => x.runId === w.runId)?.workflow?.engine).toBe('flow')

    // Another start with the runs index gone: it is rebuilt from run.json, and runs.get reads the Flow run from disk.
    const i = cores.indexOf(w.core)
    cores.splice(i, 1)
    await w.core.shutdown()
    rmSync(join(w.home, 'runs', 'index.jsonl'), { force: true })
    const again = await createCore({ home: w.home, host: { kind: 'app' }, env: hermeticEnv() })
    cores.push(again)
    const listed = value(await again.invoke('runs.list', {})).items.find((x) => x.runId === w.runId)
    expect(listed).toMatchObject({ status: 'completed', workflow: { id: 'notes-flow', engine: 'flow' } })
    expect(again.flowController(w.runId)).toBeUndefined()
    const cold = value(await again.invoke('runs.get', { runId: w.runId }))
    expect(cold.flow?.insts['summarizer#1']?.status).toBe('done')
    const page = value(await again.invoke('runs.events', { runId: w.runId, sinceSeq: 0 }))
    expect(page.events.length).toBeGreaterThan(3)
  }, 180_000)

  it('two reviewers joined, then a loop fixing in two rounds (Fix, the check, the built-in re-check)', async () => {
    const w = await start(
      {
        edit: [
          {
            when: 'MARK-IMPL',
            write: { path: 'src/version.ts', content: 'export const version = "0.0.0"\n' },
            text: 'IMPL-DONE',
          },
          // Round 2: the check's failure (it names 0.5.0) is the finding Fix is given.
          {
            when: 'MARK-FIX.*0\\.5\\.0',
            write: { path: 'src/version.ts', content: 'export const version = "1.0.0"\n' },
            text: 'FIX-ROUND-2',
          },
          {
            when: 'MARK-FIX',
            write: { path: 'src/version.ts', content: 'export const version = "0.5.0"\n' },
            text: 'FIX-ROUND-1',
          },
        ],
        read: [
          {
            when: 'MARK-REVA',
            text: '- [must] `src/version.ts:1` FINDING-A: the version is wrong. Set it to 1.0.0.',
          },
          {
            when: 'MARK-REVB',
            text: '- [must] `src/cli.ts:3` FINDING-B: nothing prints the version. Print it.',
          },
          { when: 're-checking a fix', text: 'F1 resolved\nF2 resolved' },
        ],
      },
      (home) => {
        writeAgent(home, { id: 'impl', name: 'Impl', role: 'implement' }, 'MARK-IMPL\n\n{{task}}\n')
        writeAgent(home, { id: 'rev-a', name: 'Reviewer A', role: 'review' }, 'MARK-REVA\n\n{{diff}}\n')
        writeAgent(home, { id: 'rev-b', name: 'Reviewer B', role: 'critic' }, 'MARK-REVB\n\n{{diff}}\n')
        writeAgent(home, { id: 'fixer2', name: 'Fixer', role: 'fix' }, 'MARK-FIX\n\n{{findings}}\n')
        writeWorkflowFile(
          home,
          workflowOf(
            'fix-flow',
            [
              { id: 'start', kind: 'start' },
              { id: 'impl', kind: 'agent', agent: 'impl', state: 'auto', output: 'none' },
              { id: 'rev-a', kind: 'agent', agent: 'rev-a', state: 'auto', output: 'findings' },
              { id: 'rev-b', kind: 'agent', agent: 'rev-b', state: 'auto', output: 'findings' },
              { id: 'both', kind: 'join', rule: 'all' },
              {
                id: 'until-green',
                kind: 'loop',
                maxRounds: 3,
                stopOnNoProgress: true,
                until: {
                  kind: 'all',
                  of: [
                    { kind: 'findings', op: '==', value: 0, severity: 'must' },
                    { kind: 'check', node: 'test', is: 'passed' },
                  ],
                },
              },
              { id: 'fixing', kind: 'agent', agent: 'fixer2', state: 'auto', output: 'none' },
              { id: 'test', kind: 'check', check: 'verify', state: 'on' },
              {
                id: 'recheck',
                kind: 'agent',
                role: 'recheck',
                agent: 'rechecker',
                state: 'on',
                output: 'findings',
              },
              { id: 'end', kind: 'end' },
            ],
            [
              ['start', 'impl'],
              ['impl', 'rev-a'],
              ['impl', 'rev-b'],
              ['rev-a', 'both'],
              ['rev-b', 'both'],
              ['both', 'until-green'],
              ['until-green', 'fixing', 'body'],
              ['fixing', 'test'],
              ['test', 'recheck'],
              ['recheck', 'until-green'],
              ['until-green', 'end', 'done'],
            ],
          ),
        )
      },
      'fix-flow',
    )
    const s = await w.flow.waitFor(over, 240_000)
    await w.flow.settle(15_000)
    expect(s.status, JSON.stringify(s.notes)).toBe('completed')
    expect(s.insts['both#1']?.status).toBe('done')
    expect(s.loops['until-green']).toMatchObject({ round: 2, stop: 'green' })
    expect(s.insts['fixing#1']?.result).toBe('FIX-ROUND-1')
    expect(s.insts['fixing#2']?.result).toBe('FIX-ROUND-2')
    expect(s.insts['test#1']?.check?.passed).toBe(false)
    expect(s.insts['test#2']?.check?.passed).toBe(true)
    expect(s.insts['fixing#3']).toBeUndefined()
    expect(s.findings.list).toEqual([])
    expect(s.outcome).toBe('fixed')
    expect(readFileSync(join(w.folder, 'src', 'version.ts'), 'utf8')).toContain('1.0.0')
    // runs.get: the loop's round.
    const snap = value(await w.core.invoke('runs.get', { runId: w.runId }))
    expect(snap.flow?.loops['until-green']).toEqual({ round: 2, max: 3 })
    expect(snap.flow?.insts['fixing#2']?.round).toBe(2)
  }, 300_000)

  it('a Best of node builds two sides in copies, checks both and keeps the side that passed', async () => {
    const w = await start(
      {
        edit: [
          {
            when: 'MARK-SIDE',
            model: 'opus',
            write: { path: 'src/version.ts', content: 'export const version = "1.0.0"\n' },
            text: 'SIDE-OPUS',
          },
          {
            when: 'MARK-SIDE',
            write: { path: 'src/version.ts', content: 'export const version = "0.1.0"\n' },
            text: 'SIDE-SONNET',
          },
        ],
      },
      (home) => {
        writeAgent(
          home,
          { id: 'side-builder', name: 'Side builder', role: 'implement' },
          'MARK-SIDE\n\n{{task}}\n',
        )
        writeWorkflowFile(
          home,
          workflowOf(
            'best-flow',
            [
              { id: 'start', kind: 'start' },
              {
                id: 'two-ways',
                kind: 'bestOf',
                agent: 'side-builder',
                sides: [
                  { vendor: 'claude', model: 'sonnet' },
                  { vendor: 'claude', model: 'opus' },
                ],
                pick: 'checks',
              },
              { id: 'end', kind: 'end' },
            ],
            [
              ['start', 'two-ways'],
              ['two-ways', 'end'],
            ],
          ),
        )
      },
      'best-flow',
    )
    const s = await w.flow.waitFor(over, 240_000)
    await w.flow.settle(15_000)
    expect(s.status, JSON.stringify(s.notes)).toBe('completed')
    const bo = s.insts['two-ways#1']
    expect(bo?.sides?.map((x) => x.passed)).toEqual([false, true])
    expect(bo?.picked).toBe(1)
    expect(bo?.result).toBe('SIDE-OPUS')
    // The kept side is in the folder; the copies are gone.
    expect(readFileSync(join(w.folder, 'src', 'version.ts'), 'utf8')).toContain('1.0.0')
    for (const side of bo?.sides ?? []) expect(existsSync(side.copyPath ?? '/nope')).toBe(false)
    expect(readdirSync(join(w.home, 'worktrees'))).toEqual([])
    // Their snapshots too: only the folder's own shadow is left.
    expect(shadowsIn(w.home)).toHaveLength(1)
    const snap = value(await w.core.invoke('runs.get', { runId: w.runId }))
    expect(snap.flow?.insts['two-ways#1']?.sides?.map((x) => x.picked === true)).toEqual([false, true])
  }, 300_000)
})
