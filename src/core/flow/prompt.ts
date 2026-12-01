// A Flow run's prompt values: the agent's template (its role's kind) rendered like any pass prompt, with the run's
// task, brief and memory, `{{plan}}` (the latest plan as its gate left it), `{{diff}}` (read by the controller: the
// reviewers see the run's base to the latest editing node's end, Fix its base to its own start, the re-check what Fix
// changed), `{{findings}}` (the open findings, or for the re-check those Fix was given), `{{verify}}` (the nearest
// check before the node), the steps' own values (Clarify's questions, Research's lenses) and `{{output.<node>}}`:
// a node's latest answer, or its JSON pretty-printed. Pure.
import { outputNodeOf, parseTemplate, placeholdersOf } from '../prompts/template.ts'
import type { TemplateValues } from '../prompts/template.ts'
import { renderFindings } from '../findings/render.ts'
import { renderVerifySection } from '../verify/render.ts'
import { renderAccess, renderLenses } from '../research/lenses.ts'
import { readTemplateFile } from '../prompts/resolve.ts'
import type { Finding } from '../../shared/findings.ts'
import type { FlowGraph } from './graph.ts'
import { upstreamOf } from './graph.ts'
import type { FlowRunState, InstId, NodeInst } from './types.ts'

/** A node's output as `{{output.<node>}}` shows it: its JSON pretty-printed, else its text. */
export function outputText(out: { text: string; json?: unknown } | undefined): string | null {
  if (out === undefined) return null
  if (out.json !== undefined) {
    try {
      return JSON.stringify(out.json, null, 2)
    } catch {
      return out.text
    }
  }
  return out.text
}

/** The open findings: the merged list, less those the Fix gate left out. */
export function openFindings(s: Pick<FlowRunState, 'findings'>): Finding[] {
  const f = s.findings
  const sel = f.selectedIds
  if (sel === undefined) return f.list
  return f.list.filter((x) => !sel.seen.includes(x.id) || sel.chosen.includes(x.id))
}

/** The latest instance of each node (by the order instances began). */
export function latestInst(s: Pick<FlowRunState, 'insts' | 'order'>, node: string): NodeInst | undefined {
  for (let i = s.order.length - 1; i >= 0; i--) {
    const inst = s.insts[s.order[i] as InstId]
    if (inst?.node === node) return inst
  }
  return undefined
}

/** The nearest check before `node` that has a verdict (its results feed `{{verify}}`). */
export function nearestCheck(
  s: FlowRunState,
  g: FlowGraph,
  node: string,
): { node: string; results: FlowRunState['checks'][string]['results'] } | undefined {
  for (const id of upstreamOf(g, node)) {
    const c = s.checks[id]
    if (c !== undefined && g.nodes.get(id)?.kind === 'check') return { node: id, results: c.results }
  }
  return undefined
}

/** The Fix the re-check checks: the latest Fix-role instance before it (the same loop round first). */
export function fixBefore(s: FlowRunState, inst: NodeInst): NodeInst | undefined {
  let any: NodeInst | undefined
  for (let i = s.order.length - 1; i >= 0; i--) {
    const x = s.insts[s.order[i] as InstId]
    if (x === undefined || x.id === inst.id) continue
    if (s.config.agents[x.node]?.role !== 'fix') continue
    if (x.ctx === inst.ctx && x.round === inst.round) return x
    any ??= x
  }
  return any
}

/** The `{{output.<node>}}` names a template uses (read from its file; none when it cannot be read). */
export function outputNamesOf(templatePath: string): string[] {
  const file = readTemplateFile(templatePath)
  if (file === undefined) return []
  return placeholdersOf(parseTemplate(file.text).nodes).filter((n) => outputNodeOf(n) !== undefined)
}

/**
 * Every value an agent node's prompt may use (render keeps only what its kind allows). `diff`: the patch the
 * controller read for the spawn's range (null: none).
 */
export function promptValues(
  s: FlowRunState,
  g: FlowGraph,
  inst: NodeInst,
  o: { diff: string | null; outputs?: readonly string[] },
): TemplateValues {
  const cfg = s.config.agents[inst.node]
  const kind = cfg?.templateKind
  const values: Record<string, string | null> = {
    task: s.task,
    brief: s.brief ?? null,
    memory: s.memory ?? null,
    plan: kind === 'plan' ? null : (s.plan?.text ?? null),
    diff: o.diff,
  }
  // `{{findings}}`: what Fix is given; the re-check is asked about what its Fix was given.
  if (kind === 'fix') values['findings'] = renderFindings(inst.given ?? openFindings(s))
  else if (kind === 'recheck') values['findings'] = renderFindings(inst.given ?? [])
  const check = nearestCheck(s, g, inst.node)
  if (check !== undefined) {
    const v = renderVerifySection(check.results)
    values['verify'] = v === '' ? null : v
  }
  if (kind === 'clarify') values['questions'] = String(s.config.clarifyQuestions)
  if (kind === 'research') {
    values['lenses'] = renderLenses(s.config.research?.lenses ?? [])
    values['access'] = renderAccess(s.config.research?.web === true)
  }
  if (kind === 'plan') values['research'] = s.research?.kept ?? null
  for (const name of o.outputs ?? []) {
    const node = outputNodeOf(name)
    if (node !== undefined) values[name] = outputText(s.outputs[node])
  }
  return values
}
