// The Flow engine's controller: one serial event loop per Flow run around reduceFlow, with RunController's rules.
//
//   event → reduce → output files → bus bodies (text through the coalescer) → when the reduction is a transition,
//   events.jsonl and run.json made durable before anything else (write-ahead) → the remaining effects in order
//
// Effects that need I/O (snapshots, spawns, checks, the scan, a Best of node's copies and its apply) run detached and
// answer with events carrying the effect's `req` / `spawnNo` / `due`. Exactly one `exit` follows every `spawn`, also
// for a spawn stopped while its `{{diff}}` was still being read. Prompts and raw logs are written per node instance
// (`paths.prompt(<inst>, n)`, `paths.raw(<inst>, n)`); an agent's answer to runs/<id>/flow/<inst>.md.
import { mkdir, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { ResolvedConfig } from '../../shared/config-schema.ts'
import type { Failure } from '../../shared/failure.ts'
import { fileSafe } from '../../shared/ids.ts'
import type { TrustGrants } from '../../shared/ipc.ts'
import type { Result } from '../../shared/ipc.ts'
import type { AgentStep, RunEventBody, RunSummary } from '../../shared/run.ts'
import { needsFolderTrust } from '../../shared/vendors.ts'
import type { Adapter, ExitInfo, RunHandle, SessionRecorded, StartOptions } from '../adapters/types.ts'
import type { EventBus } from '../bus/bus.ts'
import { chaosArmed, chaosPoint } from '../chaos.ts'
import { errorMessage, fail, ok } from '../errors.ts'
import { createSnapshotCopy } from '../git/snapshot-copy.ts'
import { applyRun } from '../git/finalize.ts'
import { mergeParts } from '../git/merge-parts.ts'
import { openWorktreeShadow, removeWorktree } from '../git/worktree.ts'
import { DEFAULT_CONTEXT_WINDOW } from '../git/patch.ts'
import type { Shadow, SnapshotRecord } from '../git/shadow.ts'
import { classify } from '../heal/classify.ts'
import type { HomePaths } from '../home.ts'
import type { Logger } from '../log.ts'
import { killTree } from '../proc/kill.ts'
import { procRecordFor } from '../proc/proc-table.ts'
import type { ProcTable } from '../proc/proc-table.ts'
import type { ChildHandle } from '../proc/spawn.ts'
import { relativeInside } from '../real-path.ts'
import { runSecurityScan } from '../security/scan.ts'
import type { ScanIo } from '../security/scan.ts'
import type { RunStore } from '../store/run-store.ts'
import { isVendorFolderGranted } from '../config/trust.ts'
import { scratchDirOf } from '../extensions/scratch.ts'
import type { FlowRunDoc, RunScope } from '../supervisor/controller.ts'
import { promptDiffCap, runLockKeyOf } from '../supervisor/controller.ts'
import {
  RawLog,
  missingDiffText,
  presetSessionId,
  snapshotFailure,
  writePromptFile,
} from '../supervisor/effects.ts'
import type { Clock, TimerHandle } from '../supervisor/effects.ts'
import type { FolderScheduler } from '../supervisor/scheduler.ts'
import type { UserCommand } from '../supervisor/types.ts'
import { configCommands, runVerifyRound, trustOf, verifyFindings } from '../verify/index.ts'
import type {
  VerifyDeps,
  VerifyRoundCommand,
  VerifyRoundOptions,
  VerifyRoundResult,
} from '../verify/index.ts'
import { flowPrompt, flowStartOptions } from './launch.ts'
import { markedPaths, writeTreeChanges } from './split-io.ts'
import { graphOf, isOver, reduceFlow } from './machine.ts'
import type {
  FlowCommand,
  FlowContext,
  FlowEffect,
  FlowEffectOf,
  FlowEvent,
  FlowEventBody,
  FlowRunState,
} from './types.ts'
import { procKey } from './types.ts'

export type FlowDoc = FlowRunDoc<FlowRunState>

export interface FlowControllerDeps {
  paths: HomePaths
  bus: EventBus
  store: RunStore<FlowDoc>
  config: ResolvedConfig
  scope: RunScope
  createdBy: 'app' | 'cli'
  adapters: { get(id: string): Adapter | undefined }
  scheduler: FolderScheduler
  putSummary?: (summary: RunSummary, debounced: boolean) => void
  summarize: (state: FlowRunState) => RunSummary
  clock: Clock
  log: Logger
  /** The run's folder's shadow (its own copy's, for a run in a copy: a Lab attempt's). */
  shadow: () => Promise<Shadow>
  procTable: ProcTable
  notify?: (runId: string, e: FlowEffectOf<'notify'>, state: FlowRunState) => void
  cost?: FlowContext['cost']
  contextWindow?: (vendor: string, model: string | null) => number | null
  capabilities?: (vendor: string) => { preassignSessionId?: boolean } | undefined
  verify?: {
    trustGrants?: (folder: string) => Promise<TrustGrants>
    runRound?: (deps: VerifyDeps, opts: VerifyRoundOptions) => Promise<VerifyRoundResult>
    pathEnv?: string
    env?: Readonly<Record<string, string | undefined>>
  }
  touchEveryMs?: number
}

interface ActiveProc {
  key: string
  spawnNo: number
  handle: RunHandle
  adapter: Adapter
  start: StartOptions
  raw: RawLog
  promptBytes: number
  pid?: number
  spawnAt?: number
  procId?: string
  exited: boolean
  inst: string
  side?: number
  /** The role step the pass runs as. */
  step: AgentStep
}

interface QueueItem {
  ev: FlowEvent
  resolve: (effects: FlowEffect[]) => void
}

type Listener = (state: FlowRunState, effects: readonly FlowEffect[]) => void

/** A Flow run's answer files (`runs/<id>/flow/<inst>.md`). */
export function flowOutputFile(paths: HomePaths, runId: string, inst: string): string {
  return join(paths.run(runId).dir, 'flow', `${fileSafe(inst).replace(/#/g, '-')}.md`)
}

/** The file-safe form of an instance id for prompts and raw logs (`review#1` → `review-1`). */
export const instFileKey = (key: string): string => key.replace(/[#/]/g, '-')

export class FlowController {
  readonly runId: string
  readonly deps: FlowControllerDeps
  readonly ctx: FlowContext
  #state: FlowRunState
  #queue: QueueItem[] = []
  #draining = false
  #drainWaiters: (() => void)[] = []
  #closed = false
  readonly #procs = new Map<string, ActiveProc>()
  readonly #pending = new Map<string, { spawnNo: number; cancelled: boolean }>()
  readonly #timers = new Map<string, TimerHandle>()
  readonly #inflight = new Set<Promise<unknown>>()
  readonly #listeners = new Set<Listener>()
  readonly #aborts = new Map<string, AbortController>()
  readonly #snapshots: SnapshotRecord[] = []
  #touchTimer: ReturnType<typeof setInterval> | undefined
  /** The adapters this run started passes with (what #onRunEnded hands back). */
  readonly #adaptersUsed = new Set<Adapter>()

  constructor(state: FlowRunState, deps: FlowControllerDeps) {
    this.runId = state.runId
    this.#state = state
    this.deps = deps
    this.ctx = deps.cost !== undefined ? { cost: deps.cost } : {}
  }

  get state(): FlowRunState {
    return this.#state
  }

  get closed(): boolean {
    return this.#closed
  }

  doc(): FlowDoc {
    return {
      engine: 'flow',
      runId: this.runId,
      flow: this.#state,
      lastSeq: this.deps.bus.lastSeq(this.runId) ?? 0,
      scope: this.deps.scope,
      createdBy: this.deps.createdBy,
    }
  }

  subscribe(fn: Listener): () => void {
    this.#listeners.add(fn)
    return () => {
      this.#listeners.delete(fn)
    }
  }

  waitFor(pred: (s: FlowRunState) => boolean, timeoutMs?: number): Promise<FlowRunState> {
    if (pred(this.#state)) return Promise.resolve(this.#state)
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const off = this.subscribe((s) => {
        if (!pred(s)) return
        off()
        if (timer !== undefined) clearTimeout(timer)
        resolve(s)
      })
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          off()
          reject(new Error(`run ${this.runId}: condition not reached within ${timeoutMs} ms`))
        }, timeoutMs)
      }
    })
  }

  enqueue(body: FlowEventBody): Promise<FlowEffect[]> {
    if (this.#closed) return Promise.resolve([])
    if (chaosArmed()) chaosPoint(body.t === 'adapter' ? `event:adapter:${body.ev.type}` : `event:${body.t}`)
    return new Promise((resolve) => {
      const ev = { ...body, at: this.deps.clock.now() }
      this.#queue.push({ ev, resolve })
      if (!this.#draining) {
        this.#draining = true
        if (body.t === 'adapter' && body.ev.type === 'text') setImmediate(() => void this.#drain())
        else queueMicrotask(() => void this.#drain())
      }
    })
  }

  /**
   * A user command (the classic run's commands a Flow run takes: answers and their Undo, cards, Stop, Close, Resume). The rest is
   * UNSUPPORTED: a Flow run's nodes have their own cards for Retry and Skip.
   */
  async command(cmd: UserCommand | FlowCommand): Promise<Result<void>> {
    let c: FlowCommand
    if (cmd.kind === 'answer') {
      c = {
        kind: 'answer',
        requestId: cmd.requestId,
        decision: cmd.decision,
        via: cmd.via,
        ...(cmd.graceMs !== undefined ? { graceMs: cmd.graceMs } : {}),
      }
    } else if (cmd.kind === 'undo-deny') {
      c = { kind: 'undo-deny', requestId: cmd.requestId }
    } else if (cmd.kind === 'card') {
      c = {
        kind: 'card',
        cardId: cmd.cardId,
        choiceId: cmd.choiceId,
        ...(cmd.input !== undefined ? { input: cmd.input } : {}),
      }
    } else if (cmd.kind === 'stop' || cmd.kind === 'close' || cmd.kind === 'resume') {
      c = { kind: cmd.kind }
    } else {
      return fail('UNSUPPORTED', 'A Flow run does not take this command: use the node cards instead.')
    }
    const effects = await this.enqueue({ t: 'user', cmd: c })
    if (this.#closed && effects.length === 0) return fail('CONFLICT', 'The run is no longer active.')
    const r = effects.find((e): e is FlowEffectOf<'result'> => e.t === 'result')
    return r === undefined ? ok(undefined) : fail(r.code, r.message)
  }

  liveProcs(): { key: string; pid?: number }[] {
    return [...this.#procs.values()]
      .filter((p) => !p.exited)
      .map((p) => (p.pid !== undefined ? { key: p.key, pid: p.pid } : { key: p.key }))
  }

  drained(): Promise<void> {
    if (!this.#draining && this.#queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => this.#drainWaiters.push(resolve))
  }

  get idle(): boolean {
    return !this.#draining && this.#queue.length === 0 && this.#inflight.size === 0
  }

  async settle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!this.idle && Date.now() < deadline) {
      await Promise.race([...this.#inflight, new Promise((r) => setTimeout(r, 25))])
    }
  }

  /** `adapter.onSpawn`: procs.json entry, then `spawned` (session id persisted) before the first stdin write. */
  async onChildSpawned(
    o: StartOptions,
    child: Pick<ChildHandle, 'pid' | 'pgid' | 'spawnAt' | 'command' | 'realCommand' | 'argv'>,
  ): Promise<boolean> {
    const ap = [...this.#procs.values()].find((p) => p.start === o)
    if (ap === undefined) return false
    ap.pid = child.pid
    ap.spawnAt = child.spawnAt
    const sid = presetSessionId(o)
    const spawned = this.enqueue({
      t: 'spawned',
      inst: ap.inst,
      ...(ap.side !== undefined ? { side: ap.side } : {}),
      spawnNo: ap.spawnNo,
      pid: child.pid,
      route: ap.handle.route,
      argv: [child.command, ...child.argv],
      cwd: o.cwd,
      ...(sid !== undefined ? { sessionId: sid } : {}),
    })
    try {
      const rec = await this.deps.procTable.add(procRecordFor(child, ap.step, ap.adapter.transport))
      ap.procId = rec.id
    } catch (err) {
      this.deps.log.warn('procs.json write failed', { runId: this.runId, key: ap.key, err })
    }
    this.#ensureTouch()
    await spawned
    return true
  }

  // ---- loop -------------------------------------------------------------------------------------------------------

  async #drain(): Promise<void> {
    while (this.#queue.length > 0) {
      const item = this.#queue.shift() as QueueItem
      const taken = [item]
      let ev = item.ev
      // Text deltas of one spawn queued right behind each other reduce as one event (as RunController does).
      if (ev.t === 'adapter' && ev.ev.type === 'text') {
        const parts = [ev.ev.delta]
        let next = this.#queue[0]
        while (
          next !== undefined &&
          next.ev.t === 'adapter' &&
          next.ev.ev.type === 'text' &&
          next.ev.inst === ev.inst &&
          next.ev.side === ev.side &&
          next.ev.spawnNo === ev.spawnNo
        ) {
          parts.push(next.ev.ev.delta)
          taken.push(this.#queue.shift() as QueueItem)
          next = this.#queue[0]
        }
        if (parts.length > 1) ev = { ...ev, ev: { type: 'text', delta: parts.join('') } }
      }
      let effects: FlowEffect[] = []
      if (!this.#closed) {
        try {
          effects = await this.#process(ev)
        } catch (err) {
          this.deps.log.error('flow controller event failed', { runId: this.runId, event: ev.t, err })
        }
      }
      for (const t of taken) t.resolve(effects)
    }
    this.#draining = false
    for (const w of this.#drainWaiters.splice(0)) w()
  }

  async #process(ev: FlowEvent): Promise<FlowEffect[]> {
    const wasOver = isOver(this.#state.status)
    const r = reduceFlow(this.#state, ev, this.ctx)
    this.#state = r.state
    if (!wasOver && isOver(this.#state.status)) this.#onRunEnded()
    for (const e of r.effects) if (e.t === 'writeOutput') await this.#writeOutput(e)
    for (const e of r.effects) if (e.t === 'emit') this.#emit(e.body)
    let unsaved: unknown
    if (r.transition) {
      const [synced, flushed] = await Promise.allSettled([
        this.deps.bus.sync(this.runId),
        (async () => {
          this.deps.store.set(this.doc())
          await this.deps.store.flush()
        })(),
      ])
      if (synced.status === 'rejected')
        this.deps.log.error('events.jsonl sync failed', { runId: this.runId, err: synced.reason })
      if (flushed.status === 'rejected') {
        this.deps.log.error('run.json write failed', { runId: this.runId, err: flushed.reason })
        unsaved = flushed.reason ?? new Error('run.json could not be written')
      }
    }
    for (const e of r.effects) {
      if (e.t === 'emit' || e.t === 'writeOutput') continue
      if (e.t === 'persist' && r.transition) continue
      if (chaosArmed()) chaosPoint(`effect:${e.t}`)
      if (e.t === 'spawn' && unsaved !== undefined) {
        // Write-ahead: a pass the run could not record as started is not started.
        this.#synthFail(e, {
          category: 'disk_full',
          message: `Dim Factory could not save this run's progress, so it did not start the node: ${errorMessage(unsaved)}`,
          raw: '',
          classifiedBy: 'app',
        })
        continue
      }
      await this.#exec(e)
    }
    for (const fn of [...this.#listeners]) {
      try {
        fn(this.#state, r.effects)
      } catch (err) {
        this.deps.log.error('flow listener threw', { runId: this.runId, err })
      }
    }
    return r.effects
  }

  #emit(body: RunEventBody): void {
    try {
      if (body.t === 'ev' && body.ev.type === 'text')
        this.deps.bus.pass(this.runId, body.step, body.attempt, body.ev)
      else this.deps.bus.emit(this.runId, body)
    } catch (err) {
      this.deps.log.error('bus emit failed', { runId: this.runId, body: body.t, err })
    }
  }

  async #writeOutput(e: FlowEffectOf<'writeOutput'>): Promise<void> {
    const file = flowOutputFile(this.deps.paths, this.runId, e.inst)
    try {
      await mkdir(join(this.deps.paths.run(this.runId).dir, 'flow'), { recursive: true })
      await writeFile(file, e.text.endsWith('\n') ? e.text : `${e.text}\n`, 'utf8')
    } catch (err) {
      this.deps.log.error('flow output write failed', { runId: this.runId, inst: e.inst, err })
    }
  }

  #track(p: Promise<unknown>): void {
    const q = p.catch((err: unknown) => this.deps.log.error('flow effect failed', { runId: this.runId, err }))
    this.#inflight.add(q)
    void q.finally(() => this.#inflight.delete(q))
  }

  async #exec(e: FlowEffect): Promise<void> {
    const d = this.deps
    switch (e.t) {
      case 'emit':
      case 'writeOutput':
      case 'result':
        return
      case 'persist':
        try {
          d.store.set(this.doc())
          if (e.force) await d.store.flush()
        } catch (err) {
          d.log.error('run.json write failed', { runId: this.runId, err })
        }
        return
      case 'index':
        d.putSummary?.(d.summarize(this.#state), false)
        return
      case 'lock':
        d.scheduler.request(
          this.runId,
          runLockKeyOf(d.scope),
          () => void this.enqueue({ t: 'lock-acquired' }),
        )
        if (d.scheduler.isQueued(this.runId)) d.putSummary?.(d.summarize(this.#state), false)
        return
      case 'unlock':
        d.scheduler.release(this.runId)
        d.putSummary?.(d.summarize(this.#state), false)
        return
      case 'timer': {
        const prev = this.#timers.get(e.id)
        if (prev !== undefined) d.clock.clearTimer(prev)
        const h = d.clock.setTimer(() => {
          if (this.#timers.get(e.id) !== h) return
          this.#timers.delete(e.id)
          void this.enqueue({ t: 'timer', id: e.id, due: e.at })
        }, e.at)
        this.#timers.set(e.id, h)
        return
      }
      case 'clearTimer': {
        const h = this.#timers.get(e.id)
        if (h !== undefined) d.clock.clearTimer(h)
        this.#timers.delete(e.id)
        return
      }
      case 'spawn':
        this.#spawn(e)
        return
      case 'answer': {
        const ap = this.#procs.get(procKey(e.inst, e.side))
        if (ap === undefined || ap.spawnNo !== e.spawnNo || ap.exited) return
        try {
          ap.adapter.answer(ap.handle, e.requestId, e.decision, e.why)
        } catch (err) {
          d.log.error('adapter.answer failed', { runId: this.runId, inst: e.inst, err })
        }
        return
      }
      case 'interrupt': {
        const key = procKey(e.inst, e.side)
        const pend = this.#pending.get(key)
        if (pend !== undefined && pend.spawnNo === e.spawnNo) {
          pend.cancelled = true
          return
        }
        const ap = this.#procs.get(key)
        if (ap === undefined || ap.spawnNo !== e.spawnNo || ap.exited) return
        this.#track(ap.adapter.stop(ap.handle, this.#stopReason()))
        return
      }
      case 'kill': {
        const key = procKey(e.inst, e.side)
        const pend = this.#pending.get(key)
        if (pend !== undefined && pend.spawnNo === e.spawnNo) {
          pend.cancelled = true
          return
        }
        const ap = this.#procs.get(key)
        if (ap === undefined || ap.spawnNo !== e.spawnNo || ap.exited) return
        this.#track(this.#hardKill(ap))
        return
      }
      case 'snapshot':
        this.#track(this.#snapshot(e))
        return
      case 'verify':
        this.#track(this.#verify(e))
        return
      case 'scan':
        this.#track(this.#scan(e))
        return
      case 'copy':
        this.#track(this.#copy(e))
        return
      case 'adopt':
        this.#track(this.#adopt(e))
        return
      case 'dropCopies':
        this.#track(this.#dropCopies(e))
        return
      case 'merge':
        this.#track(this.#merge(e))
        return
      case 'fill':
        this.#track(this.#fill(e))
        return
      case 'markers':
        this.#track(this.#markers(e))
        return
      case 'abort':
        this.#aborts.get(e.req)?.abort()
        return
      case 'notify':
        try {
          d.notify?.(this.runId, e, this.#state)
        } catch (err) {
          d.log.error('notify failed', { runId: this.runId, err })
        }
        return
      case 'sweep':
        try {
          await d.procTable.sweep()
        } catch (err) {
          d.log.error('orphan sweep failed', { runId: this.runId, err })
        }
        return
    }
  }

  #stopReason(): 'user' | 'shutdown' | 'timeout' {
    if (this.#state.stop !== undefined) return 'user'
    if (this.#state.quitting === true) return 'shutdown'
    return 'timeout'
  }

  async #hardKill(ap: ActiveProc): Promise<void> {
    const stopping = ap.adapter.stop(ap.handle, this.#stopReason()).catch(() => undefined)
    if (ap.pid !== undefined && ap.pid > 0 && !ap.exited) {
      await killTree(ap.pid, ap.spawnAt !== undefined ? { spawnAt: ap.spawnAt } : {}).catch(() => undefined)
    }
    await stopping
  }

  // ---- folders ----------------------------------------------------------------------------------------------------

  /** The run's folder relative to its scope root (`/` separators; '' for the root). */
  #folderRel(): string {
    const rel = (relativeInside(this.deps.scope.scopeRoot, this.deps.scope.folder) ?? '').split(sep).join('/')
    return rel === '.' ? '' : rel
  }

  /**
   * Where a spawn or a check works: the run's folder (in the run's own copy when it has one, a Lab attempt's), or a
   * Best of side's copy of it.
   */
  #folderOf(copyPath?: string): string {
    const root = copyPath ?? this.#state.copy?.path
    if (root === undefined) return this.deps.scope.folder
    const rel = this.#folderRel()
    return rel === '' ? root : join(root, ...rel.split('/'))
  }

  #copyPath(inst: string, side?: number): string | undefined {
    if (side === undefined) return undefined
    return this.#state.insts[inst]?.sides?.[side]?.copyPath
  }

  async #trustGrants(): Promise<TrustGrants> {
    const g = this.deps.verify?.trustGrants
    if (g === undefined) return {}
    return g(this.deps.scope.folder)
  }

  // ---- spawns -----------------------------------------------------------------------------------------------------

  #synthFail(e: FlowEffectOf<'spawn'>, failure: Failure): void {
    const side = e.side !== undefined ? { side: e.side } : {}
    void this.enqueue({
      t: 'adapter',
      inst: e.inst,
      ...side,
      spawnNo: e.spawnNo,
      ev: {
        type: 'error',
        message: failure.message,
        raw: failure.raw,
        fatal: true,
        category: failure.category,
      },
    })
    void this.enqueue({
      t: 'exit',
      inst: e.inst,
      ...side,
      spawnNo: e.spawnNo,
      code: null,
      signal: null,
      ranMs: 0,
    })
  }

  #spawn(e: FlowEffectOf<'spawn'>): void {
    const adapter = this.deps.adapters.get(e.vendor)
    if (adapter === undefined) {
      this.#synthFail(e, {
        category: 'capability_missing',
        message: `No adapter for vendor "${e.vendor}" in this build.`,
        raw: '',
        classifiedBy: 'app',
      })
      return
    }
    const key = procKey(e.inst, e.side)
    const pending = { spawnNo: e.spawnNo, cancelled: false }
    this.#pending.set(key, pending)
    this.#track(this.#prepareAndStart(e, adapter, key, pending))
  }

  async #prepareAndStart(
    e: FlowEffectOf<'spawn'>,
    adapter: Adapter,
    key: string,
    pending: { spawnNo: number; cancelled: boolean },
  ): Promise<void> {
    let diff: string | null = null
    let failure: Failure | undefined
    try {
      if (e.diff !== undefined) diff = await this.#diffText(e, e.diff)
    } catch (err) {
      failure = {
        ...snapshotFailure(err),
        message: `Dim Factory could not prepare the diff: ${errorMessage(err)}`,
      }
    }
    let trustFolder = false
    if (needsFolderTrust(adapter.id)) {
      trustFolder = await this.#trustGrants().then(
        (g) => isVendorFolderGranted(g, adapter.id),
        () => false,
      )
    }
    if (this.#pending.get(key) === pending) this.#pending.delete(key)
    const side = e.side !== undefined ? { side: e.side } : {}
    if (pending.cancelled) {
      void this.enqueue({
        t: 'exit',
        inst: e.inst,
        ...side,
        spawnNo: e.spawnNo,
        code: null,
        signal: null,
        ranMs: 0,
      })
      return
    }
    if (failure !== undefined) {
      this.#synthFail(e, failure)
      return
    }
    this.#start(e, adapter, key, diff, trustFolder)
  }

  async #diffText(
    e: FlowEffectOf<'spawn'>,
    range: NonNullable<FlowEffectOf<'spawn'>['diff']>,
  ): Promise<string> {
    if (range.from === undefined || range.to === undefined) return missingDiffText(range.label)
    if (range.from === range.to) return '(no file changes)'
    const window = this.deps.contextWindow?.(e.vendor, e.model) ?? DEFAULT_CONTEXT_WINDOW
    let other = 0
    try {
      other = Buffer.byteLength(flowPrompt(this.#state, graphOf(this.#state), e, '').text, 'utf8')
    } catch {
      // The template error surfaces when the real prompt is built.
    }
    const cap = promptDiffCap(window, other)
    const sh = await this.deps.shadow()
    const r = await sh.patch(range.from, range.to, { forPrompt: true, maxBytes: cap })
    return r.text.trim() === '' ? '(no file changes)' : r.text
  }

  #start(
    e: FlowEffectOf<'spawn'>,
    adapter: Adapter,
    key: string,
    diff: string | null,
    trustFolder: boolean,
  ): void {
    const d = this.deps
    let prompt: string
    try {
      const built = flowPrompt(this.#state, graphOf(this.#state), e, diff)
      prompt = built.text
      if (built.warnings.length > 0)
        d.log.warn('prompt warnings', { runId: this.runId, inst: e.inst, warnings: built.warnings })
    } catch (err) {
      this.#synthFail(e, {
        category: 'config_invalid',
        message: errorMessage(err),
        raw: '',
        classifiedBy: 'app',
      })
      return
    }
    const paths = d.store.paths
    const fileKey = instFileKey(key)
    this.#track(writePromptFile(paths.prompt(fileKey, e.spawnNo), prompt))
    const raw = new RawLog(paths.raw(fileKey, e.spawnNo))
    const cwd = e.cwd !== undefined ? this.#folderOf(e.cwd) : this.#folderOf()
    const side = e.side !== undefined ? { side: e.side } : {}
    const start = flowStartOptions({
      runId: this.runId,
      cwd,
      config: d.config,
      state: this.#state,
      spawn: e,
      prompt,
      tap: (dir, line) => raw.write(dir, line),
      preassignSessionId: d.capabilities?.(e.vendor)?.preassignSessionId ?? true,
      onSession: (sessionId) => this.#sessionAssigned(e, sessionId, cwd),
      ...(trustFolder ? { trustFolder: true } : {}),
      scratchDir: scratchDirOf(paths.dir),
    })
    let handle: RunHandle
    try {
      this.#onPassStart(adapter, start)
      handle = adapter.start(start)
    } catch (err) {
      void raw.close()
      this.#synthFail(e, {
        category: 'unknown',
        message: `Could not start ${adapter.displayName}: ${errorMessage(err)}`,
        raw: '',
        classifiedBy: 'heuristic',
      })
      return
    }
    const ap: ActiveProc = {
      key,
      spawnNo: e.spawnNo,
      handle,
      adapter,
      start,
      raw,
      promptBytes: Buffer.byteLength(prompt, 'utf8'),
      exited: false,
      inst: e.inst,
      ...side,
      step: e.step,
    }
    this.#procs.set(key, ap)
    handle.onEvent((ev) => void this.enqueue({ t: 'adapter', inst: e.inst, ...side, spawnNo: e.spawnNo, ev }))
    handle.onSignal(
      (signal) => void this.enqueue({ t: 'signal', inst: e.inst, ...side, spawnNo: e.spawnNo, signal }),
    )
    this.#track(handle.exited.then((info) => this.#onExit(ap, info)))
  }

  async #sessionAssigned(e: FlowEffectOf<'spawn'>, sessionId: string, cwd: string): Promise<SessionRecorded> {
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, reason: 'no session id' }
    if (this.#closed) return { ok: false, reason: 'the run is closed' }
    await this.enqueue({
      t: 'session-assigned',
      inst: e.inst,
      ...(e.side !== undefined ? { side: e.side } : {}),
      spawnNo: e.spawnNo,
      sessionId,
      cwd,
    })
    try {
      await this.deps.store.flush()
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: `run.json could not be written: ${errorMessage(err)}` }
    }
  }

  async #onExit(ap: ActiveProc, info: ExitInfo): Promise<void> {
    ap.exited = true
    await ap.raw.close()
    if (ap.procId !== undefined) {
      await this.deps.procTable
        .markExit(ap.procId, {
          code: info.code,
          signal: info.signal,
          at: Date.now(),
          how: info.stoppedBy !== undefined ? 'killed' : 'exited',
        })
        .catch(() => undefined)
    }
    if (this.#procs.get(ap.key) === ap) this.#procs.delete(ap.key)
    if (this.#procs.size === 0) this.#stopTouch()
    const classified = info.sawTerminal
      ? null
      : classify({
          vendor: ap.adapter.id,
          step: ap.step,
          failed: true,
          protocol: { noTerminal: true },
          exitCode: info.code,
          signal: info.signal,
          ranMs: info.ranMs,
          now: this.deps.clock.now(),
        })
    const cumulative = ap.handle.cumulativeUsage()
    await this.enqueue({
      t: 'exit',
      inst: ap.inst,
      ...(ap.side !== undefined ? { side: ap.side } : {}),
      spawnNo: ap.spawnNo,
      code: info.code,
      signal: info.signal,
      ranMs: info.ranMs,
      ...(classified !== null ? { failure: classified } : {}),
      ...(cumulative !== undefined ? { cumulative } : {}),
    })
  }

  // ---- snapshots, checks, the scan ---------------------------------------------------------------------------------

  async #snapshot(e: FlowEffectOf<'snapshot'>): Promise<void> {
    try {
      let shadow: Shadow
      let runRef = this.runId
      if (e.side !== undefined) {
        const side = this.#state.insts[e.side.inst]?.sides?.[e.side.i]
        if (side?.copyPath === undefined) throw new Error('the copy is not there')
        shadow = await openWorktreeShadow(this.deps.paths.home, side.copyPath)
        runRef = side.copyId
      } else shadow = await this.deps.shadow()
      const rec = await shadow.snapshot(runRef, e.label)
      if (e.side === undefined) await this.#recordSnapshot(rec)
      let changed: string[] | undefined
      if (e.changedFrom !== undefined) {
        const set = new Set<string>()
        for (const c of await shadow.changes(e.changedFrom, rec.commit)) {
          set.add(c.path)
          if (c.oldPath !== undefined) set.add(c.oldPath)
        }
        changed = [...set].sort().slice(0, 500)
      }
      await this.enqueue({
        t: 'snapshot-result',
        req: e.req,
        ref: { label: e.label, commit: rec.commit, tree: rec.tree, at: rec.at },
        ...(changed !== undefined ? { changed } : {}),
      })
    } catch (err) {
      this.deps.log.warn('flow snapshot failed', { runId: this.runId, label: e.label, err })
      await this.enqueue({ t: 'snapshot-failed', req: e.req, failure: snapshotFailure(err) })
    }
  }

  async #recordSnapshot(rec: SnapshotRecord): Promise<void> {
    this.#snapshots.push(rec)
    try {
      await this.deps.store.writeJson('snapshots', { snapshots: this.#snapshots })
    } catch (err) {
      this.deps.log.error('snapshots.json write failed', { runId: this.runId, err })
    }
  }

  async #verify(e: FlowEffectOf<'verify'>): Promise<void> {
    const d = this.deps
    const ac = new AbortController()
    this.#aborts.set(e.req, ac)
    let body: FlowEventBody
    try {
      const copy = this.#copyPath(e.inst, e.side)
      const folder = this.#folderOf(copy)
      const scopeRoot = copy ?? this.#state.copy?.path ?? d.scope.scopeRoot
      const [configured, grants] = await Promise.all([
        configCommands(d.config.verify.commands, { folder, scopeRoot }),
        this.#trustGrants(),
      ])
      const commands: VerifyRoundCommand[] = configured
        .filter((c) => c.enabledByDefault)
        .map((c): VerifyRoundCommand => {
          const base = {
            name: c.name,
            argv: [...c.run],
            cwdRel: c.cwdRel,
            ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
          }
          if (c.error !== undefined) return { ...base, run: false, status: 'skipped', reason: c.error }
          const t = trustOf(c, c.body, grants)
          return t.trust === 'trusted'
            ? { ...base, run: true }
            : {
                ...base,
                run: false,
                status: 'skipped-untrusted',
                reason: 'Not trusted for this project yet: trust it in Settings to run it in Flow runs.',
              }
        })
      const deps: VerifyDeps = {
        paths: d.paths,
        grants: () => this.#trustGrants(),
        procTable: d.procTable,
        ...(d.verify?.pathEnv !== undefined ? { pathEnv: d.verify.pathEnv } : {}),
        ...(d.verify?.env !== undefined ? { env: d.verify.env } : {}),
      }
      const r = await (d.verify?.runRound ?? runVerifyRound)(deps, {
        runId: this.runId,
        round: e.round,
        folder,
        scopeRoot,
        commands,
        failFast: d.config.verify.failFast,
        signal: ac.signal,
        onOutput: (ev) => {
          if (ev.type === 'start') void this.enqueue({ t: 'verify-progress', req: e.req, running: ev.name })
        },
      })
      body = {
        t: 'verify-result',
        req: e.req,
        results: r.results,
        findings: verifyFindings(r.results, { round: 1 }),
      }
    } catch (err) {
      d.log.warn('flow check failed', { runId: this.runId, inst: e.inst, err })
      body = {
        t: 'verify-result',
        req: e.req,
        results: [],
        findings: [],
        failure: { category: 'unknown', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    } finally {
      this.#aborts.delete(e.req)
    }
    await this.enqueue(body)
  }

  #scanIo(): ScanIo {
    const rel = this.#folderRel()
    const prefix = rel === '' ? '' : `${rel}/`
    const scope = rel === '' ? '.' : rel
    return {
      patch: async (from, to) => {
        const sh = await this.deps.shadow()
        const r = await sh.git([
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-renames',
          '--unified=0',
          from,
          to,
          '--',
          scope,
        ])
        return r.stdout
      },
      changedPaths: async (from, to) => {
        const sh = await this.deps.shadow()
        const r = await sh.git(['diff', '--name-only', '--no-renames', '-z', from, to, '--', scope])
        return r.stdout
          .split('\0')
          .filter((x) => x !== '' && x.startsWith(prefix))
          .map((x) => x.slice(prefix.length))
      },
      fileAt: async (commit, path) => {
        const sh = await this.deps.shadow()
        try {
          return (await sh.git(['cat-file', '-p', `${commit}:${prefix}${path}`])).stdout
        } catch {
          return null
        }
      },
      folderFiles: () => Promise.resolve([]),
    }
  }

  /** The secret scan over the run's changes (the dependency audits are the classic engine's). */
  async #scan(e: FlowEffectOf<'scan'>): Promise<void> {
    let body: FlowEventBody
    try {
      const out = await runSecurityScan(this.#scanIo(), {
        from: e.from,
        to: e.to,
        audits: [],
        runAudits: () => Promise.resolve(new Map()),
      })
      body = { t: 'scan-result', req: e.req, findings: out.findings, notes: out.notes }
    } catch (err) {
      body = {
        t: 'scan-result',
        req: e.req,
        findings: [],
        notes: [],
        failure: { category: 'unknown', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    }
    await this.enqueue(body)
  }

  // ---- Best of: copies, the apply ----------------------------------------------------------------------------------

  async #copy(e: FlowEffectOf<'copy'>): Promise<void> {
    let body: FlowEventBody
    try {
      const source = await this.deps.shadow()
      const made = await createSnapshotCopy({
        home: this.deps.paths.home,
        runId: e.copyId,
        source,
        tree: e.tree,
      })
      const shadow = await openWorktreeShadow(this.deps.paths.home, made.path)
      const rec = await shadow.snapshot(e.copyId, 'flow-side-start')
      body = {
        t: 'copy-result',
        req: e.req,
        path: made.path,
        base: { label: 'flow-side-start', commit: rec.commit, tree: rec.tree, at: rec.at },
      }
    } catch (err) {
      this.deps.log.warn('flow copy failed', { runId: this.runId, copy: e.copyId, err })
      await this.#dropCopy(e.copyId)
      body = {
        t: 'copy-result',
        req: e.req,
        failure: { category: 'worktree_failed', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    }
    await this.enqueue(body)
  }

  async #adopt(e: FlowEffectOf<'adopt'>): Promise<void> {
    let body: FlowEventBody
    try {
      const r = await applyRun({
        home: this.deps.paths.home,
        runId: e.copyId,
        // The run's folder, or its own copy (a Lab attempt's kept side is written there, never into the folder).
        folder: this.#folderOf(),
        worktree: { path: e.copyPath, branch: '', base: e.tree },
        from: e.from,
        to: e.to,
        now: () => this.deps.clock.now(),
      })
      body = { t: 'adopt-result', req: e.req, files: [...r.written, ...r.deleted] }
    } catch (err) {
      this.deps.log.warn('flow apply failed', { runId: this.runId, copy: e.copyId, err })
      body = {
        t: 'adopt-result',
        req: e.req,
        failure: { category: 'git_state', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    }
    await this.enqueue(body)
  }

  // ---- Split: the merge, the merged files in the merge copy, conflict markers ---------------------------------------

  async #merge(e: FlowEffectOf<'merge'>): Promise<void> {
    let body: FlowEventBody
    try {
      const into = await this.deps.shadow()
      const parts = []
      for (const p of e.parts) {
        const shadow = await openWorktreeShadow(this.deps.paths.home, p.copyPath)
        parts.push({ id: String(p.part), gitDir: shadow.gitDir, tree: p.tree })
      }
      const r = await mergeParts({ into: into.gitDir, base: e.base, parts, onConflict: e.onConflict })
      body = {
        t: 'merge-result',
        req: e.req,
        tree: r.tree,
        merged: r.merged.map(Number),
        skipped: r.skipped.map(Number),
        // A part left out (skip) is not in the tree: only the conflicts the merged tree holds are reported.
        conflicts: r.conflicts
          .filter((c) => !c.skipped)
          .map((c) => ({ part: Number(c.part), paths: c.paths })),
        left: r.conflicts.filter((c) => c.skipped).map((c) => ({ part: Number(c.part), paths: c.paths })),
      }
    } catch (err) {
      this.deps.log.warn('flow split merge failed', { runId: this.runId, err })
      body = {
        t: 'merge-result',
        req: e.req,
        failure: { category: 'git_state', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    }
    await this.enqueue(body)
  }

  async #fill(e: FlowEffectOf<'fill'>): Promise<void> {
    let body: FlowEventBody
    try {
      const run = await this.deps.shadow()
      await writeTreeChanges(run, e.from, e.to, e.copyPath)
      const shadow = await openWorktreeShadow(this.deps.paths.home, e.copyPath)
      const rec = await shadow.snapshot(e.copyId, 'flow-split-merged')
      body = {
        t: 'fill-result',
        req: e.req,
        ref: { label: 'flow-split-merged', commit: rec.commit, tree: rec.tree, at: rec.at },
      }
    } catch (err) {
      this.deps.log.warn('flow split fill failed', { runId: this.runId, copy: e.copyId, err })
      body = {
        t: 'fill-result',
        req: e.req,
        failure: { category: 'worktree_failed', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    }
    await this.enqueue(body)
  }

  async #markers(e: FlowEffectOf<'markers'>): Promise<void> {
    let body: FlowEventBody
    try {
      body = { t: 'markers-result', req: e.req, paths: await markedPaths(e.copyPath, e.paths) }
    } catch (err) {
      body = {
        t: 'markers-result',
        req: e.req,
        paths: [...e.paths],
        failure: { category: 'unknown', message: errorMessage(err), raw: '', classifiedBy: 'app' },
      }
    }
    await this.enqueue(body)
  }

  async #dropCopies(e: FlowEffectOf<'dropCopies'>): Promise<void> {
    for (const c of e.copies) await this.#dropCopy(c.copyId, c.path)
  }

  /** A copy goes with its snapshots (its shadow). A leftover is logged, never thrown. */
  async #dropCopy(copyId: string, path = this.deps.paths.worktree(copyId)): Promise<void> {
    try {
      const r = await removeWorktree({ home: this.deps.paths.home, worktree: { path, branch: '', base: '' } })
      if (!r.removed || !r.shadowDropped)
        this.deps.log.warn('a copy was not fully removed', {
          runId: this.runId,
          copy: copyId,
          notes: r.notes,
        })
    } catch (err) {
      this.deps.log.warn('a copy could not be removed', { runId: this.runId, copy: copyId, err })
    }
  }

  // ---- adapter lifecycle hooks ------------------------------------------------------------------------------------

  /**
   * Hook: a pass's adapter process is about to start (right before `adapter.start`). An adapter that keeps a warm
   * vendor process (Adapter.prewarm, where it has one) is told here, as RunController tells it.
   */
  #onPassStart(adapter: Adapter, start: StartOptions): void {
    this.#adaptersUsed.add(adapter)
    void start
  }

  /**
   * Hook: the run ended (completed, failed or cancelled). The adapters it used give back what they keep for it
   * (Adapter.release, where it has one), as RunController does at a run's end.
   */
  #onRunEnded(): void {
    void this.#releaseAdapters()
  }

  /** The processes adapters kept for this run's next passes go (Adapter.release); never rejects. */
  async #releaseAdapters(): Promise<void> {
    const used = [...this.#adaptersUsed]
    this.#adaptersUsed.clear()
    for (const adapter of used) {
      try {
        await adapter.release?.(this.runId)
      } catch (err) {
        this.deps.log.warn('adapter release failed', { runId: this.runId, vendor: adapter.id, err })
      }
    }
  }

  // ---- heartbeats, shutdown ---------------------------------------------------------------------------------------

  #ensureTouch(): void {
    if (this.#touchTimer !== undefined) return
    this.#touchTimer = setInterval(() => {
      void this.deps.procTable.touch().catch(() => undefined)
    }, this.deps.touchEveryMs ?? 5000)
    this.#touchTimer.unref()
  }

  #stopTouch(): void {
    if (this.#touchTimer !== undefined) clearInterval(this.#touchTimer)
    this.#touchTimer = undefined
  }

  async killAll(): Promise<void> {
    for (const ac of this.#aborts.values()) ac.abort()
    await Promise.all([...this.#procs.values()].filter((p) => !p.exited).map((p) => this.#hardKill(p)))
  }

  /** App quit: live passes are stopped and paused (a relaunch offers them again); then run.json is flushed. */
  async shutdown(budgetMs = 8000): Promise<void> {
    if (this.#closed) return
    const deadline = Date.now() + budgetMs
    if (!isOver(this.#state.status)) {
      await this.enqueue({ t: 'quit' })
      for (const ac of this.#aborts.values()) ac.abort()
      while (this.#procs.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      if (this.#procs.size > 0) await this.killAll()
    }
    await this.settle(Math.max(0, deadline - Date.now()))
    await this.close()
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#releaseAdapters()
    for (const h of this.#timers.values()) this.deps.clock.clearTimer(h)
    this.#timers.clear()
    this.#stopTouch()
    await Promise.all([...this.#procs.values()].map((p) => p.raw.close()))
    try {
      this.deps.store.set(this.doc())
      await this.deps.store.flush()
    } catch (err) {
      this.deps.log.error('run.json flush failed', { runId: this.runId, err })
    }
    for (const q of this.#queue.splice(0)) q.resolve([])
    for (const w of this.#drainWaiters.splice(0)) w()
  }
}
