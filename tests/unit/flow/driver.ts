// A Flow run driven through reduceFlow alone: every effect that needs I/O is answered at once by stubs (a snapshot,
// a spawn's answer and exit, a check's verdict, a copy, the apply), cards are answered by a policy, and the driver
// checks the controller's rules as it goes: one live process per instance (and side), exactly one exit per spawn.
import { resolveBuiltinConfig } from '@core/config/builtins.ts'
import { initFlowState } from '@core/flow/init.ts'
import { reduceFlow } from '@core/flow/machine.ts'
import type { FlowEffect, FlowEventBody, FlowRunState, NodeInst } from '@core/flow/types.ts'
import { procKey } from '@core/flow/types.ts'
import type { FailureCategory } from '@shared/failure.ts'
import type { VerifyResultInput } from '@core/supervisor/types.ts'
import { BUILTIN_AGENTS } from '@shared/workflow.ts'
import type { Agent, Workflow, WorkflowNode } from '@shared/workflow.ts'
import type { CardChoiceValue, CardView } from '@shared/run.ts'

export interface AgentAnswer {
  text?: string
  /** The pass fails (a fatal error, then its exit): a service error, or the category given. */
  fail?: boolean | FailureCategory
  /** The pass never ends on its own (a crash test keeps it running). */
  hang?: boolean
  usd?: number
}

export interface Stubs {
  /** An agent node's answer (sides of a Best of node: `side` is set). */
  answer?: (inst: NodeInst, s: FlowRunState, side?: number) => AgentAnswer
  /** A check passes, or its command did not run (a Best of side's checks: `side` is set). */
  verify?: (inst: NodeInst, s: FlowRunState, side?: number) => boolean | 'skipped-untrusted'
  /** A retry that waits begins once nothing else is left to do; false leaves it waiting. */
  retry?: boolean
  /** A card's answer; undefined leaves it open. */
  card?: (card: CardView, s: FlowRunState) => { choiceId: string; input?: CardChoiceValue } | undefined
  /** A Split merge: what conflicted per part (default: nothing) and what was left out. */
  merge?: (
    e: Extract<FlowEffect, { t: 'merge' }>,
    s: FlowRunState,
  ) => {
    conflicts?: { part: number; paths: string[] }[]
    skipped?: number[]
    left?: { part: number; paths: string[] }[]
    fail?: boolean
  }
  /** After a Split's merge agent: the paths still holding conflict markers (default: none). */
  markers?: (e: Extract<FlowEffect, { t: 'markers' }>, s: FlowRunState) => string[]
  /** The files a side's end snapshot reports changed (default: `src/a.ts`). */
  changed?: (e: Extract<FlowEffect, { t: 'snapshot' }>, s: FlowRunState) => string[]
}

export const SHA = (n: number): string => n.toString(16).padStart(40, '0')

export function wf(nodes: WorkflowNode[], edges: [string, string, string?][], id = 'flowing'): Workflow {
  return {
    id,
    version: 1,
    name: id,
    nodes,
    edges: edges.map(([from, to, h], i) => ({
      id: `e${i}`,
      from,
      to,
      ...(h !== undefined ? { fromHandle: h } : {}),
    })),
  }
}

let at = 0
const pos = (): { x: number; y: number } => ({ x: (at += 10), y: 0 })

export const node = {
  start: (id = 'start'): WorkflowNode => ({ id, kind: 'start', position: pos() }),
  end: (id = 'end'): WorkflowNode => ({ id, kind: 'end', position: pos() }),
  agent: (id: string, agent: string, extra: Record<string, unknown> = {}): WorkflowNode => ({
    id,
    kind: 'agent',
    agent,
    state: 'auto',
    output: 'none',
    position: pos(),
    ...extra,
  }),
  check: (id: string, extra: Record<string, unknown> = {}): WorkflowNode => ({
    id,
    kind: 'check',
    check: 'verify',
    state: 'on',
    position: pos(),
    ...extra,
  }),
  join: (id: string, rule: 'all' | 'any' | 'first'): WorkflowNode => ({
    id,
    kind: 'join',
    rule,
    position: pos(),
  }),
  gate: (id: string, extra: Record<string, unknown> = {}): WorkflowNode => ({
    id,
    kind: 'gate',
    state: 'on',
    position: pos(),
    ...extra,
  }),
  branch: (id: string, when: unknown): WorkflowNode =>
    ({ id, kind: 'branch', when, position: pos() }) as WorkflowNode,
  loop: (id: string, extra: Record<string, unknown>): WorkflowNode => ({
    id,
    kind: 'loop',
    stopOnNoProgress: false,
    until: { kind: 'always' },
    position: pos(),
    ...extra,
  }),
  bestOf: (
    id: string,
    agent: string,
    sides: { vendor: string; model?: string }[],
    pick: 'checks' | 'ask',
  ): WorkflowNode => ({ id, kind: 'bestOf', agent, sides, pick, position: pos() }),
  split: (id: string, extra: Record<string, unknown> = {}): WorkflowNode => ({
    id,
    kind: 'split',
    planner: 'jsoner',
    builder: 'writer',
    maxParts: 4,
    partChecks: 'off',
    onConflict: 'merge-agent',
    position: pos(),
    ...extra,
  }),
}

