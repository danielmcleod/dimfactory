// The Flow engine's reducer: reduceFlow(state, event, ctx) → { state, effects, transition }, pure like the classic
// machine. It walks the workflow's graph: a node is ready when its inputs are done (a join by its rule: all, any or
// first; any other node once each input is done or not taken, and at least one was taken), a branch follows `yes` or
// `no` (the depth branch `direct` or `full`), several connections from one way out run side by side, a loop makes
// round n+1 of its body until `until`, its most rounds, its cost or time cap, or a round without progress, and a node
// on a path not taken is skipped. Agent nodes run their pass (one automatic retry after the wait its failure asks for,
// then a card: Retry, Skip node, Stop run), editing ones bracketed by snapshots; checks run the verify commands or the
// secret scan; gates open the plan, Fix or Continue cards; a Best of node builds in copies and keeps one side. A
// relaunch pauses at the node boundary.
import { EXIT_GRACE_MS, KILL_GRACE_MS, defaultDenyGraceMs } from '../supervisor/timers.ts'
import {
  CHOICE,
  CLARIFY_CHOICE,
  RESEARCH_CHOICE,
  afterPlanGateCard,
  beforeFixGateCard,
  clarifyCard,
  researchCard,
} from '../supervisor/cards.ts'
import { retryPolicy } from '../heal/categories.ts'
import { mergeFindings, parseFindings } from '../findings/parse.ts'
import type { ParsedSource } from '../findings/parse.ts'
import { parseClarify, jsonFromText } from '../clarify/parse.ts'
import { parseResearch } from '../research/parse.ts'
import { researchForPlan } from '../research/render.ts'
import { parseRecheck } from '../security/recheck.ts'
import { autoResearchChoice } from '../../shared/research.ts'
import { isReadonlyRole, nodeName } from '../../shared/workflow.ts'
import type { WorkflowNode } from '../../shared/workflow.ts'
import { SPLIT_PARTS_MAX } from '../../shared/workflow.ts'
import type { AskDecision } from '../../shared/events.ts'
import type { Failure, FailureCategory } from '../../shared/failure.ts'
import type { Finding, FindingSource } from '../../shared/findings.ts'
import type {
  AnswerVia,
  CardView,
  PassStatus,
  RunEventBody,
  RunOutcome,
  RunPhase,
  RunStatus,
  StepKey,
} from '../../shared/run.ts'
import type { AskState, FindingInput, LaunchPlan, StepState } from '../supervisor/types.ts'
import { compileGraph } from './graph.ts'
import type { FlowEdge, FlowGraph } from './graph.ts'
import { evaluate, notRun, openCount, unchecked } from './predicates.ts'
import { fixBefore, latestInst, openFindings } from './prompt.ts'
import type {
  FlowAgentConfig,
  FlowCard,
  FlowCommand,
  FlowContext,
  FlowEffect,
  FlowEvent,
  FlowReduction,
  FlowRequest,
  FlowRunState,
  InstId,
  NodeInst,
  SideState,
  SplitPart,
  SplitState,
} from './types.ts'
import { procKey } from './types.ts'
import { splitMergerKey, splitPlannerKey } from './init.ts'

// ---- words --------------------------------------------------------------------------------------------------------

export const FLOW_NOTE = {
  retried: (name: string, why: string): string => `${name} failed (${why}); Dim Factory tried it once more.`,
  waiting: (ms: number): string => {
    const s = Math.max(1, Math.round(ms / 1000))
    return `Trying again in ${s} ${s === 1 ? 'second' : 'seconds'}.`
  },
  skipped: (name: string): string => `You skipped ${name}.`,
  noBase: 'Dim Factory could not record the folder before the run, so the reviewers see no diff.',
  noEnd: (name: string): string => `Dim Factory could not record the folder after ${name}.`,
  checkFailed: (name: string, why: string): string => `${name} could not run its checks: ${why}`,
  notRun: (name: string, command: string, why?: string): string =>
    `${name}: ${command} did not run, so it does not count as passed.${why !== undefined && why !== '' ? ` ${why}` : ''}`,
  loopNotRun: (name: string): string =>
    `${name} stopped: a check did not run, so another round could not confirm anything.`,
  noFindingsAnswer: 'It gave an empty answer, so nothing was reviewed.',
  scanFailed: (why: string): string => `The secret scan could not run: ${why}`,
  firstWon: 'Another step finished first',
  relaunched:
    'Dim Factory closed while this run was working. The steps it was running were paused: resume them, skip them or stop the run.',
  splitWhole: (name: string): string =>
    `${name}: the planner did not divide the task, so it is built as one part.`,
  splitBudget: (name: string): string =>
    `${name} reached its cost limit: the parts not started yet were left out.`,
  splitLeftOut: (name: string, why: string): string =>
    `${name}: ${why} The parts that conflicted were left out.`,
  splitChecks: (name: string, why: string): string => `${name}: ${why} Merged anyway: check the result.`,
  splitWithout: (name: string, why: string): string => `${name}: ${why} Dim Factory went on with the rest.`,
  splitMissing: (name: string, titles: readonly string[]): string =>
    `${name}: not in the result: ${titles.join('; ')}.`,
} as const

export const FLOW_CHOICE = {
  /** Split: merge again without the parts that conflicted. */
  splitKeep: 'split-keep',
  /** Split: merge the parts whose checks failed too. */
  splitAnyway: 'split-anyway',
  continue: 'continue',
  stop: 'stop',
  retry: 'retry',
  skip: 'skip',
  resume: 'resume',
} as const

const TERMINAL: ReadonlySet<PassStatus> = new Set(['done', 'skipped', 'cancelled'])
const isTerminal = (s: PassStatus): boolean => TERMINAL.has(s)

// ---- the transaction ----------------------------------------------------------------------------------------------

/**
 * The run's graph, compiled once per workflow. A Flow run's workflow never changes: reduceFlow hands the same
 * `workflow` object on to the next state (it is not cloned), so the compiled graph is kept by that object.
 */
const graphs = new WeakMap<object, FlowGraph>()
export function graphOf(s: Pick<FlowRunState, 'workflow'>): FlowGraph {
  const w = s.workflow.graph
  let g = graphs.get(w)
  if (g === undefined) {
    g = compileGraph(w)
    graphs.set(w, g)
  }
  return g
}

class Tx {
  readonly s: FlowRunState
  readonly at: number
  readonly ctx: FlowContext
  readonly g: FlowGraph
  readonly effects: FlowEffect[] = []
  transition = false
  constructor(s: FlowRunState, at: number, ctx: FlowContext) {
    this.s = s
    this.at = at
    this.ctx = ctx
    this.g = graphOf(s)
  }
  eff(e: FlowEffect): void {
    this.effects.push(e)
  }
  emit(body: RunEventBody): void {
    this.effects.push({ t: 'emit', body })
  }
  req(r: FlowRequest): string {
    this.s.counters.req += 1
    const id = `r${this.s.counters.req}`
    this.s.requests[id] = r
    this.transition = true
    return id
  }
  reject(code: Extract<FlowEffect, { t: 'result' }>['code'], message: string): void {
    this.effects.push({ t: 'result', code, message })
  }
  note(text: string): void {
    if (!this.s.notes.includes(text)) this.s.notes.push(text)
  }
}

// ---- helpers ------------------------------------------------------------------------------------------------------

function freshStep(key: StepKey): StepState {
  return {
    key,
    status: 'queued',
    attempt: 0,
    spawnNo: 0,
    activeMs: 0,
    inFlightTools: [],
    asks: [],
    snagOpen: false,
    autoRetryUsed: false,
    meta: {},
  }
}

const nodeOf = (tx: Tx, id: string): WorkflowNode => tx.g.nodes.get(id) as WorkflowNode

/** The step key a node instance's bodies carry: an agent's role step; a check's round; any other node `preflight`. */
export function instStepKey(s: FlowRunState, inst: Pick<NodeInst, 'node' | 'kind'>): StepKey {
  const cfg = s.config.agents[inst.node]
  if (cfg !== undefined) return cfg.step
  const n = s.workflow.graph.nodes.find((x) => x.id === inst.node)
  if (n?.kind === 'check')
    return n.check === 'scan' ? 'scan' : n.check === 'verify-red' ? 'verify:red' : 'verify:1'
  return 'preflight'
}

function stepStatus(tx: Tx, inst: NodeInst, step: StepState | undefined = inst.step): void {
  const status = step?.status ?? inst.status
  const reason = step?.reason ?? inst.reason
  tx.emit({
    t: 'step-status',
    step: step?.key ?? instStepKey(tx.s, inst),
    attempt: step?.attempt ?? 0,
    status,
    node: inst.id,
    ...(reason !== undefined ? { reason } : {}),
    ...(status === 'paused' && inst.pause !== undefined ? { pause: inst.pause } : {}),
  })
  tx.transition = true
}

function setInst(tx: Tx, inst: NodeInst, status: PassStatus, reason?: string): void {
  inst.status = status
  if (reason !== undefined) inst.reason = reason
  if (status === 'running' && inst.startedAt === undefined) inst.startedAt = tx.at
  if (isTerminal(status) || status === 'failed') inst.endedAt = tx.at
  if (isTerminal(status)) {
    delete inst.wait
    delete inst.req
    delete inst.skipping
    clearRetries(tx, inst)
    for (const x of inst.sides ?? [])
      if (!isTerminal(x.status) && x.status !== 'failed' && x.step.proc?.live !== true) x.status = 'cancelled'
    dropCopies(tx, inst)
  }
  stepStatus(tx, inst)
}

/** Done: it leaves by `via` (default `out`). */
function doneInst(tx: Tx, inst: NodeInst, via?: string[]): void {
  if (via !== undefined) inst.via = via
  setInst(tx, inst, 'done')
}

/** Skipped but passed through (turned off, nothing to do, the user skipped it): what follows still runs. */
function passInst(tx: Tx, inst: NodeInst, reason: string): void {
  inst.via = [...handlesOfInst(tx, inst)]
  setInst(tx, inst, 'skipped', reason)
}

function handlesOfInst(tx: Tx, inst: NodeInst): readonly string[] {
  const n = nodeOf(tx, inst.node)
  if (n.kind === 'branch') return n.role === 'depth' ? ['full'] : ['no']
  if (n.kind === 'loop') return ['done']
  return ['out']
}

function openCard(tx: Tx, card: CardView, purpose: FlowCard['purpose'], inst?: NodeInst): void {
  tx.s.cards.push({ view: card, purpose, openedAt: tx.at, ...(inst !== undefined ? { inst: inst.id } : {}) })
  if (inst !== undefined) {
    inst.wait = 'card'
    inst.card = card.id
  }
  tx.emit({ t: 'card', card, state: 'open' })
  // A node's failure is told as a classic pass's. What a relaunch paused is told once for all runs (recovery.paused).
  if (purpose !== 'paused')
    tx.eff({
      t: 'notify',
      kind:
        purpose === 'node-failed'
          ? 'failed'
          : card.kind.startsWith('gate') || card.kind === 'flowGate'
            ? 'gate'
            : 'card',
      cardId: card.id,
    })
  tx.transition = true
}

function closeCard(tx: Tx, id: string, choiceId?: string): FlowCard | undefined {
  const i = tx.s.cards.findIndex((c) => c.view.id === id)
  if (i < 0) return undefined
  const [c] = tx.s.cards.splice(i, 1)
  if (c === undefined) return undefined
  tx.emit({ t: 'card', card: c.view, state: 'resolved', ...(choiceId !== undefined ? { choiceId } : {}) })
  if (c.inst !== undefined) {
    const inst = tx.s.insts[c.inst]
    if (inst !== undefined) {
      delete inst.card
      if (inst.wait === 'card') delete inst.wait
    }
  }
  tx.transition = true
  return c
}

function newCardId(tx: Tx, kind: CardView['kind']): string {
  tx.s.counters.card += 1
  return `${kind}-${tx.s.counters.card}`
}

/** A node as people read it: its label, its step's name, else (a custom agent or Best of node) its agent's name. */
export function flowNodeName(s: FlowRunState, node: string): string {
  const n = s.workflow.graph.nodes.find((x) => x.id === node)
  if (n === undefined) return node
  const custom = n.label === undefined && !('role' in n && n.role !== undefined)
  const agent = custom ? s.config.agents[node]?.agentName : undefined
  return agent ?? nodeName(n)
}
const nameOf = (tx: Tx, node: string): string => flowNodeName(tx.s, node)

/** The step (and its side) a spawn's events belong to; undefined when stale. */
function stepFor(tx: Tx, instId: InstId, side: number | undefined, spawnNo: number): StepState | undefined {
  const inst = tx.s.insts[instId]
  if (inst === undefined) return undefined
  const step = side === undefined ? inst.step : inst.sides?.[side]?.step
  if (step?.proc === undefined || step.proc.spawnNo !== spawnNo) return undefined
  return step
}

const timerKey = {
  hard: (key: string): string => `hard|${key}`,
  kill: (key: string, spawnNo: number): string => `kill|${key}|${spawnNo}`,
  ask: (key: string, requestId: string): string => `ask|${key}|${requestId}`,
  deny: (key: string, requestId: string): string => `deny|${key}|${requestId}`,
  retry: (key: string): string => `retry|${key}`,
}

/** Timers a sleep holds. Not a kill, nor a Deny you gave: they were decided, and go through whenever the machine runs. */
const heldAsleep = (id: string): boolean => !id.startsWith('kill|') && !id.startsWith('deny|')

function armTimer(tx: Tx, id: string, at: number): void {
  tx.s.timers[id] = at
  // Asleep: only recorded; the resume arms it.
  if (tx.s.suspendedAt !== undefined && heldAsleep(id)) return
  tx.eff({ t: 'timer', id, at })
}

function clearTimer(tx: Tx, id: string): void {
  if (tx.s.timers[id] === undefined) return
  delete tx.s.timers[id]
  tx.eff({ t: 'clearTimer', id })
}

function hardDue(tx: Tx, step: StepState): number {
  const t = tx.s.config.timeouts
  return (step.lastEventAt ?? tx.at) + t.hardKillMs + (step.inFlightTools.length > 0 ? t.toolStallMs : 0)
}

function armHard(tx: Tx, key: string, step: StepState): void {
  armTimer(tx, timerKey.hard(key), hardDue(tx, step))
}

function clearStepTimers(tx: Tx, key: string): void {
  for (const id of Object.keys(tx.s.timers)) {
    if (id === timerKey.hard(key) || ['kill', 'ask', 'deny'].some((kind) => id.startsWith(`${kind}|${key}|`)))
      clearTimer(tx, id)
  }
}

/** Forget the retries an instance (and its sides) waits for. */
function clearRetries(tx: Tx, inst: NodeInst): void {
  clearTimer(tx, timerKey.retry(procKey(inst.id)))
  inst.sides?.forEach((_, i) => clearTimer(tx, timerKey.retry(procKey(inst.id, i))))
}

