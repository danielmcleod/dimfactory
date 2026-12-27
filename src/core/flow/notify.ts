// What a host needs to present a Flow run's notification: the classic runs' facts (supervisor/notify-facts.ts), read
// from a Flow run's state right after the reduction that produced the `notify` effect. Pure.
import { categoryTitle } from '../heal/categories.ts'
import { shortDetail } from '../supervisor/notify-facts.ts'
import type { NotificationAskFacts, NotificationFacts } from '../supervisor/notify-facts.ts'
import type { AskState, StepState } from '../supervisor/types.ts'
import { instStepKey } from './machine.ts'
import type { FlowEffectOf, FlowRunState, NodeInst } from './types.ts'

const stepsOf = (inst: NodeInst): StepState[] =>
  [inst.step, ...(inst.sides ?? []).map((x) => x.step)].filter((x): x is StepState => x !== undefined)

export function flowNotificationFacts(
  e: Omit<FlowEffectOf<'notify'>, 't'>,
  s: FlowRunState,
  o: { vendorName: (vendor: string) => string; at: number },
): NotificationFacts {
  const facts: NotificationFacts = {
    run: { runId: s.runId, displayNo: s.displayNo, title: s.title, folder: s.folder, auto: s.config.auto },
  }
  const insts = Object.values(s.insts)
  switch (e.kind) {
    case 'ask': {
      const open: { inst: NodeInst; step: StepState; ask: AskState }[] = insts.flatMap((inst) =>
        stepsOf(inst).flatMap((step) => step.asks.map((ask) => ({ inst, step, ask }))),
      )
      const found = open.find((x) => x.ask.requestId === e.requestId)
      if (found === undefined) break
      const { inst, step, ask } = found
      const vendor = step.vendor ?? s.config.agents[inst.node]?.vendor ?? ''
      const detail = shortDetail(ask.detail, { reason: ask.reason })
      const f: NotificationAskFacts = {
        requestId: ask.requestId,
        step: s.config.agents[inst.node]?.step ?? 'implement',
        vendor,
        vendorName: o.vendorName(vendor),
        kind: ask.kind,
        detail: detail.text,
        expiresAt: ask.expiresAt,
        allowSession: ask.allowSession,
        waiting: open.filter((x) => x.ask.pendingDeny === undefined).length,
      }
      if (detail.cut) f.detailCut = true
      if (ask.reason !== undefined) f.reason = ask.reason
      if (ask.defaultToNo !== undefined) f.defaultToNo = ask.defaultToNo
      facts.ask = f
      break
    }
    case 'gate':
    case 'card': {
      const c = s.cards.find((x) => x.view.id === e.cardId)
      if (c !== undefined)
        facts.card = {
          id: c.view.id,
          kind: c.view.kind,
          title: c.view.title,
          blocking: c.view.blocking,
        }
      break
    }
    case 'completed':
      if (s.outcome !== undefined) {
        facts.completed = {
          outcome: s.outcome,
          durationMs: Math.max(0, (s.endedAt ?? o.at) - s.createdAt),
          costUsd: s.spentUsd,
        }
        if (insts.some((i) => stepsOf(i).some((x) => x.cost?.usd != null && x.cost.basis === 'catalog')))
          facts.completed.costEstimated = true
      }
      break
    case 'failed': {
      const card = s.cards.find((x) => x.view.id === e.cardId)
      const inst = card?.inst !== undefined ? s.insts[card.inst] : undefined
      if (inst?.failure === undefined) break
      const cfg = s.config.agents[inst.node]
      const vendor = inst.step?.vendor ?? cfg?.vendor
      facts.failed = {
        step: instStepKey(s, inst),
        category: inst.failure.category,
        title: categoryTitle(
          inst.failure.category,
          vendor !== undefined && vendor !== '' ? { vendor: o.vendorName(vendor) } : {},
        ),
      }
      break
    }
    case 'stopped':
      break
  }
  return facts
}
