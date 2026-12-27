// stopChild / killTree tree discovery with injected snapshots. The pids cannot exist (not multiples of 4 on
// Windows, above pid_max elsewhere), so every signal hits nothing and no real process is touched, but for the
// ones a test starts itself.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { killTree, stopChild } from '../../../src/core/proc/kill.ts'
import type { StoppableChild } from '../../../src/core/proc/kill.ts'
import type { ProcInfo, ProcSnapshot } from '../../../src/core/proc/ps.ts'
import type { ExitInfo } from '../../../src/core/proc/spawn.ts'

const ROOT = 2_000_000_001
const SHELL = 2_000_000_005
const SERVER = 2_000_000_009

const p = (pid: number, ppid: number, startMs: number): ProcInfo => ({ pid, ppid, startMs, exe: 'node.exe' })
const snap = (procs: ProcInfo[]): ProcSnapshot => ({ source: 'cim', at: 0, procs, bootMs: 0 })

describe('killTree', () => {
  it('kills known descendants still running (same pid and start) even when their parent exited', async () => {
    const now = snap([p(ROOT, 1, 100), p(SERVER, SHELL, 300)]) // SHELL exited: SERVER hangs off a dead ppid
    const known = [p(SHELL, ROOT, 200), p(SERVER, SHELL, 300)]
    const { killed } = await killTree(ROOT, {
      platform: 'linux',
      spawnAt: 100,
      termWaitMs: 10,
      known,
      snapshot: () => Promise.resolve(now),
    })
    expect(killed).toEqual([SERVER])
    // Without the earlier view the walk cannot see it.
    const blind = await killTree(ROOT, {
      platform: 'linux',
      spawnAt: 100,
      termWaitMs: 10,
      snapshot: () => Promise.resolve(now),
    })
    expect(blind.killed).toEqual([])
  })

  it('a known pid that now belongs to another process (new start time) is left alone', async () => {
    const { killed } = await killTree(ROOT, {
      platform: 'linux',
      spawnAt: 100,
      termWaitMs: 10,
      known: [p(SERVER, SHELL, 300)],
      snapshot: () => Promise.resolve(snap([p(ROOT, 1, 100), p(SERVER, 77, 9_999)])),
    })
    expect(killed).toEqual([])
  })

  it('children the root pid gained after the kill began belong to a process that reused the pid', async () => {
    const later = Date.now() + 60_000
    const { killed } = await killTree(ROOT, {
      platform: 'linux',
      spawnAt: 100,
      termWaitMs: 10,
      snapshot: () =>
        Promise.resolve(snap([p(ROOT, 1, later - 1), p(SHELL, ROOT, 200), p(SERVER, ROOT, later)])),
    })
    expect(killed).toEqual([SHELL])
  })
})

describe('killTree (win32) and a pid that is used again', () => {
  const kids: ChildProcess[] = []
  afterEach(() => {
    for (const c of kids.splice(0)) c.kill('SIGKILL')
  })
  /** A process that got the root's pid after the kill. */
  const stranger = async (): Promise<{ pid: number; exited: Promise<unknown> }> => {
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    kids.push(c)
    const exited = new Promise((done) => c.once('exit', done))
    await new Promise((done) => c.once('spawn', done))
    return { pid: c.pid ?? 0, exited }
  }
  const none = (): Promise<ProcSnapshot> => Promise.resolve(snap([]))

  it('leaves it alone once taskkill ended the root or found none', async () => {
    const s = await stranger()
    for (const code of [0, 128])
      await killTree(s.pid, {
        platform: 'win32',
        snapshot: none,
        taskkill: () => Promise.resolve({ code }),
      })
    const still = await Promise.race([s.exited.then(() => false), delay(300, true)])
    expect(still).toBe(true)
  })

  it('still ends the root itself when taskkill could not run', async () => {
    const s = await stranger()
    await killTree(s.pid, {
      platform: 'win32',
      snapshot: none,
      taskkill: () =>
        Promise.resolve({
          code: null,
          error: Object.assign(new Error('spawn'), { code: 'ENOENT', syscall: 'spawn', path: '' }),
        }),
    })
    await s.exited
  })

  it("does not take the newcomer's children for the root's, however soon it came", async () => {
    const at = Date.now()
    const { killed } = await killTree(ROOT, {
      platform: 'win32',
      spawnAt: at,
      taskkill: () => Promise.resolve({ code: 0 }),
      snapshot: () =>
        Promise.resolve(snap([p(ROOT, 1, at + 3000), p(SHELL, ROOT, at + 1), p(SERVER, ROOT, at + 3500)])),
    })
    expect(killed).toEqual([SHELL])
  })
})

describe('stopChild (win32)', () => {
  it('looks at the tree before the graceful step, so a shell that exits meanwhile does not hide its child', async () => {
    let resolveExit: (e: ExitInfo) => void = () => undefined
    let exitInfo: ExitInfo | null = null
    const exited = new Promise<ExitInfo>((r) => {
      resolveExit = r
    })
    const child: StoppableChild = {
      pid: ROOT,
      pgid: undefined,
      spawnAt: 100,
      exited,
      exitInfo: () => exitInfo,
      closeStdin: () => undefined,
    }
    const views = [
      snap([p(ROOT, 1, 100), p(SHELL, ROOT, 200), p(SERVER, SHELL, 300)]),
      snap([p(ROOT, 1, 100), p(SERVER, SHELL, 300)]),
    ]
    let calls = 0
    const snapshot = (): Promise<ProcSnapshot> => {
      const v = views[Math.min(calls, views.length - 1)]!
      calls++
      if (calls === 2) {
        // The hard kill's own snapshot: let the root "die" right after it.
        setTimeout(() => {
          exitInfo = { code: 1, signal: null, ms: 5 }
          resolveExit(exitInfo)
        }, 5)
      }
      return Promise.resolve(v)
    }
    const r = await stopChild(child, { platform: 'win32', stdinWaitMs: 10, snapshot })
    expect(r.how).toBe('killed')
    expect(calls).toBe(2)
    expect(r.killed).toContain(SERVER)
  })
})

describe('stopChild on an idle child', () => {
  const EXIT = { code: 0, signal: null, ms: 1 } as ExitInfo
  /** A child that exits once its stdin closes. */
  const idle = (): StoppableChild => {
    let exit: ExitInfo | null = null
    let resolve: (e: ExitInfo) => void = () => undefined
    const exited = new Promise<ExitInfo>((r) => {
      resolve = r
    })
    return {
      pid: ROOT,
      pgid: undefined,
      spawnAt: 100,
      exited,
      exitInfo: () => exit,
      closeStdin: () => {
        exit = EXIT
        resolve(EXIT)
      },
    }
  }

  it('looks at the tree first on Windows, except for an idle child with no tools', async () => {
    let looks = 0
    const snapshot = () => {
      looks++
      return Promise.resolve(snap([]))
    }
    const opts = { platform: 'win32' as const, stdinWaitMs: 50, snapshot }
    expect(await stopChild(idle(), opts)).toMatchObject({ how: 'stdin-closed' })
    expect(looks).toBe(1)
    expect(await stopChild(idle(), { ...opts, noTools: true })).toMatchObject({ how: 'stdin-closed' })
    expect(looks).toBe(1)
  })
})
