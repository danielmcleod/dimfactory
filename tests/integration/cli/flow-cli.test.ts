// `dimf run` / `dimf resume` on a Flow workflow with no terminal (the fake Claude, in a child process): a gate it may
// not answer leaves the run waiting (exit 5, nothing cancelled) and names the way on; `dimf resume` follows the run from
// there to its end (exit 0); resuming a run that has ended says so.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  flowWorld,
  makeFlowScenario,
  workflowOf,
  writeAgent,
  writeWorkflowFile,
} from '../flow/flow-scenario.ts'
import { CLI_ENTRY, cleanup, hermeticEnv } from '../run/scenario.ts'

const dirs: string[] = []
afterEach(() => cleanup(...dirs.splice(0)))

function cli(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env: hermeticEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`dimf ${args[0]} timed out\n${out}`))
    }, 60_000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out })
    })
    child.stdin.end('')
  })
}

async function world(): Promise<{ home: string; folder: string }> {
  const sc = await makeFlowScenario({
    edit: [{ when: 'MARK-WRITER', write: { path: 'notes.txt', content: 'hello\n' }, text: 'WROTE' }],
  })
  const { home, folder } = await flowWorld(sc)
  dirs.push(sc.dir, home, folder)
  writeAgent(home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
  writeWorkflowFile(
    home,
    workflowOf(
      'gated',
      [
        { id: 'start', kind: 'start' },
        { id: 'ask', kind: 'gate', state: 'on' },
        { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'ask'],
        ['ask', 'writer'],
        ['writer', 'end'],
      ],
    ),
  )
  return { home, folder }
}

const statusOf = (home: string, runId: string): string =>
  (JSON.parse(readFileSync(join(home, 'runs', runId, 'run.json'), 'utf8')) as { flow: { status: string } })
    .flow.status

describe('a Flow run with no terminal', () => {
  it('stops at a gate as paused, and dimf resume takes it to its end', async () => {
    const { home, folder } = await world()
    const run = await cli([
      'run',
      folder,
      'add a --version flag',
      '--workflow',
      'gated',
      '--profile',
      'claude-only',
      '--home',
      home,
    ])
    expect(run.code, run.out).toBe(5)
    const runId = readdirSync(join(home, 'runs')).find((n) => existsSync(join(home, 'runs', n, 'run.json')))
    if (runId === undefined) throw new Error(run.out)
    expect(run.out).toContain(`resume ${runId} --gates approve`)
    expect(['cancelled', 'failed']).not.toContain(statusOf(home, runId))
    expect(existsSync(join(folder, 'notes.txt'))).toBe(false)

    const resumed = await cli(['resume', runId, '--gates', 'approve', '--home', home])
    expect(resumed.code, resumed.out).toBe(0)
    expect(statusOf(home, runId)).toBe('completed')
    expect(readFileSync(join(folder, 'notes.txt'), 'utf8')).toBe('hello\n')

    const again = await cli(['resume', runId, '--home', home])
    expect(again.code, again.out).toBe(0)
    expect(again.out).toContain('nothing to resume')
  }, 200_000)
})
