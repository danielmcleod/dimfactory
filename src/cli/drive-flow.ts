// `dimf run` for a Flow workflow: follow the Flow run until it settles. Each node says when it starts and how it
// ended; a card is answered as the run's policy says (gates: --gates, every other card: --cards; `default` takes the
// card's default choice, once per step: a step that fails again ends the run) or left open (once nothing works any more
// the command exits as paused, and `dimf resume` goes on from the card). A step's questions are answered as --asks says,
// or asked at the terminal; Ctrl+C stops the run, a second one within 2 s kills it (both as driveRun does).
import type { Core } from '../core/app-core.ts'
import type { FlowController } from '../core/flow/controller.ts'
import { FLOW_CHOICE, isWorking } from '../core/flow/machine.ts'
import type { FlowCard, FlowRunState } from '../core/flow/types.ts'
import type { AskState } from '../core/supervisor/types.ts'
import { nodeName } from '../shared/workflow.ts'
import type { CardView, PassStatus } from '../shared/run.ts'
import type { RunPolicy } from './args.ts'
import { Interaction } from './cards.ts'
import { queuedBehind } from './drive.ts'
import type { EarlyInterrupts } from './drive.ts'
import { LineReader } from './io.ts'
import type { CliIo } from './io.ts'
import type { RunPrinter } from './render.ts'
import { EXIT, cliName } from './session.ts'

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

/** Every open question of the run, with the node that asks it. */
const openAsks = (s: FlowRunState): { node: string; ask: AskState }[] =>
  Object.values(s.insts).flatMap((i) =>
    [i.step, ...(i.sides ?? []).map((x) => x.step)].flatMap((step) =>
      (step?.asks ?? []).map((ask) => ({ node: i.node, ask })),
    ),
  )

/** What to run to get past a card this command left open. */
function openCardHint(card: CardView, runId: string, cli: string): string {
  const label = card.choices.find((x) => x.id === card.defaultChoice)?.label
  if (label === undefined) return `Waiting on "${card.title}". Answer it in the app.`
  const flag = isGate(card) ? '--gates approve' : '--cards default'
  return `Waiting on "${card.title}". Answer it in the app, or choose "${label}" with: ${cli} resume ${runId} ${flag}`
}

