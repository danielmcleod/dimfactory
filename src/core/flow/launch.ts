// An agent node's launch: StartOptions for `adapter.start` through the supervisor's own startOptionsFor (the
// session, the outputSchema of Clarify, Research and the acceptance review, effort, the vendor's extra args, a local
// preset), with the node's own Extensions level where it names one. The prompt is the agent's template rendered with
// the node's values (prompt.ts).
import type { ResolvedConfig } from '../../shared/config-schema.ts'
import { allowedFor, passExtensionsPlan } from '../../shared/extensions.ts'
import { configPassOf } from '../../shared/run.ts'
import type { StartOptions } from '../adapters/types.ts'
import { startOptionsFor } from '../supervisor/effects.ts'
import type { StartInput } from '../supervisor/effects.ts'
import { runConfigFromResolved } from '../supervisor/machine.ts'
import { renderPassPrompt } from '../prompts/resolve.ts'
import type { FlowGraph } from './graph.ts'
import { outputNamesOf, promptValues } from './prompt.ts'
import { dividePrompt, mergePrompt, partBlock } from './split-prompt.ts'
import type { FlowEffectOf, FlowRunState } from './types.ts'

export interface FlowStart {
  runId: string
  cwd: string
  config: ResolvedConfig
  state: FlowRunState
  spawn: FlowEffectOf<'spawn'>
  prompt: string
  tap?: StartInput['tap']
  preassignSessionId?: boolean
  onSession?: StartInput['onSession']
  trustFolder?: boolean
  scratchDir?: string
}

/** StartOptions for an agent node's spawn. */
export function flowStartOptions(i: FlowStart): StartOptions {
  const rc = runConfigFromResolved(i.config)
  const e = i.spawn
  const o = startOptionsFor({
    runId: i.runId,
    cwd: i.cwd,
    config: i.config,
    state: { allowRules: i.state.allowRules, config: { passes: rc.passes } },
    spawn: {
      step: e.step,
      vendor: e.vendor,
      model: e.model,
      ...(e.effort !== undefined ? { effort: e.effort } : {}),
      mode: e.mode,
      launch: e.launch,
    },
    prompt: i.prompt,
    ...(i.tap !== undefined ? { tap: i.tap } : {}),
    ...(i.preassignSessionId !== undefined ? { preassignSessionId: i.preassignSessionId } : {}),
    ...(i.onSession !== undefined ? { onSession: i.onSession } : {}),
    ...(i.trustFolder === true ? { trustFolder: true } : {}),
    ...(i.scratchDir !== undefined ? { scratchDir: i.scratchDir } : {}),
  })
  // The node's own Extensions level (else its pass's, as startOptionsFor chose).
  const nodeId = i.state.insts[e.inst]?.node
  const own = nodeId !== undefined ? i.state.config.agents[nodeId]?.extensions : undefined
  if (own !== undefined && o.extensions !== undefined && own !== o.extensions.level) {
    const pass = configPassOf(e.step, rc.passes)
    const plan = passExtensionsPlan({
      pass,
      vendor: e.vendor,
      level: own,
      allowed: allowedFor(i.config.extensions, e.vendor),
      tools: (i.config as Partial<ResolvedConfig>).tools,
    })
    o.extensions = {
      level: plan.level,
      mcp: plan.mcp,
      skills: plan.skills,
      ...(plan.mcpWithoutAsking.length > 0 ? { mcpWithoutAsking: plan.mcpWithoutAsking } : {}),
      ...(o.extensions.scratchDir !== undefined ? { scratchDir: o.extensions.scratchDir } : {}),
    }
  }
  return o
}

/**
 * The prompt of an agent node's spawn: its template (the agent's, resolved when the run was made) rendered as its
 * role's kind with `{{output.<node>}}` allowed. Throws TemplateError / PromptResolveError (the spawn then fails as
 * config_invalid).
 */
export function flowPrompt(
  s: FlowRunState,
  g: FlowGraph,
  e: FlowEffectOf<'spawn'>,
  diff: string | null,
): { text: string; warnings: string[] } {
  const inst = s.insts[e.inst]
  const cfg = inst !== undefined ? s.config.agents[inst.node] : undefined
  if (inst === undefined || cfg === undefined) throw new Error(`no agent node for ${e.inst}`)
  // A Split node's planner and merge agent take Dim Factory's own prompts; a part's builder its agent's, plus its part.
  const node = g.nodes.get(inst.node)
  if (e.split === 'divide' && node?.kind === 'split') return { text: dividePrompt(s, node), warnings: [] }
  if (e.split === 'merge') return { text: mergePrompt(s, inst), warnings: [] }
  const outputs = outputNamesOf(cfg.template)
  const values = promptValues(s, g, inst, { diff, outputs })
  const planEnabled = typeof values['plan'] === 'string' && values['plan'].trim() !== ''
  const r = renderPassPrompt(cfg.templateKind, { path: cfg.template }, values, {
    outputs: true,
    ...(cfg.templateKind === 'implement' || cfg.templateKind === 'tests' ? { planEnabled } : {}),
  })
  const part = e.split === 'part' && e.part !== undefined ? partBlock(inst.split?.parts ?? [], e.part) : ''
  return { text: r.text + part, warnings: r.warnings.map((w) => w.message) }
}