// ---- findings -----------------------------------------------------------------------------------------------------

const toFinding = (f: FindingInput, source: FindingSource): Finding => ({
  id: f.id,
  n: f.n ?? 0,
  severity: f.severity,
  source: f.source ?? source,
  title: f.title,
  body: f.body,
  flags: [...(f.flags ?? [])],
  round: f.round ?? 1,
  ...(f.level !== undefined ? { level: f.level } : {}),
})

/** The open list again: every source merged (must first, numbered F1...), less what a re-check found resolved. */
function remerge(s: FlowRunState): void {
  const parts: ParsedSource[] = Object.entries(s.findings.bySource)
    .filter(([, list]) => list.length > 0)
    .map(([, list]) => ({
      source: list[0]?.source ?? 'review',
      parse: { status: 'ok', count: list.length, rawFile: '' },
      findings: list,
    }))
  const resolved = new Set(s.findings.resolved)
  s.findings.list = mergeFindings(parts)
    .filter((f) => !resolved.has(f.id))
    .map((f, i) => ({ ...f, n: i + 1 }))
}

/** A newer check, scan or review reported these again: what a re-check said before no longer holds. */
function reopen(s: FlowRunState, found: readonly Finding[]): void {
  const ids = new Set(found.map((f) => f.id))
  // mergeFindings numbers a repeated id (`<id>-2`).
  s.findings.resolved = s.findings.resolved.filter((id) => !ids.has(id) && !ids.has(id.replace(/-\d+$/, '')))
}

/**
 * What a re-check is asked about: what its Fix was given, less the failing checks once a check has run after that Fix
 * (the check itself says whether they pass now).
 */
function recheckGiven(s: FlowRunState, inst: NodeInst): Finding[] {
  const fix = fixBefore(s, inst)
  if (fix === undefined) return []
  const checked = s.order.slice(s.order.indexOf(fix.id) + 1).some((id) => {
    const x = s.insts[id]
    return x?.check !== undefined && isVerify(s, x.node)
  })
  return (fix.given ?? []).filter((f) => !checked || f.source !== 'verify')
}

/** A check node that runs the verify commands (not the red check, not the scan). */
function isVerify(s: FlowRunState, node: string): boolean {
  const n = s.workflow.graph.nodes.find((x) => x.id === node)
  return n?.kind === 'check' && n.check === 'verify'
}

function sourceOfRole(role: string): FindingSource {
  return role === 'review' || role === 'critic' || role === 'security' || role === 'acceptance'
    ? role
    : 'review'
}

// ---- the graph walk -----------------------------------------------------------------------------------------------

/** The loop entry and round a node runs in now; null when its loop is not in a round. */
function ctxOf(tx: Tx, node: string): { ctx?: string; round: number } | null {
  const loop = tx.g.loopOf.get(node)
  if (loop === undefined) return { round: 1 }
  const ls = tx.s.loops[loop]
  if (ls === undefined || ls.phase !== 'body' || ls.round < 1) return null
  return { ctx: `${loop}@${ls.entry}`, round: ls.round }
}

function instIn(tx: Tx, node: string, at: { ctx?: string; round: number }): NodeInst | undefined {
  for (let i = tx.s.order.length - 1; i >= 0; i--) {
    const x = tx.s.insts[tx.s.order[i] as InstId]
    if (x !== undefined && x.node === node && x.ctx === at.ctx && x.round === at.round) return x
  }
  return undefined
}

type EdgeState = 'pending' | 'taken' | 'dead'

function edgeState(tx: Tx, e: FlowEdge, target: { ctx?: string; round: number }): EdgeState {
  const from = nodeOf(tx, e.from)
  if (from.kind === 'loop' && e.handle === 'body') {
    const ls = tx.s.loops[from.id]
    return ls !== undefined && ls.phase === 'body' && `${from.id}@${ls.entry}` === target.ctx
      ? 'taken'
      : 'pending'
  }
  const sameLoop = tx.g.loopOf.get(e.from) !== undefined && tx.g.loopOf.get(e.from) === tx.g.loopOf.get(e.to)
  const src = sameLoop ? instIn(tx, e.from, target) : latestInst(tx.s, e.from)
  if (src === undefined) return 'pending'
  if (!isTerminal(src.status)) return 'pending'
  if (src.dead === true || src.status === 'cancelled') return 'dead'
  return (src.via ?? ['out']).includes(e.handle) ? 'taken' : 'dead'
}

function readiness(tx: Tx, node: WorkflowNode, at: { ctx?: string; round: number }): EdgeState {
  const ins = tx.g.ins.get(node.id) ?? []
  if (ins.length === 0) return node.kind === 'start' ? 'taken' : 'dead'
  const states = ins.map((e) => edgeState(tx, e, at))
  const taken = states.includes('taken')
  if (node.kind === 'join' && node.rule !== 'all') {
    if (taken) return 'taken'
    return states.every((x) => x === 'dead') ? 'dead' : 'pending'
  }
  if (states.includes('pending')) return 'pending'
  return taken ? 'taken' : 'dead'
}

function newInst(tx: Tx, node: WorkflowNode, at: { ctx?: string; round: number }): NodeInst {
  const n = tx.s.order.filter((id) => tx.s.insts[id]?.node === node.id).length + 1
  const inst: NodeInst = {
    id: `${node.id}#${n}`,
    node: node.id,
    n,
    round: at.round,
    ...(at.ctx !== undefined ? { ctx: at.ctx } : {}),
    kind: node.kind,
    status: 'queued',
    retried: false,
  }
  tx.s.insts[inst.id] = inst
  tx.s.order.push(inst.id)
  tx.transition = true
  return inst
}

const enabledOf = (tx: Tx, node: string): boolean => tx.s.config.enabled[node] !== false

/** Walk the graph until nothing more can begin now. */
function schedule(tx: Tx): void {
  const s = tx.s
  if (!s.started || s.lock !== 'held' || s.stop !== undefined || s.quitting === true) return
  // The run's base is recorded first (or known to have failed): the reviewers' diffs start there.
  if (Object.values(s.requests).some((r) => r.kind === 'snapshot' && r.edge === 'base')) return
  for (let guard = 0; guard < 10_000; guard++) {
    let changed = false
    for (const node of tx.g.nodes.values()) {
      const at = ctxOf(tx, node.id)
      if (at === null) continue
      const have = instIn(tx, node.id, at)
      if (have !== undefined) {
        if (node.kind === 'loop' && have.status === 'running' && loopRoundOver(tx, node.id)) {
          loopDecide(tx, node.id)
          changed = true
        }
        continue
      }
      const r = readiness(tx, node, at)
      if (r === 'pending') continue
      const inst = newInst(tx, node, at)
      if (r === 'dead') {
        inst.dead = true
        inst.via = []
        setInst(tx, inst, 'skipped', 'not on the path taken')
      } else startInst(tx, inst)
      changed = true
    }
    if (!changed) return
  }
}

// ---- loops --------------------------------------------------------------------------------------------------------

function loopRoundOver(tx: Tx, loop: string): boolean {
  const ls = tx.s.loops[loop]
  if (ls === undefined || ls.phase !== 'body') return false
  const at = { ctx: `${loop}@${ls.entry}`, round: ls.round }
  const tails = tx.g.back.get(loop) ?? []
  if (tails.length === 0) return true
  return tails.every((e) => {
    const src = instIn(tx, e.from, at)
    return src !== undefined && isTerminal(src.status)
  })
}

function startLoop(tx: Tx, inst: NodeInst): void {
  const node = nodeOf(tx, inst.node)
  if (node.kind !== 'loop') return
  const prev = tx.s.loops[node.id]
  tx.s.loops[node.id] = {
    inst: inst.id,
    entry: (prev?.entry ?? 0) + 1,
    round: 0,
    max: tx.s.config.loopMax[node.id] ?? 1,
    phase: 'body',
    startedAt: tx.at,
    costAtStart: tx.s.spentUsd ?? 0,
    openAtRound: openFindings(tx.s).length,
  }
  setInst(tx, inst, 'running')
  loopDecide(tx, node.id)
}

/**
 * Entering (round 0) or after a round: go round again, or leave by `done`. The body runs at least once; its nodes skip
 * what there is nothing to do for (a Fix with no open finding, a check of a folder unchanged since the last check, a
 * re-check of a Fix that did not run), so a loop entered with nothing to fix costs nothing.
 */
function loopDecide(tx: Tx, loop: string): void {
  const node = nodeOf(tx, loop)
  const ls = tx.s.loops[loop]
  if (node.kind !== 'loop' || ls === undefined) return
  const inst = tx.s.insts[ls.inst]
  if (inst === undefined) return
  const facts = { state: tx.s, at: tx.at }
  const open = openFindings(tx.s).length
  let stop: NonNullable<typeof ls.stop> | undefined
  if (ls.round === 0) stop = undefined
  else if (evaluate(node.until, facts)) stop = 'green'
  else if (evaluate(node.until, { ...facts, state: assumeRun(tx.s) })) {
    // Only a check whose commands did not run is in the way: no further round could change that.
    stop = 'no-progress'
    tx.note(FLOW_NOTE.loopNotRun(nameOf(tx, loop)))
  } else if (ls.round >= ls.max) stop = 'cap'
  else if (
    ls.round > 0 &&
    node.maxCostUsd !== undefined &&
    (tx.s.spentUsd ?? 0) - ls.costAtStart >= node.maxCostUsd
  )
    stop = 'budget'
  else if (ls.round > 0 && node.maxMinutes !== undefined && tx.at - ls.startedAt >= node.maxMinutes * 60_000)
    stop = 'time'
  else if (ls.round > 0 && node.stopOnNoProgress && open >= ls.openAtRound) stop = 'no-progress'
  if (stop !== undefined) {
    ls.phase = 'done'
    ls.stop = stop
    inst.took = stop
    doneInst(tx, inst, ['done'])
    return
  }
  ls.round += 1
  ls.openAtRound = open
  inst.took = `round ${ls.round}`
  tx.transition = true
}

/** The state as if every check that did not run had passed (and its findings were gone). */
function assumeRun(s: FlowRunState): FlowRunState {
  const open = Object.entries(s.checks).filter(([, c]) => unchecked(c))
  if (open.length === 0) return s
  // The open verify findings are the latest round's.
  const verify = s.verified !== undefined && unchecked(s.verified)
  return {
    ...s,
    checks: { ...s.checks, ...Object.fromEntries(open.map(([node, c]) => [node, { ...c, passed: true }])) },
    findings: verify
      ? { ...s.findings, list: s.findings.list.filter((f) => f.source !== 'verify') }
      : s.findings,
  }
}

// ---- starting a node ----------------------------------------------------------------------------------------------

function startInst(tx: Tx, inst: NodeInst): void {
  const node = nodeOf(tx, inst.node)
  const s = tx.s
  switch (node.kind) {
    case 'start':
    case 'end':
    case 'join':
      doneInst(tx, inst)
      if (node.kind === 'join' && node.rule === 'first') interruptOthers(tx, node.id, inst)
      return
    case 'branch': {
      const took =
        node.role === 'depth'
          ? s.config.depth
          : node.when !== undefined && evaluate(node.when, { state: s, at: tx.at })
            ? 'yes'
            : 'no'
      inst.took = took
      doneInst(tx, inst, [took])
      return
    }
    case 'loop':
      startLoop(tx, inst)
      return
    case 'agent': {
      if (!enabledOf(tx, node.id)) return passInst(tx, inst, 'off')
      const role = s.config.agents[node.id]?.role
      if (role === 'fix' && openFindings(s).length === 0) return passInst(tx, inst, 'nothing to fix')
      if (role === 'recheck' && recheckGiven(s, inst).length === 0)
        return passInst(tx, inst, 'nothing to check')
      launchAgent(tx, inst)
      return
    }
    case 'check':
      if (!enabledOf(tx, node.id)) return passInst(tx, inst, 'off')
      startCheck(tx, inst)
      return
    case 'gate':
      startGate(tx, inst)
      return
    case 'bestOf':
    case 'split':
      setInst(tx, inst, 'running')
      inst.wait = 'start-snap'
      inst.req = snapshotReq(tx, inst, 'start')
      return
  }
}

/** The agent a spawn uses: a Split node's planner (no side), a part's builder, or its merge agent; else the node's. */
function cfgOf(s: FlowRunState, inst: NodeInst, side?: number): FlowAgentConfig | undefined {
  if (inst.kind === 'split') {
    if (side === undefined) return s.config.agents[splitPlannerKey(inst.node)]
    if (side === inst.split?.mergeSide) return s.config.agents[splitMergerKey(inst.node)]
  }
  return s.config.agents[inst.node]
}

/**
 * A join that takes the first input: whatever else works towards it is stopped, and what has not begun never does. A
 * node that also leads somewhere else goes on.
 */
function interruptOthers(tx: Tx, join: string, winner: NodeInst): void {
  const only = leadsOnlyTo(tx.g, join)
  const at = { ...(winner.ctx !== undefined ? { ctx: winner.ctx } : {}), round: winner.round }
  // Loops first: the nodes of a stopped loop's body do not begin again.
  for (const id of [...tx.s.order].sort((a, b) => Number(isLoopInst(tx, b)) - Number(isLoopInst(tx, a)))) {
    const inst = tx.s.insts[id]
    if (inst !== undefined && only.has(inst.node) && !isTerminal(inst.status)) cancelInst(tx, inst)
  }
  for (const id of only) {
    const node = nodeOf(tx, id)
    if (tx.g.loopOf.get(id) !== tx.g.loopOf.get(join) || instIn(tx, id, at) !== undefined) continue
    const inst = newInst(tx, node, at)
    inst.dead = true
    inst.via = []
    setInst(tx, inst, 'skipped', FLOW_NOTE.firstWon)
  }
}

const isLoopInst = (tx: Tx, id: InstId): boolean => tx.s.insts[id]?.kind === 'loop'

/** The nodes every way out of which ends at `join` (in the join's own loop, when it repeats in one). */
function leadsOnlyTo(g: FlowGraph, join: string): Set<string> {
  const loop = g.loopOf.get(join)
  const found = new Set<string>()
  const todo = [join]
  while (todo.length > 0) {
    const id = todo.pop() as string
    for (const e of [...(g.ins.get(id) ?? []), ...(id !== join ? (g.back.get(id) ?? []) : [])]) {
      if (e.from === join || e.from === loop || found.has(e.from)) continue
      if (g.nodes.get(e.from)?.kind === 'start') continue
      found.add(e.from)
      todo.push(e.from)
    }
  }
  for (let changed = true; changed;) {
    changed = false
    for (const id of found) {
      if ((g.out.get(id) ?? []).every((e) => e.to === join || found.has(e.to))) continue
      found.delete(id)
      changed = true
    }
  }
  return found
}