/** `early`: the Ctrl+C presses caught before the run could be followed (driveRun's), replayed with their times. */
export function driveFlowRun(
  core: Core,
  flow: FlowController,
  policy: RunPolicy,
  io: CliIo,
  printer: RunPrinter,
  early?: EarlyInterrupts,
): Promise<number> {
  const cli = cliName(io)
  const interaction = new Interaction(io, policy, printer, new LineReader(io.stdin))
  const label = (s: FlowRunState, node: string): string => {
    const n = s.workflow.graph.nodes.find((x) => x.id === node)
    return n !== undefined ? nodeName(n) : node
  }
  printer.line(`Workflow: ${flow.state.workflow.name} (Flow engine)`)
  return new Promise<number>((done) => {
    const said = new Map<string, PassStatus>()
    const handled = new Set<string>()
    /** The cards the default was taken on, by step and kind: a second one on the same step is not retried again. */
    const defaulted = new Set<string>()
    /** The cards left open for the user. */
    const left = new Set<string>()
    /** The questions being answered, by request id. */
    const asking = new Map<string, AbortController>()
    let finished = false
    let hard = false
    let lastInterrupt = 0
    const finish = (code: number, why?: string): void => {
      if (finished) return
      finished = true
      off()
      offInterrupt()
      for (const ac of asking.values()) ac.abort()
      printer.endLine()
      if (why !== undefined) printer.line(why)
      done(code)
    }
    const choose = (card: CardView, choiceId: string, input?: string | string[]): void => {
      printer.line(`${card.title}: ${card.choices.find((x) => x.id === choiceId)?.label ?? choiceId}`)
      void flow
        .command({ kind: 'card', cardId: card.id, choiceId, ...(input !== undefined ? { input } : {}) })
        .then((r) => {
          if (!r.ok) printer.line(`  ${card.title}: ${r.error.message}`)
        })
    }
    const answer = (c: FlowCard): void => {
      const card = c.view
      const takeDefault = isGate(card) ? policy.gates === 'approve' : policy.cards === 'default'
      if (takeDefault && card.defaultChoice !== undefined) {
        const key = `${c.inst ?? ''}:${card.kind}`
        if (!defaulted.has(key)) {
          defaulted.add(key)
          choose(card, card.defaultChoice, defaultInput(card))
          return
        }
        // The default was taken here already and the step failed again: the run ends as failed, never in a loop.
        if (card.kind === 'nodeFailed' && card.choices.some((x) => x.id === FLOW_CHOICE.stop)) {
          printer.line(`${card.title}: it failed again after the default choice.`)
          choose(card, FLOW_CHOICE.stop)
          return
        }
      }
      left.add(card.id)
      printer.line(`? ${card.title}`)
    }
    const answerAsk = (step: string, ask: AskState): void => {
      const { requestId } = ask
      const ac = new AbortController()
      asking.set(requestId, ac)
      void interaction.decideAsk(step, ask, core.clock.now, ac.signal).then(async (o) => {
        if (finished || ac.signal.aborted || o.kind !== 'answer') return
        const r = await flow.command({ kind: 'answer', requestId, decision: o.decision, via: 'cli' })
        if (!r.ok) printer.line(`  ${r.error.message}`)
      })
    }
    const look = (s: FlowRunState): void => {
      if (finished) return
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
        answer(c)
      }
      const asks = openAsks(s)
      for (const [id, ac] of asking) {
        if (asks.some((x) => x.ask.requestId === id)) continue
        // Answered elsewhere, timed out or its step ended: nothing is asked any more.
        ac.abort()
        asking.delete(id)
      }
      for (const x of asks) if (!asking.has(x.ask.requestId)) answerAsk(label(s, x.node), x.ask)
      switch (s.status) {
        case 'completed':
          printer.line(`Run #${s.displayNo} completed${s.outcome !== undefined ? `: ${s.outcome}` : ''}`)
          finish(EXIT.completed)
          return
        case 'cancelled':
          finish(hard ? EXIT.hardInterrupt : EXIT.cancelled)
          return
        case 'failed':
          finish(EXIT.failed)
          return
        case 'paused':
          finish(EXIT.paused)
          return
        case 'waiting': {
          // Steps beside the card go on; the command ends once nothing works any more.
          const open = s.cards.find((c) => left.has(c.view.id))
          if (open !== undefined && s.cards.every((c) => left.has(c.view.id)) && !isWorking(s))
            finish(EXIT.paused, openCardHint(open.view, s.runId, cli))
          return
        }
        case 'queued': {
          const b = queuedBehind(core, s.runId, cli)
          if (b !== undefined) finish(b.code, b.why)
          return
        }
        case 'running':
          return
      }
    }
    const off = flow.subscribe((s) => look(s))
    const onPress = (now: number): void => {
      if (finished) return
      if (lastInterrupt > 0 && now - lastInterrupt <= 2000) {
        hard = true
        printer.line('Killing all vendor processes…')
        void core.killAll().finally(() => finish(EXIT.hardInterrupt))
        return
      }
      lastInterrupt = now
      printer.line('Stopping the run (press Ctrl+C again within 2 s to kill it)…')
      void flow.command({ kind: 'stop' }).then((r) => {
        if (!r.ok) printer.line(`  ${r.error.message}`)
      })
    }
    const offInterrupt = io.onInterrupt(() => onPress(Date.now()))
    // Presses from before this point (the handler above is in place first, so none falls between the two).
    for (const at of early?.take() ?? []) onPress(at)
    look(flow.state)
  })
}
