// The chaos suite's own "nothing is left running": a real leftover is named, and a pid the system gave to another
// process since is not taken for one.
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import type { ChaosWorld } from './helpers.ts'
import { survivors } from './helpers.ts'

const kids: ChildProcess[] = []
afterEach(() => {
  for (const c of kids.splice(0)) c.kill('SIGKILL')
})

const idle = async (): Promise<number> => {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  kids.push(c)
  await new Promise((done) => c.once('spawn', done))
  return c.pid ?? 0
}
const world = (entries: { pid: number; kind: string; at?: number }[]): ChaosWorld =>
  ({ sc: { entries: () => entries } }) as unknown as ChaosWorld

describe('survivors', () => {
  it('names a process that is still running, whether or not the log has its time', async () => {
    const pid = await idle()
    const now = Date.now()
    const logged = await survivors(world([{ pid, kind: 'start', at: now }]), [pid], now, 0)
    expect(logged).toEqual([expect.stringMatching(new RegExp(`^${pid} .*node`, 'i'))])
    expect(await survivors(world([]), [pid], now, 0)).toEqual(logged)
  })

  it('leaves out a later process that was given the same pid', async () => {
    const pid = await idle()
    const now = Date.now()
    // The log's process of that pid started a minute ago; this one just now.
    expect(await survivors(world([{ pid, kind: 'start', at: now - 60_000 }]), [pid], now, 0)).toEqual([])
    expect(await survivors(world([]), [pid], now - 60_000, 0)).toEqual([])
  })
})
