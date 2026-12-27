// What a Flow run looks like from outside: its RunSummary (runs.list, the index, history), its RunSnapshot for
// runs.get (`steps` filled with skipped views so the type holds, the run's nodes in `flow`: the graph, each node
// instance's live state, each loop's round) and its asks. Pure.
import type { AttentionItem } from '../../shared/estimates.ts'
import { STEP_KEYS } from '../../shared/run.ts'
import type {
  AskView,
  FindingCounts,
  RunSnapshot,
  RunSummary,
  StepKey,
  StepView,
  VerifyCommandView,
} from '../../shared/run.ts'
import type { FlowInstView, FlowView } from '../../shared/flow.ts'
import { handlesOf, nodeName } from '../../shared/workflow.ts'
import { toStepView } from '../supervisor/derive.ts'
import { isOver, phaseOf } from './machine.ts'
import { unchecked } from './predicates.ts'
import { latestInst } from './prompt.ts'
import type { FlowRunState, NodeInst } from './types.ts'

function findingCounts(s: FlowRunState): FindingCounts {
  let must = 0
  let should = 0
  for (const f of s.findings.list) {
    if (f.severity === 'must') must++
    else should++
  }
  return { must, should }
}

export function flowSummary(s: FlowRunState, at?: number): RunSummary {
  const summary: RunSummary = {
    runId: s.runId,
    displayNo: s.displayNo,
    folder: s.folder,
    folderKey: s.folderKey,
    title: s.title,
    status: s.status,
    phase: phaseOf(s),
    profile: s.profile,
    workflow: {
      id: s.workflow.id,
      name: s.workflow.name,
      layer: s.workflow.layer,
      engine: s.workflow.engine,
      sha256: s.workflow.sha256,
    },
    auto: s.config.auto,
    isolation: s.copy !== undefined ? 'worktree' : 'inPlace',
    pinned: false,
    createdAt: s.createdAt,
    progress: { tokens: s.tokens, costUsd: s.spentUsd, filesChanged: s.filesChanged },
    findings: findingCounts(s),
    steps: [],
  }
  if (s.outcome !== undefined && s.status === 'completed') summary.outcome = s.outcome
  if (s.endedAt !== undefined) summary.endedAt = s.endedAt
  if (s.labOf !== undefined) summary.labOf = { trialId: s.labOf.trialId, attemptId: s.labOf.attemptId }
  if (s.status === 'queued' && s.lock === 'requested') summary.lock = 'requested'
  else if (s.lock === 'held') summary.lock = 'held'
  if (s.failure !== undefined) {
    summary.failure = {
      step: s.config.agents[s.failure.node]?.step ?? 'implement',
      category: s.failure.category,
    }
  }
  void at
  return summary
}

export function flowAskViews(s: FlowRunState): AskView[] {
  const out: AskView[] = []
  for (const id of s.order) {
    const inst = s.insts[id]
    if (inst === undefined) continue
    for (const step of [inst.step, ...(inst.sides ?? []).map((x) => x.step)]) {
      if (step === undefined) continue
      step.asks.forEach((a, i) => {
        const v: AskView = {
          runId: s.runId,
          step: step.key,
          attempt: step.attempt,
          requestId: a.requestId,
          vendor: step.vendor ?? '',
          kind: a.kind,
          detail: a.detail,
          expiresAt: a.expiresAt,
          allowSession: a.allowSession,
          queue: { index: i + 1, total: step.asks.length },
        }
        if (a.reason !== undefined) v.reason = a.reason
        if (a.defaultToNo !== undefined) v.defaultToNo = a.defaultToNo
        if (a.pendingDeny !== undefined) v.pendingDenyUntil = a.pendingDeny.until
        out.push(v)
      })
    }
  }
  return out
}

/**
 * What of a Flow run needs the user (the classic runs' supervisor/attention.ts): its open questions and blocking
 * cards. A step that failed or was paused has a card of its own, so it is not listed twice.
 */
export function flowAttention(s: FlowRunState): AttentionItem[] {
  if (isOver(s.status) || s.stop !== undefined) return []
  const base = { runId: s.runId, displayNo: s.displayNo, title: s.title, folder: s.folder }
  const raised = new Map(
    Object.values(s.insts)
      .flatMap((i) => [i.step, ...(i.sides ?? []).map((x) => x.step)])
      .flatMap((step) => step?.asks ?? [])
      .map((a) => [a.requestId, a.raisedAt] as const),
  )
  return [
    // Denied, and only waiting for its Undo to pass: it needs nothing.
    ...flowAskViews(s)
      .filter((ask) => ask.pendingDenyUntil === undefined)
      .map((ask): AttentionItem => ({
        ...base,
        id: `ask:${ask.requestId}`,
        since: raised.get(ask.requestId) ?? s.createdAt,
        kind: 'ask',
        ask,
      })),
    ...s.cards
      .filter((c) => c.view.blocking)
      .map((c): AttentionItem => ({
        ...base,
        id: `card:${c.view.id}`,
        since: c.openedAt,
        kind: 'card',
        cardId: c.view.id,
        cardKind: c.view.kind,
        cardTitle: c.view.title,
        blocking: true,
      })),
  ]
}

