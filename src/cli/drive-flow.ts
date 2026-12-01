// `dimf run` for a Flow workflow: follow the Flow run until it settles. Each node says when it starts and how it
// ended; a card is answered as the run's policy says (gates: --gates, every other card: --cards; `default` takes the
// card's default choice) or left open (the run waits, and the command exits as paused). Ctrl+C stops the run.
import type { Core } from '../core/app-core.ts'
import type { FlowController } from '../core/flow/controller.ts'
import type { FlowRunState } from '../core/flow/types.ts'
import { nodeName } from '../shared/workflow.ts'
import type { CardView, PassStatus } from '../shared/run.ts'
import type { RunPolicy } from './args.ts'
import type { CliIo } from './io.ts'
import type { RunPrinter } from './render.ts'
import { EXIT } from './session.ts'

const WORD: Readonly<Partial<Record<PassStatus, string>>> = {
  running: 'running',
  waiting: 'waiting for you',
  paused: 'paused',
  done: 'done',
  skipped: 'skipped',
  failed: 'failed',
  cancelled: 'stopped',
}

const isGate = (c: CardView): boolean =>
  c.kind === 'gate:afterPlan' || c.kind === 'gate:beforeFix' || c.kind === 'flowGate'

/** The input a card's default choice takes (the plan as written, every finding), when it takes one. */
function defaultInput(c: CardView): string | string[] | undefined {
  const choice = c.choices.find((x) => x.id === c.defaultChoice)
  if (choice?.input === 'plan') return (c.payload as { plan?: string } | undefined)?.plan ?? c.body
  if (choice?.input === 'findings') return (c.payload as { selected?: string[] } | undefined)?.selected ?? []
  return undefined
}

export function driveFlowRun(
  core: Core,
  flow: FlowController,
  policy: RunPolicy,
  io: CliIo,
  printer: RunPrinter,
): Promise<number> {
  const label = (s: FlowRunState, node: string): string => {
    const n = s.workflow.graph.nodes.find((x) => x.id === node)
    return n !== undefined ? nodeName(n) : node
  }
  printer.line(`Workflow: ${flow.state.workflow.name} (Flow engine)`)
  return new Promise<number>((done) => {
    const said = new Map<string, PassStatus>()
    const handled = new Set<string>()
    let finished = false
    const finish = (code: number): void => {
      if (finished) return
      finished = true
      off()
      offInterrupt()
      printer.endLine()
      done(code)
    }
    const look = (s: FlowRunState): void => {
      for (const id of s.order) {
        const inst = s.insts[id]
        if (inst === undefined || inst.kind === 'start' || inst.kind === 'end' || inst.kind === 'join')
          continue
        if (said.get(id) === inst.status || (inst.status === 'skipped' && inst.dead === true)) continue
        said.set(id, inst.status)
        const word = WORD[inst.status]
        if (word === undefined) continue
        const round = inst.round > 1 ? ` (round ${inst.round})` : ''
        printer.line(
          `${label(s, inst.node)}${round}: ${word}${inst.reason !== undefined && inst.status !== 'done' ? ` (${inst.reason})` : ''}`,
        )
      }
      for (const c of s.cards) {
        if (handled.has(c.view.id)) continue
        handled.add(c.view.id)
        const card = c.view
        const how = isGate(card) ? policy.gates : policy.cards === 'default' ? 'approve' : policy.cards
        if (how === 'approve' && card.defaultChoice !== undefined) {
          const input = defaultInput(card)
          printer.line(
            `${card.title}: ${card.choices.find((x) => x.id === card.defaultChoice)?.label ?? card.defaultChoice}`,
          )
          void flow.command({
            kind: 'card',
            cardId: card.id,
            choiceId: card.defaultChoice,
            ...(input !== undefined ? { input } : {}),
          })
          continue
        }
        if (how === 'stop') {
          printer.line(`${card.title}: stopping the run`)
          void flow.command({ kind: 'stop' })
          continue
        }
        printer.line(`? ${card.title}`)
        printer.line(`  Answer it in the app (dim-factory), or run again with --gates approve.`)
        finish(EXIT.paused)
        return
      }
      switch (s.status) {
        case 'completed':
          printer.line(`Run #${s.displayNo} completed${s.outcome !== undefined ? `: ${s.outcome}` : ''}`)
          finish(EXIT.completed)
          return
        case 'cancelled':
          finish(EXIT.cancelled)
          return
        case 'failed':
          finish(EXIT.failed)
          return
        case 'paused':
          finish(EXIT.paused)
          return
        case 'queued':
        case 'running':
        case 'waiting':
          return
      }
    }
    const off = flow.subscribe((s) => look(s))
    const offInterrupt = io.onInterrupt(() => {
      printer.line('Stopping the run…')
      void flow.command({ kind: 'stop' })
    })
    void core
    look(flow.state)
  })
}
