// A Flow run whose Dim Factory process dies mid-node (kill -9 of `dimf run --workflow`): the next start sweeps the
// node's recorded vendor process (if it outlived its parent), pauses the node at its boundary (paused, interrupted) and opens the card that offers
// Resume node, Skip node or Stop run. Nothing starts on its own; Skip node passes it and the run goes on to its end.
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import { createCore } from '../../../src/core/app-core.ts'
import { FLOW_CHOICE } from '../../../src/core/flow/machine.ts'
import type { FlowRunState } from '../../../src/core/flow/types.ts'
import { OwnedProcs } from '../owned-procs.ts'
import { CLI_ENTRY, cleanup, hermeticEnv, passArgvs } from '../run/scenario.ts'
import { flowWorld, makeFlowScenario, workflowOf, writeAgent, writeWorkflowFile } from './flow-scenario.ts'

const dirs: string[] = []
const owned = new OwnedProcs()
let core: Core | undefined

afterEach(async () => {
  await core?.shutdown()
  core = undefined
  await owned.killAll()
  cleanup(...dirs.splice(0))
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function until(pred: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not reached')
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe('Flow run: crash relaunch', () => {
  it('kill -9 mid-node: the next start pauses the node and offers Resume / Skip / Stop; Skip goes on', async () => {
    const sc = await makeFlowScenario({
      read: [
        { when: 'MARK-SLOW', sleepMs: 120_000, text: 'SLOW-DONE' },
        { when: 'MARK-AFTER', text: 'AFTER-DONE' },
      ],
    })
    const { home, folder } = await flowWorld(sc)
    dirs.push(sc.dir, home, folder)
    writeAgent(home, { id: 'slow', name: 'Slow', role: 'review' }, 'MARK-SLOW\n\n{{diff}}\n')
    writeAgent(home, { id: 'after', name: 'After', role: 'review' }, 'MARK-AFTER\n\n{{diff}}\n')
    writeWorkflowFile(
      home,
      workflowOf(
        'slow-flow',
        [
          { id: 'start', kind: 'start' },
          { id: 'slow', kind: 'agent', agent: 'slow', state: 'auto', output: 'none' },
          { id: 'after', kind: 'agent', agent: 'after', state: 'auto', output: 'none' },
          { id: 'end', kind: 'end' },
        ],
        [
          ['start', 'slow'],
          ['slow', 'after'],
          ['after', 'end'],
        ],
      ),
    )
    const child = spawn(
      process.execPath,
      [
        CLI_ENTRY,
        'run',
        folder,
        'add a --version flag',
        '--workflow',
        'slow-flow',
        '--gates',
        'approve',
        '--home',
        home,
      ],
      { env: hermeticEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (output += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (output += d))
    const exited = new Promise<void>((r) => child.on('exit', () => r()))
    await owned.add(child.pid)
    // The slow node's vendor process got its prompt and sleeps.
    const slowPid = (): number | undefined =>
      sc
        .entries()
        .find((e) => e.kind === 'stdin' && typeof e['line'] === 'string' && e['line'].includes('MARK-SLOW'))
        ?.pid
    await until(() => slowPid() !== undefined, 90_000).catch((err: unknown) => {
      throw new Error(`${String(err)}\n${output}`)
    })
    const vendor = slowPid() as number
    await owned.add(vendor)
    await new Promise((r) => setTimeout(r, 500))
    expect(output).toContain('Workflow: slow-flow (Flow engine)')
    child.kill('SIGKILL')
    await exited

    const runId =
      readdirSync(join(home, 'runs'), { withFileTypes: true }).find((d) => d.isDirectory())?.name ?? ''
    const before = JSON.parse(readFileSync(join(home, 'runs', runId, 'run.json'), 'utf8')) as {
      engine: string
      flow: FlowRunState
    }
    expect(before.engine).toBe('flow')
    expect(before.flow.insts['slow#1']?.status).toBe('running')
    const spawnsBefore = passArgvs(sc.entries()).length

    // The next start: the Flow run is reopened, the orphan swept, the node paused.
    core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
    const flow = core.flowController(runId)
    if (flow === undefined) throw new Error('the Flow run was not reopened')
    await flow.settle(15_000)
    await until(() => !alive(vendor), 20_000)
    const s = flow.state
    expect(s.insts['slow#1']?.status).toBe('paused')
    expect(s.insts['slow#1']?.pause).toBe('interrupted')
    expect(s.status).toBe('paused')
    const card = s.cards.find((c) => c.view.kind === 'flowPaused')?.view
    expect(card?.choices.map((c) => c.id)).toEqual([FLOW_CHOICE.resume, FLOW_CHOICE.skip, FLOW_CHOICE.stop])
    // The notice at start ("1 run was paused because Dim Factory closed") counts it.
    expect(core.recovery.paused).toEqual([{ runId, displayNo: 1, steps: ['review'], nodes: ['Slow'] }])
    const snap = await core.invoke('runs.get', { runId })
    expect(snap.ok && snap.value.flow?.insts['slow#1']?.status).toBe('paused')
    // Never on its own: nothing new was spawned.
    await new Promise((r) => setTimeout(r, 1000))
    expect(passArgvs(sc.entries()).length).toBe(spawnsBefore)

    // Skip node: the run goes on to its end.
    const r = await core.invoke('cards.resolve', {
      runId,
      cardId: card?.id ?? '',
      choiceId: FLOW_CHOICE.skip,
    })
    expect(r.ok).toBe(true)
    const done = await flow.waitFor((x) => x.status === 'completed', 120_000)
    expect(done.insts['slow#1']?.status).toBe('skipped')
    expect(done.insts['after#1']?.result).toBe('AFTER-DONE')
    const events = readFileSync(join(home, 'runs', runId, 'events.jsonl'), 'utf8')
    expect(events).toMatch(/"status":"paused","node":"slow#1"/)
  }, 240_000)
})