function checkCommands(inst: NodeInst): VerifyCommandView[] {
  return (inst.check?.results ?? []).map((r) => {
    const v: VerifyCommandView = { name: r.name, argv: [...r.argv], status: r.status, exitCode: r.exitCode }
    if (r.durationMs !== undefined) v.durationMs = r.durationMs
    if (r.excerpt !== '') v.excerpt = r.excerpt
    if (r.reason !== undefined && r.reason !== '') v.reason = r.reason
    return v
  })
}

function instView(s: FlowRunState, inst: NodeInst, at?: number): FlowInstView {
  const v: FlowInstView = {
    inst: inst.id,
    node: inst.node,
    round: inst.round,
    kind: inst.kind,
    status: inst.status,
  }
  if (inst.reason !== undefined) v.reason = inst.reason
  if (inst.startedAt !== undefined) v.startedAt = inst.startedAt
  if (inst.endedAt !== undefined) v.endedAt = inst.endedAt
  const loop = inst.ctx?.split('@')[0]
  const max = loop !== undefined ? s.loops[loop]?.max : undefined
  const step =
    inst.step ??
    (inst.picked !== undefined ? inst.sides?.[inst.picked]?.step : undefined) ??
    inst.sides?.[0]?.step
  if (step !== undefined) {
    const sv: StepView = toStepView(step, at)
    if (inst.status === 'paused' && inst.pause !== undefined) {
      sv.status = 'paused'
      sv.pause = inst.pause
    }
    if (inst.failure !== undefined && inst.status === 'failed') sv.failure = inst.failure
    if (max !== undefined) sv.round = { n: inst.round, of: max }
    v.view = sv
  }
  if (inst.check !== undefined) {
    v.passed = inst.check.passed
    v.verify = { commands: checkCommands(inst) }
  } else if (inst.running !== undefined) {
    v.verify = { commands: [{ name: inst.running, argv: [], status: 'running' }] }
  }
  if (inst.took !== undefined) v.took = inst.took
  if (inst.sides !== undefined) {
    const sp = inst.split
    const title = (i: number): string | undefined =>
      sp === undefined ? undefined : i === sp.mergeSide ? 'Merge' : sp.parts[i]?.title
    v.sides = inst.sides.map((x, i) => {
      const t = title(i)
      return {
        vendor: x.vendor,
        model: x.model,
        status: x.status,
        // Checks that did not run are no verdict.
        ...(x.passed !== undefined && !unchecked({ passed: x.passed, results: x.results ?? [] })
          ? { passed: x.passed }
          : {}),
        ...(inst.picked === i && sp === undefined ? { picked: true } : {}),
        ...(x.step.cost !== undefined ? { usd: x.step.cost.usd } : {}),
        ...(x.files !== undefined ? { files: [...x.files] } : {}),
        ...(t !== undefined ? { title: t } : {}),
        ...(sp?.merge?.merged.includes(i) === true ? { merged: true } : {}),
      }
    })
  }
  return v
}

export function toFlowView(s: FlowRunState, at?: number): FlowView {
  const insts: Record<string, FlowInstView> = {}
  for (const id of s.order) {
    const inst = s.insts[id]
    if (inst !== undefined) insts[id] = instView(s, inst, at)
  }
  const latest: Record<string, string> = {}
  for (const n of s.workflow.graph.nodes) {
    const l = latestInst(s, n.id)
    if (l !== undefined) latest[n.id] = l.id
  }
  const loops: FlowView['loops'] = {}
  for (const [id, l] of Object.entries(s.loops)) loops[id] = { round: l.round, max: l.max }
  return {
    workflow: { id: s.workflow.id, name: s.workflow.name },
    engine: 'flow',
    nodes: s.workflow.graph.nodes.map((n) => {
      const cfg = s.config.agents[n.id]
      return {
        id: n.id,
        kind: n.kind,
        label: nodeName(n),
        position: { x: n.position.x, y: n.position.y },
        ...('role' in n && n.role !== undefined ? { role: n.role } : {}),
        handles: [...handlesOf(n)],
        ...(cfg !== undefined ? { agent: cfg.agentName } : {}),
      }
    }),
    edges: s.workflow.graph.edges.map((e) => ({
      id: e.id,
      from: e.from,
      ...(e.fromHandle !== undefined ? { fromHandle: e.fromHandle } : {}),
      to: e.to,
    })),
    insts,
    latest,
    loops,
  }
}

const skippedStep = (key: StepKey): StepView => ({
  key,
  status: 'skipped',
  attempt: 0,
  activeMs: 0,
  reason: 'flow',
})

/** runs.get for a Flow run. */
export function toFlowSnapshot(s: FlowRunState, lastSeq: number, at?: number): RunSnapshot {
  const steps = Object.fromEntries(STEP_KEYS.map((k) => [k, skippedStep(k)])) as Record<StepKey, StepView>
  return {
    summary: flowSummary(s, at),
    steps,
    asks: flowAskViews(s),
    cards: s.cards.map((c) => c.view),
    allowRules: [...s.allowRules],
    notes: [...s.notes],
    rerunFromFix: { available: false, fresh: false, unavailable: 'A Flow run cannot be re-run from Fix.' },
    lastSeq,
    flow: toFlowView(s, at),
  }
}