/** Another input won: the instance's processes, requests, retries and card go; it is cancelled once nothing runs. */
function cancelInst(tx: Tx, inst: NodeInst): void {
  const s = tx.s
  if (inst.card !== undefined) closeCard(tx, inst.card)
  inst.reason = FLOW_NOTE.firstWon
  delete inst.wait
  clearRetries(tx, inst)
  if (inst.kind === 'loop') {
    const ls = s.loops[inst.node]
    if (ls !== undefined) ls.phase = 'done'
  }
  abortRequests(tx, inst.id)
  const live = liveProcs(s).filter((p) => p.inst.id === inst.id)
  if (live.length === 0) return setInst(tx, inst, 'cancelled', FLOW_NOTE.firstWon)
  for (const p of live) stopProc(tx, inst.id, p.side, p.step)
}

/** Stop the checks, scans and copies in flight, of one instance or of the run (their results still follow). */
function abortRequests(tx: Tx, inst?: InstId): void {
  for (const [req, r] of Object.entries(tx.s.requests)) {
    if (inst !== undefined && !('inst' in r && r.inst === inst)) continue
    if (r.kind === 'verify' || r.kind === 'scan' || r.kind === 'copy') tx.eff({ t: 'abort', req })
  }
}

function snapshotReq(tx: Tx, inst: NodeInst, edge: 'start' | 'end'): string {
  const req = tx.req({ kind: 'snapshot', inst: inst.id, edge })
  const base = tx.s.snaps.base
  tx.eff({
    t: 'snapshot',
    req,
    label: `flow-${inst.node}-${inst.n}-${edge === 'start' ? 's' : 'e'}`,
    ...(edge === 'end' && base !== undefined ? { changedFrom: base.commit } : {}),
  })
  return req
}

const isEditing = (tx: Tx, node: string): boolean => {
  const cfg = tx.s.config.agents[node]
  return cfg !== undefined && cfg.mode !== 'readonly' && !isReadonlyRole(cfg.role)
}

function launchAgent(tx: Tx, inst: NodeInst): void {
  inst.step ??= freshStep(tx.s.config.agents[inst.node]?.step ?? 'implement')
  if (inst.status !== 'running') setInst(tx, inst, 'running')
  if (isEditing(tx, inst.node) && inst.startSnap === undefined) {
    inst.wait = 'start-snap'
    inst.req = snapshotReq(tx, inst, 'start')
    return
  }
  spawnAgent(tx, inst)
}

/** The `{{diff}}` range of a spawn, as snapshot commits. */
function diffRange(tx: Tx, inst: NodeInst): { from?: string; to?: string; label: string } | undefined {
  const cfg = tx.s.config.agents[inst.node]
  const kind = cfg?.templateKind
  const s = tx.s
  if (kind === 'fix') {
    return {
      ...(s.snaps.base ? { from: s.snaps.base.commit } : {}),
      ...(inst.startSnap ? { to: inst.startSnap.commit } : {}),
      label: 'base..start',
    }
  }
  if (kind === 'recheck') {
    const fix = fixBefore(s, inst)
    return {
      ...(fix?.startSnap ? { from: fix.startSnap.commit } : {}),
      ...(fix?.endSnap ? { to: fix.endSnap.commit } : {}),
      label: 'fix',
    }
  }
  if (kind === 'review' || kind === 'critic' || kind === 'security' || kind === 'acceptance') {
    return {
      ...(s.snaps.base ? { from: s.snaps.base.commit } : {}),
      ...(s.snaps.latest ? { to: s.snaps.latest.commit } : {}),
      label: 'base..latest',
    }
  }
  return undefined
}

function spawnAgent(tx: Tx, inst: NodeInst, side?: number): void {
  const s = tx.s
  const cfg = cfgOf(s, inst, side)
  if (cfg === undefined) return
  const sideState = side !== undefined ? inst.sides?.[side] : undefined
  const step = side !== undefined ? sideState?.step : inst.step
  if (step === undefined) return
  s.counters.spawn += 1
  const stream = (s.counters.stream[step.key] ?? 0) + 1
  s.counters.stream[step.key] = stream
  step.spawnNo = s.counters.spawn
  step.attempt = stream
  step.status = 'running'
  step.startedAt ??= tx.at
  step.activeSince = tx.at
  step.lastEventAt = tx.at
  delete step.result
  delete step.failure
  delete step.reason
  delete step.endedAt
  step.asks = []
  step.inFlightTools = []
  const vendor = sideState?.vendor ?? cfg.vendor
  const model = sideState !== undefined ? sideState.model : cfg.model
  step.vendor = vendor
  step.model = model
  step.mode = cfg.mode
  const effort =
    side !== undefined && inst.kind === 'bestOf' ? s.config.sides[inst.node]?.[side]?.effort : cfg.effort
  if (effort !== undefined) step.effort = effort
  step.proc = { spawnNo: step.spawnNo, live: true, spawnedAt: tx.at, terminal: false }
  // Fix: what it is given (the re-check after it is asked about the same).
  if (cfg.templateKind === 'fix' && side === undefined) inst.given = openFindings(s)
  if (cfg.templateKind === 'recheck') inst.given = recheckGiven(s, inst)
  const launch: LaunchPlan = {}
  if (typeof cfg.session === 'object' && side === undefined) {
    const from = latestInst(s, cfg.session.continue)
    const sid = from?.step?.sessionId
    // A session that could not be resumed is not tried again.
    const lost = inst.failure?.category === 'resume_failed'
    if (sid !== undefined && !lost && from?.step?.vendor === vendor) launch.resume = { sessionId: sid }
    else launch.fresh = {}
  }
  const diff = side === undefined ? diffRange(tx, inst) : undefined
  tx.eff({
    t: 'spawn',
    inst: inst.id,
    ...(side !== undefined ? { side } : {}),
    spawnNo: step.spawnNo,
    attempt: step.attempt,
    step: cfg.step,
    vendor,
    model,
    ...(effort !== undefined ? { effort } : {}),
    mode: cfg.mode,
    launch,
    ...(diff !== undefined ? { diff } : {}),
    ...(sideState?.copyPath !== undefined ? { cwd: sideState.copyPath } : {}),
    ...(inst.kind === 'split'
      ? side === undefined
        ? { split: 'divide' as const }
        : side === inst.split?.mergeSide
          ? { split: 'merge' as const }
          : { split: 'part' as const, part: side }
      : {}),
  })
  inst.wait = side === undefined ? 'spawn' : 'sides'
  armHard(tx, procKey(inst.id, side), step)
  stepStatus(tx, inst, step)
}

function startCheck(tx: Tx, inst: NodeInst): void {
  const node = nodeOf(tx, inst.node)
  if (node.kind !== 'check') return
  setInst(tx, inst, 'running')
  const s = tx.s
  if (node.check === 'scan') {
    const from = s.snaps.base
    const to = s.snaps.latest
    if (from === undefined || to === undefined || from.commit === to.commit) {
      s.findings.bySource['scan'] = []
      remerge(s)
      inst.check = { passed: true, results: [] }
      s.checks[inst.node] = { inst: inst.id, passed: true, results: [] }
      doneInst(tx, inst)
      return
    }
    const req = tx.req({ kind: 'scan', inst: inst.id })
    inst.wait = 'scan'
    inst.req = req
    tx.eff({ t: 'scan', req, inst: inst.id, from: from.commit, to: to.commit })
    return
  }
  // The folder is as the last check left it: the same verdict, without running the commands again.
  const last = s.verified
  if (node.check === 'verify' && last !== undefined && last.commit === s.snaps.latest?.commit) {
    inst.check = { passed: last.passed, results: last.results }
    s.checks[inst.node] = { inst: inst.id, passed: last.passed, results: last.results }
    inst.via = ['out']
    setInst(tx, inst, 'skipped', 'no changes since the last check')
    return
  }
  const req = tx.req({ kind: 'verify', inst: inst.id })
  inst.wait = 'verify'
  inst.req = req
  tx.eff({ t: 'verify', req, inst: inst.id, round: `flow:${inst.node}-${inst.n}` })
}

function startGate(tx: Tx, inst: NodeInst): void {
  const node = nodeOf(tx, inst.node)
  if (node.kind !== 'gate') return
  const s = tx.s
  if (!enabledOf(tx, node.id)) return passInst(tx, inst, 'off')
  setInst(tx, inst, 'waiting')
  if (node.role === 'gate-plan') {
    if (s.plan === undefined) return passInst(tx, inst, 'no plan to check')
    openCard(tx, afterPlanGateCard(newCardId(tx, 'gate:afterPlan'), s.plan.text), 'plan', inst)
    return
  }
  if (node.role === 'gate-fix') {
    const open = openFindings(s)
    if (open.length === 0) return passInst(tx, inst, 'nothing to fix')
    openCard(
      tx,
      beforeFixGateCard(
        newCardId(tx, 'gate:beforeFix'),
        open,
        open.map((f) => f.id),
      ),
      'fix',
      inst,
    )
    return
  }
  const name = nameOf(tx, node.id)
  openCard(
    tx,
    {
      id: newCardId(tx, 'flowGate'),
      kind: 'flowGate',
      title: name,
      body: node.question ?? `Continue past ${name}?`,
      payload: { node: node.id, inst: inst.id },
      blocking: true,
      defaultChoice: FLOW_CHOICE.continue,
      choices: [
        { id: FLOW_CHOICE.continue, label: 'Continue', primary: true },
        { id: FLOW_CHOICE.stop, label: 'Stop run', danger: true },
      ],
    },
    'gate',
    inst,
  )
}

// ---- an agent's answer ------------------------------------------------------------------------------------------