export const AGENTS: Agent[] = [
  { id: 'writer', version: 1, name: 'Writer', role: 'implement', promptTemplate: 'agent-writer' },
  { id: 'reader', version: 1, name: 'Reader', role: 'review', promptTemplate: 'agent-reader' },
  { id: 'jsoner', version: 1, name: 'JSON', role: 'plan', promptTemplate: 'agent-jsoner' },
]

export interface DriverOptions {
  overrides?: Record<string, unknown>
  depth?: 'direct' | 'full'
  agents?: Agent[]
}

export class FlowDriver {
  s: FlowRunState
  now = 1_000_000
  readonly stubs: Stubs
  readonly queue: FlowEventBody[] = []
  readonly live = new Map<string, number>()
  spawns = 0
  exits = 0
  readonly effects: FlowEffect[] = []
  #snap = 0
  readonly #hung = new Set<string>()

  constructor(w: Workflow, stubs: Stubs = {}, o: DriverOptions = {}) {
    const config = resolveBuiltinConfig({ profile: 'claude-only', overrides: o.overrides ?? {} })
    const agents = new Map<string, Agent>(
      [...BUILTIN_AGENTS, ...AGENTS, ...(o.agents ?? [])].map((a) => [a.id, a]),
    )
    this.s = initFlowState({
      runId: '20261129T120000Z-abcd',
      displayNo: 1,
      folder: '/work',
      folderKey: 'fk',
      task: 'add a flag',
      createdAt: this.now,
      workflow: { id: w.id, name: w.name, layer: 'user', engine: 'flow', sha256: 'a'.repeat(64) },
      graph: w,
      config,
      agents,
      templateOf: (a) => `/templates/${a.promptTemplate}.md`,
      ...(o.depth !== undefined ? { depth: o.depth } : {}),
    })
    this.stubs = stubs
  }

  send(ev: FlowEventBody): FlowEffect[] {
    this.now += 10
    const r = reduceFlow(this.s, { ...ev, at: this.now })
    this.s = r.state
    this.effects.push(...r.effects)
    for (const e of r.effects) this.#answer(e)
    return r.effects
  }

