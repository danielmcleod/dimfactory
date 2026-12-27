// What a start reads of the runs that did not complete: an old failed run whose run.json is current costs a look at its
// log's tail, never the whole log; one whose log is ahead of run.json is read, as before.
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Core } from '../../../src/core/app-core.ts'
import type * as BusModule from '../../../src/core/bus/bus.ts'
import type { RunState } from '../../../src/core/supervisor/types.ts'
import { cleanup, hermeticEnv, makeHome, makeSandbox, makeScenario } from '../run/scenario.ts'

const read = vi.hoisted(() => ({ runs: [] as string[] }))
vi.mock('../../../src/core/bus/bus.ts', async (original) => {
  const real = await original<typeof BusModule>()
  return {
    ...real,
    forEachEnvelope: (...a: Parameters<typeof real.forEachEnvelope>) => {
      read.runs.push(a[1])
      return real.forEachEnvelope(...a)
    },
  }
})
const { createCore } = await import('../../../src/core/app-core.ts')

let core: Core | undefined
const dirs: string[] = []
afterEach(async () => {
  await core?.shutdown()
  core = undefined
  cleanup(...dirs.splice(0))
})

describe('boot recovery: what it reads', () => {
  it('a failed run’s log only when run.json is behind it', async () => {
    const sc = await makeScenario({ plan: { recording: 'C09b-logged-out' } })
    const { home } = await makeHome(sc)
    const folder = makeSandbox()
    dirs.push(home, sc.dir, folder)
    const open = async (): Promise<Core> => {
      core = await createCore({ home, host: { kind: 'app' }, env: hermeticEnv() })
      return core
    }
    const first = await open()
    const r = await first.invoke('runs.start', {
      folder,
      task: 'add a --version flag',
      overrides: { profile: 'claude-only' },
    })
    if (!r.ok) throw new Error(r.error.message)
    const { runId } = r.value
    const c = first.controller(runId)
    await c?.waitFor((s: RunState) => s.status === 'failed', 60_000)
    await c?.settle(15_000)
    await first.shutdown()

    read.runs.length = 0
    const second = await open()
    expect(second.summary(runId)?.status).toBe('failed')
    expect(read.runs).not.toContain(runId)
    await second.shutdown()

    // The dead process wrote an event after the last run.json.
    const log = join(home, 'runs', runId, 'events.jsonl')
    const last = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1) as string) as { seq: number }
    appendFileSync(log, `${JSON.stringify({ ...last, seq: last.seq + 1 })}\n`)
    await open()
    expect(read.runs).toContain(runId)
  }, 180_000)
})
