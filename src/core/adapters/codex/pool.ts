// Idle Codex app-servers kept for the next pass of the same run. One app-server serves many threads, and every pass's
// thread/start (or thread/resume) carries its whole safety set, so a process can serve the run's next pass when that
// pass would spawn the very same process: the same binary, argv, environment, folder and handshake (the key). A
// process goes back to the pool only after a clean pass (its turn completed, no sub-agent, no stop) whose thread was
// unsubscribed; a pass takes one only from its own run. An idle process is closed after IDLE_MS, when its run ends
// (`release`), or as soon as it exits by itself. A prewarmed process (`prewarm`, started while the engine still builds
// the prompt) waits here with its handshake running. Spawning, the handshake and the turns stay in appserver.ts.
import { createHash } from 'node:crypto'
import type { JsonRpcPeer } from '../../proc/jsonrpc.ts'
import { stopChild } from '../../proc/kill.ts'
import type { ChildHandle } from '../../proc/spawn.ts'
import type { TapDir } from '../types.ts'

/** How long an idle app-server waits for the run's next pass. */
export const POOL_IDLE_MS = 60_000
/** Closing an idle app-server: stdin closed, killed if it has not exited by then. */
const CLOSE_WAIT_MS = 3_000

export type ServerTap = (dir: TapDir, line: string) => void

/** One app-server process and its JSON-RPC peer, owned by the pool between passes. */
export interface AppServer {
  readonly key: string
  readonly runId: string
  readonly child: ChildHandle
  readonly peer: JsonRpcPeer
  /** The raw-log tap of the pass using the process now (the spawn's tap forwards here); none while idle. */
  tap: ServerTap | undefined
  /** initialize was answered and `initialized` sent (false: the handshake failed; the process is not used). */
  readonly ready: Promise<boolean>
  /** A pass has run on it: what it wrote to stderr until then is not the next pass's. */
  served: boolean
  /** A tool, or an MCP server, may have run in it, so a process of theirs may still be there (closeServer). */
  mayHaveTools: boolean
  /** The process's stderr, read for as long as it lives (its tail stays on the child). */
  readonly stderrDone: Promise<void>
}

/** What decides whether a pass can use a process: everything the spawn and the handshake are made of. */
export interface AppServerKeyInput {
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
  cwd: string
  /** initialize's experimentalApi (native plan mode). */
  planNative: boolean
}

export function appServerKey(i: AppServerKeyInput): string {
  const env = Object.entries(i.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256')
    .update(JSON.stringify([i.command, i.args, env, i.cwd, i.planNative]))
    .digest('hex')
}

/** Read a child's stderr to its end (the child keeps the tail); never rejects. */
export async function drainStderr(child: ChildHandle): Promise<void> {
  try {
    for await (const _ of child.lines('stderr')) {
      // tail kept by spawn.ts
    }
  } catch {
    // the stream ended with the process
  }
}

/** Close an app-server: stdin first (it exits on EOF), then its tree if it lingers. Never rejects. */
export async function closeServer(s: AppServer): Promise<void> {
  if (s.child.exitInfo() !== null) return
  await stopChild(s.child, { stdinWaitMs: CLOSE_WAIT_MS, noTools: !s.mayHaveTools }).catch(() => undefined)
}

const alive = (s: AppServer): boolean => s.child.exitInfo() === null && !s.peer.isClosed && s.child.stdinOpen

export class AppServerPool {
  readonly #idle = new Map<AppServer, NodeJS.Timeout>()
  readonly #idleMs: number

  constructor(o: { idleMs?: number } = {}) {
    this.#idleMs = o.idleMs ?? POOL_IDLE_MS
  }

  /** Idle processes now. */
  get size(): number {
    return this.#idle.size
  }

  /** An idle process of `runId` for `key` is waiting. */
  has(runId: string, key: string): boolean {
    return [...this.#idle.keys()].some((s) => s.runId === runId && s.key === key && alive(s))
  }

  /** Take an idle process of `runId` for `key` (it leaves the pool); dead ones found on the way are dropped. */
  take(runId: string, key: string): AppServer | undefined {
    for (const [s, timer] of this.#idle) {
      if (s.runId !== runId || s.key !== key) continue
      clearTimeout(timer)
      this.#idle.delete(s)
      if (alive(s)) return s
      void closeServer(s)
    }
    return undefined
  }

  /** Keep `s` for the run's next pass (closed after the idle time, or once it exits). */
  put(s: AppServer): void {
    s.tap = undefined
    if (!alive(s) || this.#idle.has(s)) {
      if (!this.#idle.has(s)) void closeServer(s)
      return
    }
    const timer = setTimeout(() => {
      if (this.#idle.delete(s)) void closeServer(s)
    }, this.#idleMs)
    timer.unref()
    this.#idle.set(s, timer)
    void s.child.exited.then(() => {
      const t = this.#idle.get(s)
      if (t === undefined) return
      clearTimeout(t)
      this.#idle.delete(s)
    })
  }

  /** Close the idle processes of `runId` (every run's without one). Processes a pass is using are not touched. */
  async release(runId?: string): Promise<void> {
    const gone = [...this.#idle].filter(([s]) => runId === undefined || s.runId === runId)
    for (const [s, timer] of gone) {
      clearTimeout(timer)
      this.#idle.delete(s)
    }
    await Promise.all(gone.map(([s]) => closeServer(s)))
  }
}