  #ref(label: string): { label: string; commit: string; tree: string; at: number } {
    this.#snap += 1
    return { label, commit: SHA(this.#snap), tree: SHA(1000 + this.#snap), at: this.now }
  }

  #answer(e: FlowEffect): void {
    const s = this.s
    switch (e.t) {
      case 'lock':
        this.queue.push({ t: 'lock-acquired' })
        return
      case 'snapshot':
        this.queue.push({
          t: 'snapshot-result',
          req: e.req,
          ref: this.#ref(e.label),
          ...(e.changedFrom !== undefined ? { changed: this.stubs.changed?.(e, s) ?? ['src/a.ts'] } : {}),
        })
        return
      case 'spawn': {
        const key = procKey(e.inst, e.side)
        if (this.live.has(key)) throw new Error(`two live processes for ${key}`)
        this.live.set(key, e.spawnNo)
        this.spawns += 1
        const inst = s.insts[e.inst] as NodeInst
        const a = this.stubs.answer?.(inst, s, e.side) ?? { text: 'done' }
        const side = e.side !== undefined ? { side: e.side } : {}
        if (a.hang === true) {
          this.#hung.add(key)
          return
        }
        if (a.fail !== undefined && a.fail !== false) {
          this.queue.push({
            t: 'adapter',
            inst: e.inst,
            ...side,
            spawnNo: e.spawnNo,
            ev: {
              type: 'error',
              message: 'it broke',
              raw: '',
              fatal: true,
              category: a.fail === true ? 'vendor_internal' : a.fail,
            },
          })
        } else {
          this.queue.push({
            t: 'adapter',
            inst: e.inst,
            ...side,
            spawnNo: e.spawnNo,
            ev: {
              type: 'done',
              result: a.text ?? 'done',
              usage: { input: 10, output: 5, ...(a.usd !== undefined ? { costUsd: a.usd } : {}) },
            },
          })
        }
        this.queue.push({
          t: 'exit',
          inst: e.inst,
          ...side,
          spawnNo: e.spawnNo,
          code: 0,
          signal: null,
          ranMs: 5,
        })
        return
      }
      case 'interrupt':
      case 'kill': {
        const key = procKey(e.inst, e.side)
        if (this.live.get(key) === e.spawnNo && this.#hung.has(key)) {
          this.#hung.delete(key)
          this.queue.push({
            t: 'exit',
            inst: e.inst,
            ...(e.side !== undefined ? { side: e.side } : {}),
            spawnNo: e.spawnNo,
            code: null,
            signal: 'SIGTERM',
            ranMs: 5,
          })
        }
        return
      }
      case 'verify': {
        const inst = s.insts[e.inst] as NodeInst
        const verdict = this.stubs.verify?.(inst, s, e.side) ?? true
        const ok = verdict === true
        if (verdict === 'skipped-untrusted') {
          this.queue.push({
            t: 'verify-result',
            req: e.req,
            results: [
              {
                name: 'check',
                argv: ['node', 'check.mjs'],
                status: verdict,
                exitCode: null,
                durationMs: 0,
                excerpt: '',
                logPath: '',
                reason: 'Not trusted for this project yet.',
              },
            ],
            findings: [
              { id: 'verify-untrusted', severity: 'should', title: '`check` is not trusted', body: '' },
            ],
          })
          return
        }
        const result: VerifyResultInput = {
          name: 'check',
          argv: ['node', 'check.mjs'],
          status: ok ? 'pass' : 'fail',
          exitCode: ok ? 0 : 1,
          durationMs: 3,
          excerpt: ok ? '' : 'expected 1.0.0',
          logPath: '',
        }
        this.queue.push({
          t: 'verify-result',
          req: e.req,
          results: [result],
          findings: ok
            ? []
            : [
                {
                  // One id per command, whatever the round (verify/render.ts verifyFindings).
                  id: 'verify-check',
                  severity: 'must',
                  title: '`check` failed',
                  body: 'expected 1.0.0',
                },
              ],
        })
        return
      }
      case 'scan':
        this.queue.push({ t: 'scan-result', req: e.req, findings: [], notes: [] })
        return
      case 'copy':
        this.queue.push({
          t: 'copy-result',
          req: e.req,
          path: `/copies/${e.copyId}`,
          base: this.#ref('flow-side-start'),
        })
        return
      case 'adopt':
        this.queue.push({ t: 'adopt-result', req: e.req, files: ['src/a.ts'] })
        return
      case 'merge': {
        const m = this.stubs.merge?.(e, s) ?? {}
        if (m.fail === true) {
          this.queue.push({
            t: 'merge-result',
            req: e.req,
            failure: { category: 'git_state', message: 'merge broke', raw: '', classifiedBy: 'app' },
          })
          return
        }
        const skipped = m.skipped ?? []
        this.queue.push({
          t: 'merge-result',
          req: e.req,
          tree: SHA(9000 + e.parts.length),
          merged: e.parts.map((p) => p.part).filter((p) => !skipped.includes(p)),
          skipped,
          conflicts: m.conflicts ?? [],
          ...(m.left !== undefined ? { left: m.left } : {}),
        })
        return
      }
      case 'fill':
        this.queue.push({ t: 'fill-result', req: e.req, ref: this.#ref('flow-split-merged') })
        return
      case 'markers':
        this.queue.push({ t: 'markers-result', req: e.req, paths: this.stubs.markers?.(e, s) ?? [] })
        return
      case 'persist':
      case 'emit':
      case 'index':
      case 'unlock':
      case 'timer':
      case 'clearTimer':
      case 'answer':
      case 'dropCopies':
      case 'abort':
      case 'writeOutput':
      case 'notify':
      case 'sweep':
      case 'result':
        return
    }
  }

  /** Track exits for the invariant (one exit per spawn). */
  #exit(ev: FlowEventBody): void {
    if (ev.t !== 'exit') return
    const key = procKey(ev.inst, ev.side)
    if (this.live.get(key) === ev.spawnNo) {
      this.live.delete(key)
      this.exits += 1
    }
  }

  /** Run until nothing is left to answer (cards answered by the stub; unanswered cards stay open). */
  run(max = 5000): this {
    this.send({ t: 'created' })
    return this.drain(max)
  }

  drain(max = 5000): this {
    for (let i = 0; i < max; i++) {
      const ev = this.queue.shift()
      if (ev !== undefined) {
        this.#exit(ev)
        this.send(ev)
        continue
      }
      if (this.stubs.retry !== false && this.#fireRetry()) continue
      const card = this.s.cards.find(() => true)
      const ans = card !== undefined ? this.stubs.card?.(card.view, this.s) : undefined
      if (card === undefined || ans === undefined) return this
      this.send({
        t: 'user',
        cmd: {
          kind: 'card',
          cardId: card.view.id,
          choiceId: ans.choiceId,
          ...(ans.input !== undefined ? { input: ans.input } : {}),
        },
      })
    }
    throw new Error('the run did not settle')
  }

  /** The first retry that waits begins now (its time has come). */
  #fireRetry(): boolean {
    const t = Object.entries(this.s.timers).find(([id]) => id.startsWith('retry|'))
    if (t === undefined) return false
    const [id, due] = t
    this.now = Math.max(this.now, due)
    this.send({ t: 'timer', id, due })
    return true
  }

  /** Dim Factory closed without warning and started again: its processes are gone. */
  crash(): this {
    this.queue.length = 0
    this.live.clear()
    this.#hung.clear()
    this.send({ t: 'relaunch' })
    return this.drain()
  }

  /** End a pass that hangs, with an answer. */
  finish(key: string, text = 'done'): this {
    const [inst = '', side] = key.split('/')
    const spawnNo = this.live.get(key)
    if (spawnNo === undefined) throw new Error(`${key} does not run`)
    const at = { inst, ...(side !== undefined ? { side: Number(side) } : {}), spawnNo }
    this.#hung.delete(key)
    this.queue.push(
      { t: 'adapter', ...at, ev: { type: 'done', result: text, usage: { input: 1, output: 1 } } },
      { t: 'exit', ...at, code: 0, signal: null, ranMs: 5 },
    )
    return this.drain()
  }

  /** Answer the open card of this kind. */
  pick(kind: CardView['kind'], choiceId: string): this {
    const card = this.s.cards.find((c) => c.view.kind === kind)?.view
    if (card === undefined) throw new Error(`no ${kind} card is open`)
    if (!card.choices.some((c) => c.id === choiceId)) throw new Error(`${kind} has no choice ${choiceId}`)
    this.send({ t: 'user', cmd: { kind: 'card', cardId: card.id, choiceId } })
    return this.drain()
  }

  /** Every effect of one kind so far. */
  of<T extends FlowEffect['t']>(t: T): Extract<FlowEffect, { t: T }>[] {
    return this.effects.filter((e): e is Extract<FlowEffect, { t: T }> => e.t === t)
  }

  /** The copies made that were not handed back. */
  leftCopies(): string[] {
    const dropped = this.of('dropCopies').flatMap((e) => e.copies.map((c) => c.copyId))
    return this.of('copy')
      .map((e) => e.copyId)
      .filter((id) => !dropped.includes(id))
  }

  /** The nodes that ran (done, in the order they began), start and end and the plumbing left out. */
  ran(): string[] {
    return this.s.order
      .map((id) => this.s.insts[id] as NodeInst)
      .filter((x) => x.status === 'done' && !['start', 'end', 'join', 'branch'].includes(x.kind))
      .map((x) => x.node)
  }

  inst(node: string, n = 1): NodeInst {
    const x = this.s.insts[`${node}#${n}`]
    if (x === undefined) throw new Error(`no ${node}#${n}`)
    return x
  }
}