function finishAgent(tx: Tx, inst: NodeInst): void {
  const s = tx.s
  const cfg = s.config.agents[inst.node]
  const text = inst.result ?? ''
  if (cfg === undefined) return doneInst(tx, inst)
  if (cfg.output === 'findings' && cfg.role !== 'recheck') {
    const parsed = parseFindings(text, sourceOfRole(cfg.role), { round: inst.round })
    // Nothing at all is not "no findings": the review did not happen.
    if (parsed.parse.status === 'empty') {
      const f: Failure = {
        category: 'stream_malformed',
        message: FLOW_NOTE.noFindingsAnswer,
        raw: '',
        classifiedBy: 'app',
      }
      if (inst.step !== undefined) {
        inst.step.status = 'failed'
        inst.step.failure = f
      }
      return failInst(tx, inst, f)
    }
    reopen(s, parsed.findings)
    s.findings.bySource[inst.node] = parsed.findings
  }
  const out: FlowRunState['outputs'][string] = { inst: inst.id, text }
  tx.eff({ t: 'writeOutput', inst: inst.id, text })
  switch (cfg.output) {
    case 'plan':
      s.plan = { text, original: text, edited: false }
      break
    case 'findings':
      if (cfg.role === 'recheck') {
        const given = inst.given ?? []
        const verdict = parseRecheck(
          text,
          given.map((f) => f.n),
        )
        for (const n of verdict.resolved) {
          const f = given.find((x) => x.n === n)
          if (f !== undefined && !s.findings.resolved.includes(f.id)) s.findings.resolved.push(f.id)
        }
      }
      remerge(s)
      break
    case 'json': {
      const json = jsonFromText(text) ?? tryJson(text)
      if (json !== undefined) out.json = json
      break
    }
    case 'questions': {
      s.outputs[inst.node] = out
      const parsed = parseClarify(text, s.config.clarifyQuestions)
      if (parsed.questions.length > 0 && !s.config.auto) {
        setInst(tx, inst, 'waiting')
        openCard(tx, clarifyCard(newCardId(tx, 'clarify'), { questions: parsed.questions }), 'clarify', inst)
        return
      }
      break
    }
    case 'research': {
      const parsed = parseResearch(text)
      if (parsed.result !== undefined) {
        s.research = { result: parsed.result }
        s.outputs[inst.node] = out
        if (!s.config.auto) {
          setInst(tx, inst, 'waiting')
          openCard(
            tx,
            researchCard(newCardId(tx, 'research'), {
              result: parsed.result,
              web: s.config.research?.web === true,
            }),
            'research',
            inst,
          )
          return
        }
        s.research.kept = researchForPlan(parsed.result, autoResearchChoice(parsed.result))
      }
      break
    }
    case 'acceptance':
    case 'none':
      break
  }
  s.outputs[inst.node] = out
  doneInst(tx, inst)
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

// ---- failures -----------------------------------------------------------------------------------------------------

function failureOf(
  step: StepState | undefined,
  exit?: Failure,
  fallback = 'The step stopped without an answer.',
): Failure {
  return step?.failure ?? exit ?? { category: 'unknown', message: fallback, raw: '', classifiedBy: 'app' }
}

/**
 * Failures the classic engine hands to self-heal or its own card instead of a retry. A Flow run has neither, so they
 * are tried once more, at once.
 */
const RETRY_AT_ONCE: ReadonlySet<FailureCategory> = new Set(['unknown', 'git_state', 'worktree_failed'])

/** How long to wait before the one automatic retry (the classic engine's policy); undefined: do not retry. */
function retryDelay(tx: Tx, failure: Failure, ranMs?: number): number | undefined {
  const d = retryPolicy(failure.category, failure, {
    now: tx.at,
    ...(ranMs !== undefined ? { ranMs } : {}),
  })
  if (d.auto) return d.delayMs
  return RETRY_AT_ONCE.has(failure.category) ? 0 : undefined
}

/** Try an instance (or one part of a Split) once more after its wait, which its row shows and Stop ends. */
function retryAfter(tx: Tx, inst: NodeInst, side: number | undefined, delayMs: number): void {
  if (delayMs <= 0) return retryNow(tx, inst, side)
  const reason = FLOW_NOTE.waiting(delayMs)
  const step = side === undefined ? inst.step : inst.sides?.[side]?.step
  if (step !== undefined) {
    step.status = 'running'
    step.reason = reason
  }
  if (side === undefined) {
    inst.wait = 'retry'
    delete inst.req
    setInst(tx, inst, 'running', reason)
  } else stepStatus(tx, inst, step)
  armTimer(tx, timerKey.retry(procKey(inst.id, side)), tx.at + delayMs)
}

function retryNow(tx: Tx, inst: NodeInst, side: number | undefined): void {
  const failure = side === undefined ? inst.failure : inst.sides?.[side]?.failure
  const part = side !== undefined ? inst.split?.parts[side]?.title : undefined
  const name = `${nameOf(tx, inst.node)}${part !== undefined ? ` (${part})` : ''}`
  tx.note(FLOW_NOTE.retried(name, failure?.message ?? 'no reason given'))
  if (side === undefined) restartInst(tx, inst)
  else spawnAgent(tx, inst, side)
}

/** One automatic retry where the failure allows it, then the node-failed card. */
function failInst(tx: Tx, inst: NodeInst, failure: Failure, ranMs?: number): void {
  const name = nameOf(tx, inst.node)
  inst.failure = failure
  dropCopies(tx, inst)
  const delay = inst.retried ? undefined : retryDelay(tx, failure, ranMs)
  if (delay !== undefined) {
    inst.retried = true
    retryAfter(tx, inst, undefined, delay)
    return
  }
  if (inst.step !== undefined) delete inst.step.reason
  setInst(tx, inst, 'failed', failure.message)
  openCard(
    tx,
    {
      id: newCardId(tx, 'nodeFailed'),
      kind: 'nodeFailed',
      title: `${name} failed`,
      body: failure.message,
      payload: { node: inst.node, inst: inst.id, category: failure.category },
      blocking: true,
      defaultChoice: FLOW_CHOICE.retry,
      choices: [
        { id: FLOW_CHOICE.retry, label: 'Retry', primary: true },
        { id: FLOW_CHOICE.skip, label: 'Skip node' },
        { id: FLOW_CHOICE.stop, label: 'Stop run', danger: true },
      ],
    },
    'node-failed',
    inst,
  )
}

/** Run the instance again from its start (a fresh session; an editing node keeps its start snapshot). */
function restartInst(tx: Tx, inst: NodeInst): void {
  delete inst.wait
  delete inst.req
  delete inst.pause
  delete inst.reason
  delete inst.skipping
  if (inst.step !== undefined) delete inst.step.reason
  inst.status = 'running'
  switch (inst.kind) {
    case 'agent':
      launchAgent(tx, inst)
      return
    case 'check':
      startCheck(tx, inst)
      return
    case 'bestOf':
    case 'split':
      dropCopies(tx, inst)
      inst.again = (inst.again ?? 0) + 1
      delete inst.sides
      delete inst.picked
      delete inst.split
      delete inst.step
      inst.wait = 'start-snap'
      inst.req = snapshotReq(tx, inst, 'start')
      setInst(tx, inst, 'running')
      return
    case 'start':
    case 'end':
    case 'gate':
    case 'branch':
    case 'join':
    case 'loop':
      startInst(tx, inst)
  }
}

/**
 * Hand back an instance's copies, each once, and only those nothing works in any more: the exit or result a busy copy
 * waits for comes back here. `lost`: also copies that were being made when Dim Factory closed.
 */
function dropCopies(tx: Tx, inst: NodeInst, lost = false): void {
  const requests = Object.values(tx.s.requests).filter((r) => 'inst' in r && r.inst === inst.id)
  if (requests.some((r) => r.kind === 'merge')) return
  const copies = (inst.sides ?? []).filter(
    (x, i) =>
      x.dropped !== true &&
      (x.copyPath !== undefined || lost) &&
      x.step.proc?.live !== true &&
      !requests.some((r) => 'side' in r && r.side === i),
  )
  if (copies.length === 0) return
  for (const x of copies) x.dropped = true
  tx.eff({
    t: 'dropCopies',
    copies: copies.map((x) => ({
      copyId: x.copyId,
      ...(x.copyPath !== undefined ? { path: x.copyPath } : {}),
    })),
  })
}

/** A copy's name: the run, the node, its instance, the attempt (from the second on), then the side. */
function copyIdOf(tx: Tx, inst: NodeInst, side: string): string {
  const again = inst.again !== undefined ? `.r${inst.again + 1}` : ''
  return `${tx.s.runId}.${inst.node}.${inst.n}${again}.${side}`
}

// ---- processes ----------------------------------------------------------------------------------------------------

function stopProc(tx: Tx, instId: InstId, side: number | undefined, step: StepState): void {
  const spawnNo = step.proc?.spawnNo
  if (spawnNo === undefined || step.proc?.live !== true) return
  tx.eff({ t: 'interrupt', inst: instId, ...(side !== undefined ? { side } : {}), spawnNo })
  armTimer(tx, timerKey.kill(procKey(instId, side), spawnNo), tx.at + KILL_GRACE_MS)
}

/** Every live process of the run, by instance and side. */
function liveProcs(s: FlowRunState): { inst: NodeInst; side?: number; step: StepState }[] {
  const out: { inst: NodeInst; side?: number; step: StepState }[] = []
  for (const id of s.order) {
    const inst = s.insts[id]
    if (inst === undefined) continue
    if (inst.step?.proc?.live === true) out.push({ inst, step: inst.step })
    inst.sides?.forEach((x, i) => {
      if (x.step.proc?.live === true) out.push({ inst, side: i, step: x.step })
    })
  }
  return out
}

function onAdapter(tx: Tx, ev: Extract<FlowEvent, { t: 'adapter' }>): void {
  const step = stepFor(tx, ev.inst, ev.side, ev.spawnNo)
  const inst = tx.s.insts[ev.inst]
  if (step === undefined || inst === undefined || step.proc?.live !== true) return
  const key = procKey(ev.inst, ev.side)
  step.lastEventAt = tx.at
  tx.emit({ t: 'ev', step: step.key, attempt: step.attempt, ev: ev.ev, node: ev.inst })
  const e = ev.ev
  switch (e.type) {
    case 'text':
      return
    case 'tool': {
      const id = e.id ?? e.name
      if (e.phase === 'start' && !step.inFlightTools.includes(id)) step.inFlightTools.push(id)
      else if (e.phase === 'end') step.inFlightTools = step.inFlightTools.filter((x) => x !== id)
      armHard(tx, key, step)
      return
    }
    case 'session':
      recordSession(tx, step, e.id)
      return
    case 'ask': {
      if (step.asks.some((a) => a.requestId === e.requestId)) return
      step.asks.push({
        requestId: e.requestId,
        kind: e.kind,
        detail: e.detail,
        ...(e.reason !== undefined ? { reason: e.reason } : {}),
        expiresAt: e.expiresAt,
        allowSession: e.allowSession,
        ...(e.defaultToNo !== undefined ? { defaultToNo: e.defaultToNo } : {}),
        raisedAt: tx.at,
      })
      step.status = 'waiting'
      clearTimer(tx, timerKey.hard(key))
      armTimer(tx, timerKey.ask(key, e.requestId), e.expiresAt)
      tx.eff({ t: 'notify', kind: 'ask', requestId: e.requestId })
      stepStatus(tx, inst, step)
      return
    }
    case 'done': {
      step.result = e.result
      if (e.usage !== undefined) addUsage(tx, step, e.usage)
      step.proc.terminal = true
      clearTimer(tx, timerKey.hard(key))
      armTimer(tx, timerKey.kill(key, ev.spawnNo), tx.at + EXIT_GRACE_MS)
      tx.transition = true
      return
    }
    case 'error': {
      if (!e.fatal) return
      step.failure = {
        category: e.category ?? 'unknown',
        message: e.message,
        raw: e.raw,
        classifiedBy: e.classifiedBy ?? 'app',
        ...(e.resetsAt !== undefined ? { resetsAt: e.resetsAt } : {}),
        ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
      }
      step.proc.terminal = true
      clearTimer(tx, timerKey.hard(key))
      armTimer(tx, timerKey.kill(key, ev.spawnNo), tx.at + EXIT_GRACE_MS)
      tx.transition = true
      return
    }
  }
}

function addUsage(tx: Tx, step: StepState, usage: NonNullable<StepState['usage']>): void {
  step.usage = usage
  const approx = step.usageApprox === true
  const cost =
    tx.ctx.cost?.({
      step: step.key as Parameters<NonNullable<FlowContext['cost']>>[0]['step'],
      vendor: step.vendor ?? '',
      model: step.model ?? null,
      usage,
      usageApprox: approx,
      at: tx.at,
    }) ??
    (usage.costUsd !== undefined && !approx
      ? { usd: usage.costUsd, basis: 'vendor' as const, apiEquivalent: false }
      : { usd: null, basis: 'none' as const, apiEquivalent: false })
  step.cost = cost
  const tokens = usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
  tx.s.tokens += tokens
  if (cost.usd !== null) tx.s.spentUsd = (tx.s.spentUsd ?? 0) + cost.usd
  tx.emit({ t: 'usage', step: step.key, attempt: step.attempt, usage, costBasis: cost.basis })
}

function recordSession(tx: Tx, step: StepState, sessionId: string, cwd?: string): void {
  if (sessionId === '') return
  step.sessionId = sessionId
  tx.s.sessions[sessionId] = {
    vendor: step.vendor ?? '',
    step: step.key,
    ...(cwd !== undefined ? { cwd } : {}),
  }
  tx.transition = true
}

function onSignal(tx: Tx, ev: Extract<FlowEvent, { t: 'signal' }>): void {
  const step = stepFor(tx, ev.inst, ev.side, ev.spawnNo)
  const inst = tx.s.insts[ev.inst]
  if (step === undefined || inst === undefined || step.proc?.live !== true) return
  const sig = ev.signal
  const key = procKey(ev.inst, ev.side)
  switch (sig.type) {
    case 'liveness':
      step.lastEventAt = tx.at
      armHard(tx, key, step)
      return
    case 'ask-withdrawn': {
      if (!step.asks.some((a) => a.requestId === sig.requestId)) return
      tx.emit({ t: 'ask-resolved', step: step.key, requestId: sig.requestId, by: 'vendor-cancel' })
      removeAsk(tx, inst, key, step, sig.requestId)
      return
    }
    case 'allow-rule':
      tx.s.allowRules.push(sig.rule)
      tx.transition = true
      return
    case 'auto-answered':
      tx.emit({
        t: 'auto-answered',
        step: step.key,
        attempt: step.attempt,
        requestId: sig.requestId,
        tool: sig.tool,
        decision: sig.decision,
        why: sig.why,
      })
      return
    case 'meta':
      step.meta[sig.key] = sig.value
      if (sig.key === 'usageApprox' && sig.value === true) step.usageApprox = true
      return
    // The context meter, compactions, a captured plan, a shell command, a guardrail's refusal: the classic engine's.
    case 'waiting':
    case 'context':
    case 'compaction':
    case 'context-breakdown':
    case 'subagent-tokens':
    case 'plan-captured':
    case 'shell-command':
    case 'guardrail-blocked':
      return
  }
}

function onExit(tx: Tx, ev: Extract<FlowEvent, { t: 'exit' }>): void {
  const s = tx.s
  const inst = s.insts[ev.inst]
  const step = stepFor(tx, ev.inst, ev.side, ev.spawnNo)
  if (inst === undefined || step === undefined || step.proc === undefined || !step.proc.live) return
  const key = procKey(ev.inst, ev.side)
  step.proc.live = false
  if (step.activeSince !== undefined) step.activeMs += Math.max(0, tx.at - step.activeSince)
  delete step.activeSince
  step.endedAt = tx.at
  clearStepTimers(tx, key)
  for (const a of step.asks)
    tx.emit({ t: 'ask-resolved', step: step.key, requestId: a.requestId, by: 'stop' })
  step.asks = []
  tx.transition = true
  const ok = step.result !== undefined && step.failure === undefined
  // Stop, quit and a first-wins join end the pass where it is.
  if (s.stop !== undefined) {
    step.status = 'cancelled'
    if (ev.side === undefined && !isTerminal(inst.status))
      setInst(tx, inst, 'cancelled', 'You stopped the run')
    else {
      stepStatus(tx, inst, step)
      if (isTerminal(inst.status)) dropCopies(tx, inst)
      else halted(tx, inst)
    }
    return
  }
  if (inst.reason === FLOW_NOTE.firstWon) {
    step.status = 'cancelled'
    if ((inst.sides ?? []).some((x) => x.step.proc?.live === true)) stepStatus(tx, inst, step)
    else setInst(tx, inst, 'cancelled', FLOW_NOTE.firstWon)
    return
  }
  if (s.quitting === true || inst.status === 'paused') {
    step.status = 'paused'
    inst.pause = 'interrupted-by-quit'
    if (ev.side === undefined) setInst(tx, inst, 'paused')
    else {
      const side = inst.sides?.[ev.side]
      if (side !== undefined) side.status = 'paused'
      inst.status = 'paused'
      stepStatus(tx, inst, step)
    }
    return
  }
  if (ev.cumulative !== undefined && step.usage === undefined) addUsage(tx, step, ev.cumulative)
  if (ev.side !== undefined) return sideExit(tx, inst, ev.side, ok, failureOf(step, ev.failure), ev.ranMs)
  if (inst.kind === 'split' && ok) {
    step.status = 'done'
    if (step.result !== undefined) inst.result = step.result
    stepStatus(tx, inst, step)
    divided(tx, inst)
    return
  }
  if (ok) {
    step.status = 'done'
    if (step.result !== undefined) inst.result = step.result
    stepStatus(tx, inst, step)
    if (isEditing(tx, inst.node)) {
      inst.wait = 'end-snap'
      inst.req = snapshotReq(tx, inst, 'end')
      return
    }
    finishAgent(tx, inst)
    return
  }
  const f = failureOf(step, ev.failure, `The pass ended (exit code ${ev.code ?? 'none'}) without an answer.`)
  step.status = 'failed'
  step.failure = f
  stepStatus(tx, inst, step)
  failInst(tx, inst, f, ev.ranMs)
}

// ---- Best of ------------------------------------------------------------------------------------------------------

function startSides(tx: Tx, inst: NodeInst): void {
  const s = tx.s
  const tree = inst.startSnap?.tree
  const sides = s.config.sides[inst.node] ?? []
  const cfg = s.config.agents[inst.node]
  if (tree === undefined || cfg === undefined || sides.length === 0) {
    failInst(tx, inst, {
      category: 'snapshot_failed',
      message: 'The folder could not be recorded for the copies.',
      raw: '',
      classifiedBy: 'app',
    })
    return
  }
  inst.sides = sides.map((x, i): SideState => ({
    vendor: x.vendor,
    model: x.model,
    copyId: copyIdOf(tx, inst, String(i + 1)),
    status: 'queued',
    step: freshStep(cfg.step),
  }))
  inst.wait = 'copies'
  inst.sides.forEach((side, i) => {
    const req = tx.req({ kind: 'copy', inst: inst.id, side: i })
    tx.eff({ t: 'copy', req, inst: inst.id, side: i, copyId: side.copyId, tree })
  })
}

function sideExit(tx: Tx, inst: NodeInst, i: number, ok: boolean, failure: Failure, ranMs: number): void {
  const side = inst.sides?.[i]
  if (side === undefined) return
  if (ok) {
    side.step.status = 'done'
    stepStatus(tx, inst, side.step)
    side.status = 'running'
    const req = tx.req({ kind: 'snapshot', inst: inst.id, edge: 'side-end', side: i })
    // The merge agent's changes are counted from the merged files, a side's from its start.
    const from = (i === inst.split?.mergeSide ? inst.split.mergedSnap : undefined) ?? side.base
    tx.eff({
      t: 'snapshot',
      req,
      label: 'flow-side-end',
      side: { inst: inst.id, i },
      ...(from !== undefined ? { changedFrom: from.commit } : {}),
    })
    return
  }
  side.step.status = 'failed'
  side.step.failure = failure
  side.failure = failure
  stepStatus(tx, inst, side.step)
  // A Split needs every part, so one that failed is tried once more in its copy (a Best of has the other sides).
  const node = nodeOf(tx, inst.node)
  const spent = node.kind === 'split' && node.maxCostUsd !== undefined && splitSpend(inst) >= node.maxCostUsd
  const delay =
    node.kind !== 'split' || side.retried === true || spent ? undefined : retryDelay(tx, failure, ranMs)
  if (delay !== undefined) {
    side.retried = true
    retryAfter(tx, inst, i, delay)
    return
  }
  side.status = 'failed'
  sidesNext(tx, inst)
}

/** A side or part is over: Best of picks once every side is; Split starts the next part, then merges. */
function sidesNext(tx: Tx, inst: NodeInst): void {
  if (inst.kind === 'split') splitNext(tx, inst)
  else bestOfNext(tx, inst)
}

/** Once every side is over: check them (pick by checks) or ask, then keep the winner. */
function bestOfNext(tx: Tx, inst: NodeInst): void {
  const node = nodeOf(tx, inst.node)
  const sides = inst.sides ?? []
  if (node.kind !== 'bestOf') return
  if (sides.some((x) => x.status === 'queued' || x.status === 'running')) return
  const done = sides.map((x, i) => ({ x, i })).filter(({ x }) => x.status === 'done' && x.end !== undefined)
  if (done.length === 0) {
    failInst(
      tx,
      inst,
      sides.find((x) => x.failure !== undefined)?.failure ?? {
        category: 'unknown',
        message: 'No side of the Best of node finished.',
        raw: '',
        classifiedBy: 'app',
      },
    )
    return
  }
  if (node.pick === 'checks' || tx.s.config.auto) {
    const unchecked = done.filter(({ x }) => x.passed === undefined)
    if (unchecked.length > 0) {
      if (inst.wait === 'side-checks') return
      inst.wait = 'side-checks'
      for (const { i } of unchecked) {
        const req = tx.req({ kind: 'verify', inst: inst.id, side: i })
        tx.eff({ t: 'verify', req, inst: inst.id, round: `flow:${inst.node}-${inst.n}-${i + 1}`, side: i })
      }
      return
    }
    const best = [...done].sort(
      (a, b) =>
        Number(b.x.passed === true) - Number(a.x.passed === true) ||
        (a.x.failed ?? 0) - (b.x.failed ?? 0) ||
        (a.x.step.cost?.usd ?? 0) - (b.x.step.cost?.usd ?? 0) ||
        a.i - b.i,
    )[0]
    if (best !== undefined) adopt(tx, inst, best.i)
    return
  }
  if (inst.wait === 'card') return
  const name = nameOf(tx, inst.node)
  setInst(tx, inst, 'waiting')
  openCard(
    tx,
    {
      id: newCardId(tx, 'bestOfPick'),
      kind: 'bestOfPick',
      title: `${name}: which side to keep?`,
      body: done
        .map(({ x, i }) => {
          const files = x.files ?? []
          return `Side ${i + 1} (${x.vendor}${x.model !== null ? ` ${x.model}` : ''}): ${files.length === 0 ? 'no files changed' : files.slice(0, 20).join(', ')}`
        })
        .join('\n'),
      payload: {
        node: inst.node,
        inst: inst.id,
        sides: done.map(({ x, i }) => ({ side: i, vendor: x.vendor, files: x.files ?? [] })),
      },
      blocking: true,
      choices: [
        ...done.map(({ x, i }) => ({
          id: `side-${i + 1}`,
          label: `Keep side ${i + 1} (${x.vendor})`,
          ...(i === done[0]?.i ? { primary: true } : {}),
        })),
        { id: FLOW_CHOICE.stop, label: 'Stop run', danger: true },
      ],
    },
    'pick',
    inst,
  )
}

function adopt(tx: Tx, inst: NodeInst, i: number): void {
  const side = inst.sides?.[i]
  const tree = inst.startSnap?.tree
  if (
    side?.base === undefined ||
    side.end === undefined ||
    side.copyPath === undefined ||
    tree === undefined
  ) {
    failInst(tx, inst, {
      category: 'unknown',
      message: 'The kept side could not be read.',
      raw: '',
      classifiedBy: 'app',
    })
    return
  }
  inst.picked = i
  inst.wait = 'adopt'
  const req = tx.req({ kind: 'adopt', inst: inst.id, side: i })
  inst.req = req
  tx.eff({
    t: 'adopt',
    req,
    inst: inst.id,
    side: i,
    copyId: side.copyId,
    copyPath: side.copyPath,
    tree,
    from: side.base.commit,
    to: side.end.commit,
  })
}

// ---- Split --------------------------------------------------------------------------------------------------------

/** The planner divides the task (read-only, in the folder; its answer is the parts). */
function startDivide(tx: Tx, inst: NodeInst): void {
  const cfg = cfgOf(tx.s, inst)
  if (cfg === undefined || inst.startSnap === undefined) {
    failInst(tx, inst, failureOf(undefined, undefined, 'The Split node has no planner.'))
    return
  }
  inst.step = freshStep(cfg.step)
  spawnAgent(tx, inst)
  inst.wait = 'divide'
}

/** The parts in a planner's answer (title, goal, files, what to leave alone), at most `max`; none when unreadable. */
export function parseSplitParts(text: string, max: number): SplitPart[] {
  const json = jsonFromText(text) ?? tryJson(text)
  const list = (json as { parts?: unknown } | null | undefined)?.parts
  if (!Array.isArray(list)) return []
  const strings = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
      : []
  const parts: SplitPart[] = []
  for (const p of list) {
    if (typeof p !== 'object' || p === null) continue
    const r = p as Record<string, unknown>
    const goal = typeof r['goal'] === 'string' ? r['goal'].trim() : ''
    if (goal === '') continue
    const named = typeof r['title'] === 'string' ? r['title'].trim() : ''
    parts.push({
      title: named !== '' ? named : `Part ${parts.length + 1}`,
      goal,
      files: strings(r['files']),
      keep: strings(r['keep']),
    })
  }
  return parts.slice(0, Math.min(max, SPLIT_PARTS_MAX))
}

/** The planner answered: a copy per part (fewer than two parts: the whole task as one). */
function divided(tx: Tx, inst: NodeInst): void {
  const s = tx.s
  const node = nodeOf(tx, inst.node)
  const cfg = s.config.agents[inst.node]
  const tree = inst.startSnap?.tree
  if (node.kind !== 'split' || cfg === undefined || tree === undefined) {
    failInst(tx, inst, failureOf(undefined, undefined, 'The Split node has no builder.'))
    return
  }
  let parts = parseSplitParts(inst.result ?? '', node.maxParts)
  const whole = parts.length < 2
  if (whole) {
    parts = [{ title: 'The whole task', goal: s.task, files: [], keep: [] }]
    tx.note(FLOW_NOTE.splitWhole(nameOf(tx, inst.node)))
  }
  inst.split = { parts, ...(whole ? { whole: true } : {}) }
  s.outputs[inst.node] = { inst: inst.id, text: inst.result ?? '', json: { parts } }
  inst.sides = parts.map((_, i): SideState => ({
    vendor: cfg.vendor,
    model: cfg.model,
    copyId: copyIdOf(tx, inst, `p${i + 1}`),
    status: 'queued',
    step: freshStep(cfg.step),
  }))
  inst.wait = 'copies'
  inst.sides.forEach((side, i) => {
    const req = tx.req({ kind: 'copy', inst: inst.id, side: i })
    tx.eff({ t: 'copy', req, inst: inst.id, side: i, copyId: side.copyId, tree })
  })
}

/** A Split copy is made: a part waits for the others' copies; the merge copy gets the merged files. */
function splitCopied(tx: Tx, inst: NodeInst, i: number): void {
  const s = tx.s
  const sp = inst.split
  const side = inst.sides?.[i]
  if (sp === undefined || side === undefined) return
  if (i === sp.mergeSide) {
    const tree = inst.startSnap?.tree
    if (side.copyPath === undefined || sp.merge === undefined || tree === undefined) {
      failInst(tx, inst, side.failure ?? failureOf(undefined, undefined, 'The merge copy could not be made.'))
      return
    }
    inst.wait = 'fill'
    const req = tx.req({ kind: 'fill', inst: inst.id, side: i })
    inst.req = req
    tx.eff({
      t: 'fill',
      req,
      inst: inst.id,
      side: i,
      copyId: side.copyId,
      copyPath: side.copyPath,
      from: tree,
      to: sp.merge.tree,
    })
    return
  }
  if (Object.values(s.requests).some((x) => x.kind === 'copy' && x.inst === inst.id)) return
  const parts = (inst.sides ?? []).slice(0, sp.parts.length)
  if (!parts.some((x) => x.copyPath !== undefined)) {
    failInst(tx, inst, side.failure ?? failureOf(undefined))
    return
  }
  splitNext(tx, inst)
}

/** What the node's passes spent so far (USD). */
function splitSpend(inst: NodeInst): number {
  const steps = [inst.step, ...(inst.sides ?? []).map((x) => x.step)]
  return steps.reduce((sum, st) => sum + (st?.cost?.usd ?? 0), 0)
}

/** Every path a merged part conflicted on. */
function conflictPaths(inst: NodeInst): string[] {
  return [...new Set((inst.split?.merge?.conflicts ?? []).flatMap((c) => c.paths))]
}

/**
 * The next Split step: start queued parts up to `concurrency` (none past the cost limit), then the parts' checks one
 * copy at a time (copies share ports and services), then the merge; after the merge agent, its own checks.
 */
function splitNext(tx: Tx, inst: NodeInst): void {
  const s = tx.s
  const node = nodeOf(tx, inst.node)
  const sp = inst.split
  const sides = inst.sides ?? []
  if (node.kind !== 'split' || sp === undefined) return
  if (sp.mergeSide !== undefined) {
    const m = sides[sp.mergeSide]
    if (m === undefined || m.status === 'queued' || m.status === 'running') return
    if (m.status !== 'done' || m.end === undefined || m.copyPath === undefined) {
      splitTrouble(tx, inst, m.failure?.message ?? 'The merge agent did not finish.')
      return
    }
    const allowed = new Set(conflictPaths(inst))
    const beyond = (m.files ?? []).filter((f) => !allowed.has(f))
    if (beyond.length > 0) {
      sp.unsettled = beyond
      splitTrouble(
        tx,
        inst,
        `The merge agent changed files outside the conflicts: ${beyond.slice(0, 10).join(', ')}.`,
      )
      return
    }
    inst.wait = 'markers'
    const req = tx.req({ kind: 'markers', inst: inst.id, side: sp.mergeSide })
    inst.req = req
    tx.eff({
      t: 'markers',
      req,
      inst: inst.id,
      side: sp.mergeSide,
      copyPath: m.copyPath,
      paths: [...allowed],
    })
    return
  }
  const parts = sides.slice(0, sp.parts.length)
  let room = (node.concurrency ?? parts.length) - parts.filter((x) => x.status === 'running').length
  for (const [i, x] of parts.entries()) {
    if (room <= 0) break
    if (x.status !== 'queued' || x.copyPath === undefined) continue
    if (node.maxCostUsd !== undefined && splitSpend(inst) >= node.maxCostUsd) {
      x.status = 'skipped'
      tx.note(FLOW_NOTE.splitBudget(nameOf(tx, inst.node)))
      continue
    }
    x.status = 'running'
    spawnAgent(tx, inst, i)
    room -= 1
  }
  if (parts.some((x) => x.status === 'queued' || x.status === 'running')) {
    inst.wait = 'sides'
    return
  }
  const kept = parts.map((x, i) => ({ x, i })).filter(({ i }) => sp.leftOut?.includes(i) !== true)
  const done = kept.filter(({ x }) => x.status === 'done' && x.end !== undefined)
  if (done.length === 0) {
    failInst(
      tx,
      inst,
      parts.find((x) => x.failure !== undefined)?.failure ??
        failureOf(undefined, undefined, 'No part of the Split node finished.'),
    )
    return
  }
  const broken = kept.filter(({ x }) => x.status === 'failed')
  if (broken.length > 0) {
    const why = broken.map(({ x, i }) => `${partTitle(sp, i)} failed (${x.failure?.message ?? 'no answer'}).`)
    splitWithout(tx, inst, 'failed', broken, why.join(' '))
    return
  }
  if (node.partChecks === 'serial') {
    if (Object.values(s.requests).some((r) => r.kind === 'verify' && r.inst === inst.id)) return
    const next = done.find(({ x }) => x.passed === undefined)
    if (next !== undefined) {
      inst.wait = 'side-checks'
      const req = tx.req({ kind: 'verify', inst: inst.id, side: next.i })
      tx.eff({
        t: 'verify',
        req,
        inst: inst.id,
        round: `flow:${inst.node}-${inst.n}-p${next.i + 1}`,
        side: next.i,
      })
      return
    }
    // A part can fail its checks only because the others are missing, so leaving it out is asked, never assumed.
    const red = done.filter(({ x }) => x.passed === false && (x.failed ?? 0) > 0)
    if (red.length > 0 && sp.anyway !== true) {
      const why = `The checks failed for ${red.map(({ i }) => partTitle(sp, i)).join('; ')}.`
      if (red.length < done.length && !s.config.auto) {
        splitWithout(tx, inst, 'checks', red, why)
        return
      }
      sp.anyway = true
      tx.note(FLOW_NOTE.splitChecks(nameOf(tx, inst.node), why))
    }
  }
  const base = inst.startSnap?.tree
  if (base === undefined) {
    failInst(tx, inst, failureOf(undefined, undefined, 'The folder before the Split node was not recorded.'))
    return
  }
  inst.wait = 'merge'
  const req = tx.req({ kind: 'merge', inst: inst.id })
  inst.req = req
  tx.eff({
    t: 'merge',
    req,
    inst: inst.id,
    base,
    parts: done.map(({ x, i }) => ({
      part: i,
      copyId: x.copyId,
      copyPath: x.copyPath as string,
      tree: (x.end as NonNullable<SideState['end']>).tree,
    })),
    onConflict: sp.skipping === true ? 'skip' : 'markers',
  })
}

/** The parts are merged: a copy at the start receives the merged files. */
function onMerge(tx: Tx, ev: Extract<FlowEvent, { t: 'merge-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'merge') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  const sp = inst.split
  const merger = s.config.agents[splitMergerKey(inst.node)] ?? s.config.agents[inst.node]
  const tree = inst.startSnap?.tree
  if (ev.failure !== undefined || ev.tree === undefined || sp === undefined || merger === undefined) {
    failInst(tx, inst, ev.failure ?? failureOf(undefined, undefined, 'The parts could not be merged.'))
    return
  }
  if ((ev.merged ?? []).length === 0 || tree === undefined) {
    failInst(tx, inst, failureOf(undefined, undefined, 'No part could be merged.'))
    return
  }
  const skipped = ev.skipped ?? []
  if (sp.skipping !== true && skipped.length > 0) {
    const why = skipped.map((i) => {
      const paths = ev.left?.find((x) => x.part === i)?.paths ?? []
      const where = paths.length > 0 ? ` (${paths.slice(0, 10).join(', ')})` : ''
      return `${partTitle(sp, i)} could not be merged with the others${where}.`
    })
    splitWithout(
      tx,
      inst,
      'merge',
      skipped.map((i) => ({ i })),
      why.join(' '),
    )
    return
  }
  sp.merge = {
    tree: ev.tree,
    merged: ev.merged ?? [],
    skipped,
    conflicts: ev.conflicts ?? [],
  }
  const sides = inst.sides ?? []
  const i = sides.length
  const copyId = copyIdOf(tx, inst, `merge${sp.skipping === true ? '-2' : ''}`)
  sides.push({
    vendor: merger.vendor,
    model: merger.model,
    copyId,
    status: 'queued',
    step: freshStep(merger.step),
  })
  inst.sides = sides
  sp.mergeSide = i
  inst.wait = 'copies'
  const req = tx.req({ kind: 'copy', inst: inst.id, side: i })
  tx.eff({ t: 'copy', req, inst: inst.id, side: i, copyId, tree })
}

/** The merged files are in the merge copy: write them in (no conflicts), or settle the conflicts first. */
function onFill(tx: Tx, ev: Extract<FlowEvent, { t: 'fill-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'fill') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  const node = nodeOf(tx, inst.node)
  const sp = inst.split
  const m = inst.sides?.[r.side]
  if (node.kind !== 'split' || sp === undefined || m === undefined) return
  if (ev.failure !== undefined || ev.ref === undefined) {
    failInst(
      tx,
      inst,
      ev.failure ?? failureOf(undefined, undefined, 'The merged files could not be written.'),
    )
    return
  }
  sp.mergedSnap = ev.ref
  if (conflictPaths(inst).length === 0) {
    m.end = ev.ref
    m.status = 'done'
    adopt(tx, inst, r.side)
    return
  }
  if (node.onConflict === 'merge-agent') {
    m.status = 'running'
    spawnAgent(tx, inst, r.side)
    return
  }
  splitTrouble(tx, inst, 'Two parts changed the same lines.')
}

/** After the merge agent: no conflict markers left means the merge goes into the folder. */
function onMarkers(tx: Tx, ev: Extract<FlowEvent, { t: 'markers-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'markers') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  const sp = inst.split
  if (sp === undefined) return
  if (ev.failure !== undefined || ev.paths.length > 0) {
    sp.unsettled = ev.paths
    const where = ev.paths.slice(0, 10).join(', ')
    splitTrouble(tx, inst, ev.failure?.message ?? `Conflict markers are still in: ${where}.`)
    return
  }
  adopt(tx, inst, r.side)
}

/**
 * The merge could not be settled: in Auto (or after asking), merge again without the parts that conflicted; a merge
 * that already left them out and still fails, fails the node.
 */
function splitTrouble(tx: Tx, inst: NodeInst, why: string): void {
  const sp = inst.split
  if (sp === undefined) return
  if (sp.skipping === true) {
    failInst(tx, inst, failureOf(undefined, undefined, why))
    return
  }
  const name = nameOf(tx, inst.node)
  if (tx.s.config.auto) {
    tx.note(FLOW_NOTE.splitLeftOut(name, why))
    mergeWithoutConflicts(tx, inst)
    return
  }
  const lines = (sp.merge?.conflicts ?? []).map((c) => {
    const part = sp.parts[c.part]
    return `${part?.title ?? `Part ${c.part + 1}`}: ${c.paths.slice(0, 10).join(', ')}`
  })
  setInst(tx, inst, 'waiting')
  openCard(
    tx,
    {
      id: newCardId(tx, 'splitConflict'),
      kind: 'splitConflict',
      title: `${name}: some parts could not be merged`,
      body: [why, ...(lines.length > 0 ? ['', 'Conflicting parts:', ...lines] : [])].join('\n'),
      payload: {
        node: inst.node,
        inst: inst.id,
        conflicts: sp.merge?.conflicts ?? [],
        unsettled: sp.unsettled ?? [],
      },
      blocking: true,
      choices: [
        { id: FLOW_CHOICE.splitKeep, label: 'Keep the parts that merge', primary: true },
        { id: FLOW_CHOICE.stop, label: 'Stop run', danger: true },
      ],
    },
    'split-conflict',
    inst,
  )
}

const partTitle = (sp: SplitState, i: number): string => sp.parts[i]?.title ?? `Part ${i + 1}`

/**
 * Parts that would be missing from the merge (they failed, git could not merge them) or whose own checks failed: ask
 * whether to go on, never drop them silently. Auto goes on without the missing ones and says so.
 */
function splitWithout(
  tx: Tx,
  inst: NodeInst,
  what: 'failed' | 'merge' | 'checks',
  parts: readonly { i: number }[],
  why: string,
): void {
  const sp = inst.split
  if (sp === undefined) return
  const name = nameOf(tx, inst.node)
  sp.asking = parts.map(({ i }) => i)
  if (tx.s.config.auto) {
    tx.note(FLOW_NOTE.splitWithout(name, why))
    splitGoOn(tx, inst, false)
    return
  }
  const checks = what === 'checks'
  setInst(tx, inst, 'waiting')
  openCard(
    tx,
    {
      id: newCardId(tx, 'splitConflict'),
      kind: 'splitConflict',
      title: checks ? `${name}: checks failed in some parts` : `${name}: some parts are missing`,
      body: checks
        ? `${why} Checks can fail in a part only because the other parts are not there yet.`
        : `${why} Go on without them, or stop the run.`,
      payload: { node: inst.node, inst: inst.id, parts: sp.asking, conflicts: [], unsettled: [] },
      blocking: true,
      choices: [
        ...(checks ? [{ id: FLOW_CHOICE.splitAnyway, label: 'Merge every part', primary: true }] : []),
        {
          id: FLOW_CHOICE.splitKeep,
          label: checks ? 'Leave them out' : 'Go on without them',
          ...(checks ? {} : { primary: true }),
        },
        { id: FLOW_CHOICE.stop, label: 'Stop run', danger: true },
      ],
    },
    'split-conflict',
    inst,
  )
}

/** The parts in question were settled: left out, or (failing checks) merged anyway. */
function splitGoOn(tx: Tx, inst: NodeInst, anyway: boolean): void {
  const sp = inst.split
  if (sp === undefined) return
  if (anyway) sp.anyway = true
  else sp.leftOut = [...(sp.leftOut ?? []), ...(sp.asking ?? [])]
  delete sp.asking
  if (inst.status !== 'running') setInst(tx, inst, 'running')
  splitNext(tx, inst)
}

/** Merge again leaving out the parts that conflicted (the merge copy so far is removed). */
function mergeWithoutConflicts(tx: Tx, inst: NodeInst): void {
  const sp = inst.split
  const sides = inst.sides ?? []
  if (sp === undefined || sp.mergeSide === undefined) return
  const m = sides[sp.mergeSide]
  if (m?.copyPath !== undefined && m.dropped !== true)
    tx.eff({ t: 'dropCopies', copies: [{ copyId: m.copyId, path: m.copyPath }] })
  inst.sides = sides.slice(0, sp.parts.length)
  delete sp.mergeSide
  delete sp.merge
  delete sp.mergedSnap
  delete sp.unsettled
  sp.skipping = true
  if (inst.status !== 'running') setInst(tx, inst, 'running')
  splitNext(tx, inst)
}

/** The parts of a finished Split that are not in its result. */
function splitLeft(inst: NodeInst | undefined): number[] {
  const sp = inst?.split
  if (sp === undefined) return []
  return sp.parts.map((_, i) => i).filter((i) => sp.merge?.merged.includes(i) !== true)
}

/** What a Split node did, as its output says it. */
function splitSummary(inst: NodeInst): string {
  const sp = inst.split
  if (sp === undefined) return ''
  const title = (i: number): string => partTitle(sp, i)
  const merged = sp.merge?.merged ?? []
  const left = splitLeft(inst)
  const settled = sp.skipping === true ? [] : conflictPaths(inst)
  return [
    sp.whole === true ? 'Built as one part.' : `Split into ${sp.parts.length} parts.`,
    `Merged: ${merged.length > 0 ? merged.map(title).join('; ') : 'none'}.`,
    ...(left.length > 0 ? [`Left out: ${left.map(title).join('; ')}.`] : []),
    ...(settled.length > 0 ? [`The merge agent settled: ${settled.join(', ')}.`] : []),
  ].join('\n')
}

// ---- results of effects -------------------------------------------------------------------------------------------

/**
 * A result that arrives after Stop or quit begins nothing new: its instance is cancelled (Stop) or paused (quit; a
 * relaunch offers it again). True when the instance was halted.
 */
function halted(tx: Tx, inst: NodeInst): boolean {
  const s = tx.s
  if (s.stop === undefined && s.quitting !== true) return false
  const live = inst.step?.proc?.live === true || (inst.sides ?? []).some((x) => x.step.proc?.live === true)
  const waiting = Object.values(s.requests).some((r) => 'inst' in r && r.inst === inst.id)
  if (live || waiting) return true
  delete inst.wait
  delete inst.req
  if (s.stop !== undefined) setInst(tx, inst, 'cancelled', 'You stopped the run')
  else {
    inst.pause = 'interrupted-by-quit'
    setInst(tx, inst, 'paused')
  }
  return true
}

/** The instance a result is for; undefined when it is over (the copy the result was about then goes) or was halted. */
function answered(tx: Tx, id: InstId | undefined): NodeInst | undefined {
  const inst = id !== undefined ? tx.s.insts[id] : undefined
  if (inst === undefined || inst.status === 'paused') return undefined
  if (isTerminal(inst.status)) {
    dropCopies(tx, inst)
    return undefined
  }
  delete inst.req
  return halted(tx, inst) ? undefined : inst
}

function onSnapshot(tx: Tx, ev: Extract<FlowEvent, { t: 'snapshot-result' | 'snapshot-failed' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'snapshot') return
  delete s.requests[ev.req]
  tx.transition = true
  const ref = ev.t === 'snapshot-result' ? ev.ref : undefined
  if (r.edge === 'base') {
    if (ref !== undefined) {
      s.snaps.base = ref
      s.snaps.latest = ref
    } else tx.note(FLOW_NOTE.noBase)
    return
  }
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  if (r.edge === 'side-end') {
    const side = r.side !== undefined ? inst.sides?.[r.side] : undefined
    if (side === undefined) return
    if (ref !== undefined && ev.t === 'snapshot-result') {
      side.end = ref
      side.files = ev.changed ?? []
      side.status = 'done'
    } else {
      side.status = 'failed'
      if (ev.t === 'snapshot-failed') side.failure = ev.failure
    }
    sidesNext(tx, inst)
    return
  }
  if (r.edge === 'start') {
    if (ref === undefined) {
      failInst(tx, inst, ev.t === 'snapshot-failed' ? ev.failure : failureOf(undefined))
      return
    }
    inst.startSnap = ref
    if (inst.kind === 'bestOf') startSides(tx, inst)
    else if (inst.kind === 'split') startDivide(tx, inst)
    else spawnAgent(tx, inst)
    return
  }
  // The end: the folder after an editing node (or the kept side written in).
  if (ref !== undefined) {
    inst.endSnap = ref
    s.snaps.latest = ref
    if (ev.t === 'snapshot-result' && ev.changed !== undefined) s.filesChanged = ev.changed.length
  } else tx.note(FLOW_NOTE.noEnd(nameOf(tx, inst.node)))
  if (inst.skipping === true) {
    passInst(tx, inst, FLOW_NOTE.skipped(nameOf(tx, inst.node)))
    return
  }
  if (inst.kind === 'bestOf') {
    const side = inst.picked !== undefined ? inst.sides?.[inst.picked] : undefined
    if (side?.step.result !== undefined) inst.result = side.step.result
    doneInst(tx, inst)
    return
  }
  if (inst.kind === 'split') {
    inst.result = splitSummary(inst)
    const missing = splitLeft(inst).map((i) => (inst.split !== undefined ? partTitle(inst.split, i) : ''))
    if (missing.length > 0) tx.note(FLOW_NOTE.splitMissing(nameOf(tx, inst.node), missing))
    s.outputs[inst.node] = { inst: inst.id, text: inst.result }
    tx.eff({ t: 'writeOutput', inst: inst.id, text: inst.result })
    doneInst(tx, inst)
    return
  }
  finishAgent(tx, inst)
}

function onVerify(tx: Tx, ev: Extract<FlowEvent, { t: 'verify-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'verify') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  const failed = ev.results.filter((x) => x.status === 'fail').length
  const idle = notRun(ev.results)
  const passed = ev.failure === undefined && failed === 0 && idle.length === 0
  const name = nameOf(tx, inst.node)
  if (ev.failure !== undefined) tx.note(FLOW_NOTE.checkFailed(name, ev.failure.message))
  for (const x of idle) tx.note(FLOW_NOTE.notRun(name, x.name, x.reason))
  if (r.side !== undefined) {
    const side = inst.sides?.[r.side]
    if (side !== undefined) {
      side.passed = passed
      side.failed = failed
      side.results = ev.results
    }
    sidesNext(tx, inst)
    return
  }
  delete inst.running
  const node = nodeOf(tx, inst.node)
  inst.check = { passed, results: ev.results }
  s.checks[inst.node] = { inst: inst.id, passed, results: ev.results }
  // A failing check is a finding (the red check's failures are expected: they are not).
  if (node.kind === 'check' && node.check === 'verify') {
    s.findings.bySource['verify'] = ev.findings.map((f) => toFinding(f, 'verify'))
    reopen(s, s.findings.bySource['verify'])
    remerge(s)
    if (ev.failure === undefined)
      s.verified = { commit: s.snaps.latest?.commit ?? '', passed, results: ev.results }
  }
  doneInst(tx, inst)
}

function onScan(tx: Tx, ev: Extract<FlowEvent, { t: 'scan-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'scan') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  if (ev.failure !== undefined) tx.note(FLOW_NOTE.scanFailed(ev.failure.message))
  for (const n of ev.notes) tx.note(n)
  s.findings.bySource['scan'] = ev.findings.map((f) => toFinding(f, 'scan'))
  reopen(s, s.findings.bySource['scan'])
  remerge(s)
  const passed = ev.failure === undefined && ev.findings.length === 0
  inst.check = { passed, results: [] }
  s.checks[inst.node] = { inst: inst.id, passed, results: [] }
  doneInst(tx, inst)
}

function onCopy(tx: Tx, ev: Extract<FlowEvent, { t: 'copy-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'copy') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = s.insts[r.inst]
  const side = inst?.sides?.[r.side]
  if (inst === undefined || side === undefined) return
  // Made after all: it goes with the rest when nothing waits for it any more.
  if (ev.path !== undefined) side.copyPath = ev.path
  if (answered(tx, r.inst) === undefined) return
  if (ev.path !== undefined && ev.base !== undefined && ev.failure === undefined) {
    side.base = ev.base
  } else {
    delete side.copyPath
    side.status = 'failed'
    side.failure = ev.failure ?? failureOf(undefined, undefined, 'The copy could not be made.')
  }
  if (inst.kind === 'split') {
    splitCopied(tx, inst, r.side)
    return
  }
  if (Object.values(s.requests).some((x) => x.kind === 'copy' && x.inst === inst.id)) return
  const ready = (inst.sides ?? []).map((x, i) => ({ x, i })).filter(({ x }) => x.copyPath !== undefined)
  if (ready.length === 0) {
    failInst(tx, inst, side.failure ?? failureOf(undefined))
    return
  }
  inst.wait = 'sides'
  for (const { x, i } of ready) {
    x.status = 'running'
    spawnAgent(tx, inst, i)
  }
}

function onAdopt(tx: Tx, ev: Extract<FlowEvent, { t: 'adopt-result' }>): void {
  const s = tx.s
  const r = s.requests[ev.req]
  if (r?.kind !== 'adopt') return
  delete s.requests[ev.req]
  tx.transition = true
  const inst = answered(tx, r.inst)
  if (inst === undefined) return
  if (ev.failure !== undefined) {
    failInst(tx, inst, ev.failure)
    return
  }
  dropCopies(tx, inst)
  inst.wait = 'final-snap'
  inst.req = snapshotReq(tx, inst, 'end')
}

// ---- timers -------------------------------------------------------------------------------------------------------

function onTimer(tx: Tx, ev: Extract<FlowEvent, { t: 'timer' }>): void {
  const s = tx.s
  if (s.timers[ev.id] !== ev.due) return
  // Fired on its way to sleep, or at wake before the resume was seen: the resume arms it again.
  if (s.suspendedAt !== undefined && heldAsleep(ev.id)) return
  delete s.timers[ev.id]
  const [kind, key = '', arg] = ev.id.split('|')
  const [instId = '', sideText] = key.split('/')
  const side = sideText !== undefined ? Number(sideText) : undefined
  const inst = s.insts[instId]
  const step = side === undefined ? inst?.step : inst?.sides?.[side]?.step
  if (kind === 'retry') {
    if (inst === undefined || isTerminal(inst.status) || halted(tx, inst)) return
    tx.transition = true
    retryNow(tx, inst, side)
    return
  }
  if (inst === undefined || step?.proc?.live !== true) return
  const spawnNo = step.proc.spawnNo
  if (kind === 'kill') {
    if (Number(arg) === spawnNo)
      tx.eff({ t: 'kill', inst: instId, ...(side !== undefined ? { side } : {}), spawnNo })
    return
  }
  if (kind === 'hard') {
    if (step.asks.length > 0 || step.proc.terminal) return
    // Text moves the deadline without arming the timer again.
    if (hardDue(tx, step) > tx.at) {
      armHard(tx, key, step)
      return
    }
    step.failure = {
      category: 'timeout_hard',
      message: 'The pass gave no sign of life for too long, so Dim Factory stopped it.',
      raw: '',
      classifiedBy: 'app',
    }
    step.proc.terminal = true
    stopProc(tx, instId, side, step)
    return
  }
  if (arg === undefined) return
  const ask = step.asks.find((a) => a.requestId === arg)
  if (ask === undefined) return
  if (kind === 'ask' && ask.pendingDeny === undefined) {
    answerEffect(tx, instId, side, spawnNo, arg, 'deny')
    tx.emit({ t: 'ask-resolved', step: step.key, requestId: arg, by: 'timeout', decision: 'deny' })
    removeAsk(tx, inst, key, step, arg)
  } else if (kind === 'deny' && ask.pendingDeny !== undefined)
    resolveAsk(tx, { inst, side, step }, arg, 'deny', ask.pendingDeny.via)
}

// ---- questions ----------------------------------------------------------------------------------------------------

function answerEffect(
  tx: Tx,
  inst: InstId,
  side: number | undefined,
  spawnNo: number,
  requestId: string,
  decision: AskDecision,
): void {
  tx.eff({ t: 'answer', inst, ...(side !== undefined ? { side } : {}), spawnNo, requestId, decision })
}

/** A question is settled: the pass goes on once none is left. */
function removeAsk(tx: Tx, inst: NodeInst, key: string, step: StepState, requestId: string): void {
  step.asks = step.asks.filter((a) => a.requestId !== requestId)
  clearTimer(tx, timerKey.ask(key, requestId))
  clearTimer(tx, timerKey.deny(key, requestId))
  tx.transition = true
  if (step.asks.length > 0) return
  step.status = 'running'
  step.lastEventAt = tx.at
  armHard(tx, key, step)
  stepStatus(tx, inst, step)
}

/** Your answer goes to the vendor. */
function resolveAsk(
  tx: Tx,
  p: { inst: NodeInst; side?: number | undefined; step: StepState },
  requestId: string,
  decision: AskDecision,
  via: AnswerVia,
): void {
  answerEffect(tx, p.inst.id, p.side, p.step.proc?.spawnNo ?? 0, requestId, decision)
  tx.emit({ t: 'ask-resolved', step: p.step.key, requestId, by: 'user', via, decision })
  removeAsk(tx, p.inst, procKey(p.inst.id, p.side), p.step, requestId)
}

function findAsk(
  s: FlowRunState,
  requestId: string,
): { inst: NodeInst; side?: number | undefined; step: StepState; ask: AskState } | undefined {
  for (const p of liveProcs(s)) {
    const ask = p.step.asks.find((a) => a.requestId === requestId)
    if (ask !== undefined) return { ...p, ask }
  }
  return undefined
}

/** A Deny waits out its Undo first (the classic engine's P9): the vendor hears of it when that has passed. */
function onAnswer(tx: Tx, cmd: Extract<FlowCommand, { kind: 'answer' }>): void {
  const found = findAsk(tx.s, cmd.requestId)
  if (found === undefined) {
    tx.reject('NOT_FOUND', 'This question was already answered or has expired.')
    return
  }
  const { inst, side, ask } = found
  if (cmd.decision === 'deny') {
    if (ask.pendingDeny !== undefined) return
    const grace = Math.max(0, cmd.graceMs ?? defaultDenyGraceMs(cmd.via))
    if (grace > 0) {
      const key = procKey(inst.id, side)
      ask.pendingDeny = { until: tx.at + grace, via: cmd.via }
      clearTimer(tx, timerKey.ask(key, ask.requestId))
      armTimer(tx, timerKey.deny(key, ask.requestId), ask.pendingDeny.until)
      tx.transition = true
      return
    }
  }
  resolveAsk(tx, found, ask.requestId, cmd.decision, cmd.via)
}

function onUndoDeny(tx: Tx, requestId: string): void {
  const found = findAsk(tx.s, requestId)
  if (found?.ask.pendingDeny === undefined) {
    tx.reject('NOT_FOUND', 'There is no deny to undo.')
    return
  }
  const key = procKey(found.inst.id, found.side)
  delete found.ask.pendingDeny
  clearTimer(tx, timerKey.deny(key, requestId))
  armTimer(tx, timerKey.ask(key, requestId), found.ask.expiresAt)
  tx.transition = true
}

// ---- sleep and wake -----------------------------------------------------------------------------------------------

function onSuspend(tx: Tx): void {
  const s = tx.s
  if (s.suspendedAt !== undefined || isOver(s.status)) return
  s.suspendedAt = tx.at
  // The timers stay in the state (their steps still wait on them); only the clock's go.
  for (const id of Object.keys(s.timers)) if (heldAsleep(id)) tx.eff({ t: 'clearTimer', id })
  tx.transition = true
}

/**
 * The time asleep counts for nothing: a pass's silence, its working time, a loop's time cap and each question's expiry
 * move by it (what was seen after the suspend moves only up to now), and the timers are armed again. A retry waits for
 * a wall-clock time (the vendor's reset), so it keeps it: one that passed while asleep begins now.
 */
function onResumePower(tx: Tx): void {
  const s = tx.s
  const since = s.suspendedAt
  if (since === undefined) return
  delete s.suspendedAt
  tx.transition = true
  if (isOver(s.status)) return
  const slept = Math.max(0, tx.at - since)
  const shifted = (at: number): number => Math.min(at + slept, tx.at)
  for (const l of Object.values(s.loops)) if (l.phase === 'body') l.startedAt = shifted(l.startedAt)
  for (const { inst, side, step } of liveProcs(s)) {
    const key = procKey(inst.id, side)
    if (step.activeSince !== undefined) step.activeSince = shifted(step.activeSince)
    if (step.lastEventAt !== undefined) step.lastEventAt = shifted(step.lastEventAt)
    if (s.timers[timerKey.hard(key)] !== undefined) armHard(tx, key, step)
    for (const a of step.asks) {
      a.expiresAt += Math.max(0, tx.at - Math.max(a.raisedAt, since))
      tx.emit({ t: 'ask-extended', step: step.key, requestId: a.requestId, expiresAt: a.expiresAt })
      if (a.pendingDeny === undefined) armTimer(tx, timerKey.ask(key, a.requestId), a.expiresAt)
    }
  }
  for (const [id, at] of Object.entries(s.timers)) if (id.startsWith('retry|')) armTimer(tx, id, at)
}

// ---- user commands ------------------------------------------------------------------------------------------------

function onUser(tx: Tx, cmd: FlowCommand): void {
  const s = tx.s
  switch (cmd.kind) {
    case 'answer':
      onAnswer(tx, cmd)
      return
    case 'undo-deny':
      onUndoDeny(tx, cmd.requestId)
      return
    case 'card':
      onCard(tx, cmd)
      return
    case 'stop':
    case 'close':
      if (s.stop !== undefined || isOver(s.status)) {
        if (cmd.kind === 'stop' && isOver(s.status)) tx.reject('CONFLICT', 'The run is already over.')
        return
      }
      stopRun(tx, cmd.kind)
      return
    case 'resume': {
      const paused = s.order.map((id) => s.insts[id]).filter((x): x is NodeInst => x?.status === 'paused')
      if (paused.length === 0) {
        tx.reject('CONFLICT', 'Nothing is paused.')
        return
      }
      for (const c of s.cards.filter((x) => x.purpose === 'paused'))
        closeCard(tx, c.view.id, FLOW_CHOICE.resume)
      for (const inst of paused) restartInst(tx, inst)
      return
    }
  }
}

function onCard(tx: Tx, cmd: Extract<FlowCommand, { kind: 'card' }>): void {
  const s = tx.s
  const card = s.cards.find((c) => c.view.id === cmd.cardId)
  if (card === undefined) {
    tx.reject('NOT_FOUND', 'This card is no longer open.')
    return
  }
  if (!card.view.choices.some((c) => c.id === cmd.choiceId)) {
    tx.reject('VALIDATION', `"${cmd.choiceId}" is not a choice of this card.`)
    return
  }
  const inst = card.inst !== undefined ? s.insts[card.inst] : undefined
  const input = cmd.input
  const stopChoice = cmd.choiceId === FLOW_CHOICE.stop || cmd.choiceId === CHOICE.cancel
  if (card.purpose === 'paused') {
    closeCard(tx, card.view.id, cmd.choiceId)
    const paused = s.order.map((id) => s.insts[id]).filter((x): x is NodeInst => x?.status === 'paused')
    if (cmd.choiceId === FLOW_CHOICE.resume) for (const p of paused) restartInst(tx, p)
    else if (cmd.choiceId === FLOW_CHOICE.skip) for (const p of paused) skipInst(tx, p)
    else stopRun(tx, 'stop')
    return
  }
  closeCard(tx, card.view.id, cmd.choiceId)
  if (stopChoice) {
    stopRun(tx, card.purpose === 'node-failed' ? 'failed' : 'stop', inst)
    return
  }
  if (inst === undefined) return
  switch (card.purpose) {
    case 'node-failed':
      if (cmd.choiceId === FLOW_CHOICE.retry) {
        delete inst.failure
        restartInst(tx, inst)
      } else skipInst(tx, inst)
      return
    case 'gate':
      doneInst(tx, inst)
      return
    case 'plan': {
      if (s.plan !== undefined && typeof input === 'string' && input.trim() !== '') {
        s.plan.edited = input !== s.plan.original
        s.plan.text = input
      }
      doneInst(tx, inst)
      return
    }
    case 'fix': {
      const open = openFindings(s)
      if (cmd.choiceId === CHOICE.skipFix) {
        s.findings.selectedIds = { seen: open.map((f) => f.id), chosen: [] }
      } else {
        const chosen = Array.isArray(input)
          ? input.filter((id) => open.some((f) => f.id === id))
          : open.map((f) => f.id)
        s.findings.selectedIds = { seen: open.map((f) => f.id), chosen }
      }
      doneInst(tx, inst)
      return
    }
    case 'clarify': {
      if (cmd.choiceId === CLARIFY_CHOICE.answer && Array.isArray(input)) {
        const payload = card.view.payload as { questions?: { question: string }[] } | undefined
        const lines = (payload?.questions ?? [])
          .map((q, i) => ({ q: q.question, a: (input[i] ?? '').trim() }))
          .filter((x) => x.a !== '')
          .map((x) => `- ${x.q} ${x.a}`)
        if (lines.length > 0)
          s.brief = [s.brief ?? '', 'Answers before planning:', ...lines].filter((x) => x !== '').join('\n')
      }
      finishAfterCard(tx, inst)
      return
    }
    case 'research': {
      const r = s.research?.result
      if (r !== undefined && cmd.choiceId === RESEARCH_CHOICE.use) {
        const chosen: string[] = []
        const answers: Record<string, string> = {}
        if (Array.isArray(input)) {
          for (const e of input) {
            const m = /^(q\d+)=([\s\S]*)$/.exec(e)
            if (m !== null) {
              const q = r.questions.find((x) => x.id === m[1])
              const a = (m[2] ?? '').trim()
              if (q !== undefined && a !== '') answers[q.question] = a
            } else chosen.push(e)
          }
        } else chosen.push(...autoResearchChoice(r))
        s.research = { result: r, kept: researchForPlan(r, chosen, answers) }
      }
      finishAfterCard(tx, inst)
      return
    }
    case 'pick': {
      const m = /^side-(\d+)$/.exec(cmd.choiceId)
      if (m === null) return
      setInst(tx, inst, 'running')
      adopt(tx, inst, Number(m[1]) - 1)
      return
    }
    case 'split-conflict':
      if (inst.split?.asking === undefined) mergeWithoutConflicts(tx, inst)
      else splitGoOn(tx, inst, cmd.choiceId === FLOW_CHOICE.splitAnyway)
      return
  }
}

/**
 * You skipped a node. One that may have changed files before it failed or was paused is recorded first, as if it had
 * ended: the scan, the reviewers and Fix see what it left.
 */
function skipInst(tx: Tx, inst: NodeInst): void {
  if (inst.startSnap === undefined || !isEditing(tx, inst.node)) {
    passInst(tx, inst, FLOW_NOTE.skipped(nameOf(tx, inst.node)))
    return
  }
  dropCopies(tx, inst)
  inst.skipping = true
  inst.wait = 'end-snap'
  delete inst.pause
  setInst(tx, inst, 'running', FLOW_NOTE.skipped(nameOf(tx, inst.node)))
  inst.req = snapshotReq(tx, inst, 'end')
}

/** A Clarify or Research card was answered: the node is done (its output stays). */
function finishAfterCard(tx: Tx, inst: NodeInst): void {
  doneInst(tx, inst)
}

function stopRun(tx: Tx, by: 'stop' | 'close' | 'failed', failed?: NodeInst): void {
  const s = tx.s
  s.stop = { at: tx.at, by }
  if (by === 'failed' && failed !== undefined) {
    s.failure = { node: failed.node, category: failed.failure?.category ?? 'unknown' }
  }
  for (const c of [...s.cards]) closeCard(tx, c.view.id)
  for (const p of liveProcs(s)) stopProc(tx, p.inst.id, p.side, p.step)
  abortRequests(tx)
  for (const id of s.order) {
    const inst = s.insts[id]
    if (inst === undefined || isTerminal(inst.status)) continue
    clearRetries(tx, inst)
    const live = inst.step?.proc?.live === true || (inst.sides ?? []).some((x) => x.step.proc?.live === true)
    if (!live && inst.req === undefined) {
      setInst(
        tx,
        inst,
        'cancelled',
        by === 'failed' ? (inst.failure?.message ?? 'Stopped') : 'You stopped the run',
      )
    }
  }
  tx.transition = true
}

// ---- relaunch and quit --------------------------------------------------------------------------------------------

function onRelaunch(tx: Tx): void {
  const s = tx.s
  tx.eff({ t: 'sweep' })
  // Timers and requests were the old process's: nothing answers them now.
  for (const id of Object.keys(s.timers)) delete s.timers[id]
  const baseOwed = Object.values(s.requests).some((r) => r.kind === 'snapshot' && r.edge === 'base')
  s.requests = {}
  s.quitting = false
  // A sleep the old process recorded: this one started awake, and no resume follows for it.
  delete s.suspendedAt
  const paused: NodeInst[] = []
  for (const id of s.order) {
    const inst = s.insts[id]
    if (inst === undefined || isTerminal(inst.status)) continue
    // A loop does nothing itself: its body's nodes are paused, and the round goes on once they do.
    if (inst.kind === 'loop') {
      delete inst.pause
      if (inst.status === 'paused') setInst(tx, inst, 'running')
      continue
    }
    // A card of its own is still open: it waits on that, and its copies are kept.
    if (inst.wait === 'card') {
      if (inst.status === 'running') setInst(tx, inst, 'waiting')
      continue
    }
    const working =
      inst.status === 'running' ||
      inst.status === 'waiting' ||
      inst.status === 'stalled' ||
      inst.status === 'paused'
    if (!working) continue
    for (const step of [inst.step, ...(inst.sides ?? []).map((x) => x.step)]) {
      if (step === undefined) continue
      if (step.proc !== undefined) step.proc.live = false
      if (step.activeSince !== undefined) step.activeMs += Math.max(0, tx.at - step.activeSince)
      delete step.activeSince
      delete step.reason
      step.asks = []
      if (step.status === 'running' || step.status === 'waiting' || step.status === 'stalled')
        step.status = 'paused'
    }
    if (inst.reason === FLOW_NOTE.firstWon) {
      setInst(tx, inst, 'cancelled')
      continue
    }
    inst.pause ??= 'interrupted'
    delete inst.wait
    delete inst.req
    delete inst.reason
    delete inst.skipping
    // Resume builds in new copies, Skip needs none.
    dropCopies(tx, inst, true)
    setInst(tx, inst, 'paused')
    paused.push(inst)
  }
  if (s.stop !== undefined) {
    for (const inst of paused) setInst(tx, inst, 'cancelled', 'You stopped the run')
    return
  }
  // A run that held the folder holds it again (app-core restores the holder); one that was queued queues again.
  if (s.lock === 'requested') tx.eff({ t: 'lock' })
  if (baseOwed || (s.started && s.snaps.base === undefined)) {
    const req = tx.req({ kind: 'snapshot', edge: 'base' })
    tx.eff({ t: 'snapshot', req, label: 'flow-base' })
  }
  if (paused.length > 0 && !s.cards.some((c) => c.purpose === 'paused')) {
    const names = paused.map((p) => nameOf(tx, p.node))
    openCard(
      tx,
      {
        id: newCardId(tx, 'flowPaused'),
        kind: 'flowPaused',
        title: paused.length === 1 ? `${names[0]} was paused` : `${paused.length} steps were paused`,
        body: `${FLOW_NOTE.relaunched}\n\n${names.map((n) => `- ${n}`).join('\n')}`,
        payload: { insts: paused.map((p) => p.id) },
        blocking: true,
        defaultChoice: FLOW_CHOICE.resume,
        choices: [
          {
            id: FLOW_CHOICE.resume,
            label: paused.length === 1 ? 'Resume node' : 'Resume nodes',
            primary: true,
          },
          { id: FLOW_CHOICE.skip, label: paused.length === 1 ? 'Skip node' : 'Skip nodes' },
          { id: FLOW_CHOICE.stop, label: 'Stop run', danger: true },
        ],
      },
      'paused',
    )
  }
  tx.transition = true
}

function onQuit(tx: Tx): void {
  const s = tx.s
  if (isOver(s.status)) return
  s.quitting = true
  for (const p of liveProcs(s)) {
    p.inst.pause = 'interrupted-by-quit'
    stopProc(tx, p.inst.id, p.side, p.step)
  }
  for (const id of s.order) {
    const inst = s.insts[id]
    if (inst === undefined || isTerminal(inst.status)) continue
    clearRetries(tx, inst)
    if (inst.wait === 'retry') halted(tx, inst)
  }
  tx.transition = true
}

// ---- status -------------------------------------------------------------------------------------------------------

export function isOver(status: RunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

/** A process or an effect of the run is at work, or a step waits to be tried again (a card can be open beside). */
export function isWorking(s: FlowRunState): boolean {
  return (
    liveProcs(s).length > 0 ||
    Object.keys(s.requests).length > 0 ||
    Object.keys(s.timers).some((id) => id.startsWith('retry|'))
  )
}

function outcomeOf(s: FlowRunState): RunOutcome {
  const must = openCount(s, 'must')
  const stoppedLoop = Object.values(s.loops).some(
    (l) => l.stop === 'cap' || l.stop === 'budget' || l.stop === 'time' || l.stop === 'no-progress',
  )
  if (must > 0) return stoppedLoop ? 'fix-stopped' : 'findings-open'
  const lastCheck = [...s.order]
    .reverse()
    .map((id) => s.insts[id])
    .find((x) => x?.check !== undefined && x.kind === 'check')
  if (
    lastCheck?.check?.passed === false &&
    !unchecked(lastCheck.check) &&
    s.workflow.graph.nodes.some((n) => n.id === lastCheck.node && n.kind === 'check' && n.check === 'verify')
  )
    return 'verify-failed'
  // Done, but not confirmed: the last check has commands that did not run, or a Split left parts out.
  const verified = [...s.order]
    .reverse()
    .map((id) => s.insts[id])
    .find((x) => x?.check !== undefined && isVerify(s, x.node))
  if (verified?.check !== undefined && unchecked(verified.check)) return 'findings-open'
  if (s.order.some((id) => s.insts[id]?.status === 'done' && splitLeft(s.insts[id]).length > 0))
    return 'findings-open'
  const fixed = s.order.some((id) => {
    const x = s.insts[id]
    return x?.status === 'done' && s.config.agents[x.node]?.role === 'fix'
  })
  if (fixed) return 'fixed'
  return 'clean'
}

function settle(tx: Tx, before: RunStatus): void {
  const s = tx.s
  let status: RunStatus
  const insts = s.order.map((id) => s.insts[id]).filter((x): x is NodeInst => x !== undefined)
  const live = liveProcs(s).length > 0
  const pending = Object.keys(s.requests).length > 0
  // Stopped while it waited for the folder: it leaves the queue at once.
  if (!s.started && s.stop === undefined) status = 'queued'
  else if (s.stop !== undefined) {
    if (live || pending) status = 'running'
    else {
      status = s.stop.by === 'failed' ? 'failed' : 'cancelled'
      for (const inst of insts)
        if (!isTerminal(inst.status) && inst.status !== 'failed')
          setInst(tx, inst, 'cancelled', 'You stopped the run')
    }
  } else if (insts.some((x) => x.status === 'paused') && !live) status = 'paused'
  else if (
    s.cards.length > 0 ||
    insts.some((x) => x.step?.asks.length !== undefined && x.step.asks.length > 0)
  )
    status = 'waiting'
  else if (live || pending || insts.some((x) => !isTerminal(x.status)))
    status = s.lock === 'held' ? 'running' : 'queued'
  else {
    status = 'completed'
    s.outcome = outcomeOf(s)
  }
  if (isOver(status) && !isOver(before)) {
    s.endedAt = tx.at
    if (s.lock !== 'none') {
      s.lock = 'none'
      tx.eff({ t: 'unlock' })
    }
    // `failed` is a run you stopped at a node's failure, which was told when it happened.
    tx.eff({ t: 'notify', kind: status === 'completed' ? 'completed' : 'stopped' })
  }
  s.status = status
  if (status !== before) {
    tx.emit({
      t: 'run-status',
      status,
      phase: phaseOf(s),
      ...(s.outcome !== undefined && status === 'completed' ? { outcome: s.outcome } : {}),
    })
    tx.transition = true
  }
}

/** The run's phase, from the node running now. */
export function phaseOf(s: FlowRunState): RunPhase {
  switch (s.status) {
    case 'queued':
      return 'queued'
    case 'completed':
    case 'cancelled':
      return 'done'
    case 'failed':
    case 'paused':
      return 'needs-attention'
    case 'waiting':
      return s.cards.some((c) => c.purpose === 'plan')
        ? 'plan-review'
        : s.cards.some((c) => c.purpose === 'fix')
          ? 'findings-review'
          : 'needs-attention'
    case 'running': {
      if (s.stop !== undefined) return 'stopping'
      const running = [...s.order]
        .reverse()
        .map((id) => s.insts[id])
        .find((x) => x?.status === 'running')
      if (running === undefined) return 'preparing'
      if (running.kind === 'check' || running.kind === 'bestOf' || running.kind === 'split')
        return running.kind === 'check' ? 'verifying' : 'implementing'
      switch (s.config.agents[running.node]?.role) {
        case 'clarify':
          return 'clarifying'
        case 'research':
          return 'researching'
        case 'plan':
          return 'planning'
        case 'tests':
          return 'writing-tests'
        case 'acceptance':
          return 'accepting'
        case 'review':
        case 'critic':
        case 'security':
          return 'reviewing'
        case 'fix':
          return 'fixing'
        case 'recheck':
          return 'rechecking'
        case 'deploy':
          return 'deploying'
        case 'explain':
          return 'explaining'
        case 'implement':
        case 'direct':
        case undefined:
          return 'implementing'
      }
    }
  }
}

// ---- the reducer --------------------------------------------------------------------------------------------------

const STREAM_EVENTS = new Set(['text', 'tool'])

export function reduceFlow(state: FlowRunState, ev: FlowEvent, ctx: FlowContext = {}): FlowReduction {
  // The workflow is the run's for good (never changed by a reduction): kept as it is, the rest cloned.
  const { workflow, ...rest } = state
  const next = { ...structuredClone(rest), workflow } as FlowRunState
  const tx = new Tx(next, ev.at, ctx)
  const s = tx.s
  const before = s.status
  switch (ev.t) {
    case 'created':
      if (s.lock === 'none' && !s.started) {
        s.lock = 'requested'
        tx.eff({ t: 'lock' })
        tx.transition = true
      }
      break
    case 'lock-acquired':
      if (s.lock !== 'requested') break
      s.lock = 'held'
      tx.transition = true
      if (!s.started) {
        s.started = true
        const req = tx.req({ kind: 'snapshot', edge: 'base' })
        tx.eff({ t: 'snapshot', req, label: 'flow-base' })
      }
      break
    case 'spawned': {
      const step = stepFor(tx, ev.inst, ev.side, ev.spawnNo)
      if (step === undefined) break
      if (ev.pid !== undefined && step.proc !== undefined) step.proc.pid = ev.pid
      if (ev.cwd !== undefined && step.proc !== undefined) step.proc.cwd = ev.cwd
      if (ev.route !== undefined) step.route = ev.route
      if (ev.argv !== undefined) step.argv = ev.argv
      if (ev.sessionId !== undefined) recordSession(tx, step, ev.sessionId, ev.cwd)
      tx.transition = true
      break
    }
    case 'session-assigned': {
      const step = stepFor(tx, ev.inst, ev.side, ev.spawnNo)
      if (step !== undefined) recordSession(tx, step, ev.sessionId, ev.cwd)
      break
    }
    case 'adapter':
      onAdapter(tx, ev)
      if (STREAM_EVENTS.has(ev.ev.type)) break
      tx.transition ||= ev.ev.type === 'ask'
      break
    case 'signal':
      onSignal(tx, ev)
      break
    case 'exit':
      onExit(tx, ev)
      break
    case 'snapshot-result':
    case 'snapshot-failed':
      onSnapshot(tx, ev)
      break
    case 'verify-progress': {
      const r = s.requests[ev.req]
      if (r?.kind === 'verify' && ev.running !== undefined) {
        const inst = s.insts[r.inst]
        if (inst !== undefined) inst.running = ev.running
      }
      break
    }
    case 'verify-result':
      onVerify(tx, ev)
      break
    case 'scan-result':
      onScan(tx, ev)
      break
    case 'copy-result':
      onCopy(tx, ev)
      break
    case 'adopt-result':
      onAdopt(tx, ev)
      break
    case 'merge-result':
      onMerge(tx, ev)
      break
    case 'fill-result':
      onFill(tx, ev)
      break
    case 'markers-result':
      onMarkers(tx, ev)
      break
    case 'timer':
      onTimer(tx, ev)
      break
    case 'user':
      onUser(tx, ev.cmd)
      tx.transition = true
      break
    case 'power':
      if (ev.state === 'suspend') onSuspend(tx)
      else onResumePower(tx)
      break
    case 'relaunch':
      onRelaunch(tx)
      break
    case 'quit':
      onQuit(tx)
      break
  }
  schedule(tx)
  settle(tx, before)
  if (tx.transition) tx.eff({ t: 'index' })
  else tx.eff({ t: 'persist', force: false })
  return { state: s, effects: tx.effects, transition: tx.transition }
}
