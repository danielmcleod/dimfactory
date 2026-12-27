// Fake-Claude scenarios for Flow runs. A Flow run's agents are told apart by a marker in their prompt (each custom
// agent's template starts with one), not by argv: one script per permission mode (`acceptEdits` for editing nodes,
// `dontAsk` for read-only ones) reads the prompt, branches on the first marker it finds and answers that case's text
// (after writing its file, or sleeping). The answers are built from the real Claude recordings (C08a for an editing
// pass, C02 for a read-only one), the recorded final answer replaced. A case may be bound to a model (`--model`), for a
// Best of node's sides, which get the same prompt. The home also gets the agents, their prompts and the workflows.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFakeLog } from '../../fake-cli/harness.ts'
import { STDIO, loadConverter, makeHome, makeSandbox } from '../run/scenario.ts'
import type { Scenario } from '../run/scenario.ts'
import type { Agent, Workflow } from '../../../src/shared/workflow.ts'

const ADAPTER_FIXTURES = fileURLToPath(new URL('../adapters/fixtures/', import.meta.url))

type Op = Record<string, unknown> & { op: string }

export interface FlowCase {
  /** A regular expression the prompt (the stdin user line, as JSON) must match: usually a marker. */
  when: string
  text: string
  write?: { path: string; content: string }
  sleepMs?: number
  /** Only a spawn with this `--model` takes the case (a Best of side). */
  model?: string
}

export interface FlowScenarioSpec {
  edit?: FlowCase[]
  read?: FlowCase[]
}

const frame = (line: unknown): Record<string, unknown> | undefined => {
  if (typeof line !== 'string') return undefined
  try {
    const v: unknown = JSON.parse(line)
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}
const rec = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

/** The recorded answer replaced by `text` (one text delta before the result, the result and assistant text set). */
function answer(ops: Op[], text: string): Op[] {
  let template: Record<string, unknown> | undefined
  const out: Op[] = []
  for (const op of ops) {
    const f = op.op === 'stdout' ? frame(op['line']) : undefined
    const ev = rec(f?.['event'])
    if (
      f?.['type'] === 'stream_event' &&
      ev?.['type'] === 'content_block_delta' &&
      rec(ev['delta'])?.['type'] === 'text_delta'
    ) {
      template ??= f
      continue
    }
    if (f?.['type'] === 'assistant') {
      const msg = rec(f['message'])
      const items = Array.isArray(msg?.['content']) ? (msg['content'] as unknown[]) : []
      if (msg !== undefined && items.some((c) => rec(c)?.['type'] === 'text')) {
        msg['content'] = items.map((c) => (rec(c)?.['type'] === 'text' ? { type: 'text', text } : c))
        out.push({ op: 'stdout', line: JSON.stringify(f) })
        continue
      }
    }
    if (f?.['type'] === 'result') {
      const delta = structuredClone(
        template ?? {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } },
          parent_tool_use_id: null,
        },
      )
      const d = rec(rec(delta['event'])?.['delta'])
      if (d !== undefined) d['text'] = text
      out.push({ op: 'stdout', line: JSON.stringify(delta) })
      out.push({ op: 'stdout', line: JSON.stringify({ ...f, result: text }) })
      continue
    }
    out.push(op)
  }
  return out
}

async function recording(id: string): Promise<{ head: Op[]; tail: Op[] }> {
  const convert = await loadConverter()
  const ops = convert(readFileSync(join(STDIO, id, 'recording.jsonl'), 'utf8'))
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('//') && !l.startsWith('#'))
    .map((l) => JSON.parse(l) as Op)
  const u = ops.findIndex((o) => o.op === 'expectStdin' && rec(o['match'])?.['type'] === 'user')
  if (u < 0) throw new Error(`${id}: no user message`)
  return { head: ops.slice(0, u), tail: ops.slice(u + 1) }
}

/** One script: the recording's handshake, the prompt, a branch per case, each case's answer. */
async function branchingScript(
  recordingId: string,
  cases: readonly FlowCase[],
  fallback: string,
): Promise<Op[]> {
  const { head, tail } = await recording(recordingId)
  const ops: Op[] = [
    ...head,
    { op: 'expectStdin', match: { type: 'user', message: '$_' } },
    {
      op: 'branch',
      on: 'last',
      cases: cases.map((c, i) => ({ matchRegex: c.when, goto: `case${i}` })),
      default: 'fallback',
    },
  ]
  cases.forEach((c, i) => {
    ops.push({ op: 'label', name: `case${i}` })
    if (c.sleepMs !== undefined) ops.push({ op: 'sleep', ms: c.sleepMs })
    if (c.write !== undefined) ops.push({ op: 'writeFile', path: c.write.path, content: c.write.content })
    ops.push(...answer(tail, c.text))
  })
  ops.push({ op: 'label', name: 'fallback' }, ...answer(tail, fallback))
  return ops
}

export interface FlowScenario extends Scenario {
  root: string
}

export async function makeFlowScenario(spec: FlowScenarioSpec): Promise<FlowScenario> {
  const root = mkdtempSync(join(tmpdir(), 'dim-run-flow-'))
  const dir = join(root, 'scenario')
  mkdirSync(dir, { recursive: true })
  const entries: { match: Record<string, string[]>; script: string; repeat?: boolean }[] = [
    {
      match: { argvIncludes: ['--version'] },
      script: join(ADAPTER_FIXTURES, 'version.script.jsonl'),
      repeat: true,
    },
    {
      match: { argvIncludes: ['auth', 'status'] },
      script: join(ADAPTER_FIXTURES, 'auth-status.script.jsonl'),
      repeat: true,
    },
    {
      match: { argvIncludes: ['-p', 'default'] },
      script: join(STDIO, 'C16-probe-handshake', 'recording.jsonl'),
      repeat: true,
    },
  ]
  const write = (name: string, ops: Op[]): string => {
    const file = join(dir, `${name}.script.jsonl`)
    writeFileSync(file, `${ops.map((o) => JSON.stringify(o)).join('\n')}\n`)
    return file
  }
  const modes: [string, string, FlowCase[], string][] = [
    ['edit', 'acceptEdits', spec.edit ?? [], 'C08a-session-id-implement'],
    ['read', 'dontAsk', spec.read ?? [], 'C02-review-shape'],
  ]
  for (const [name, mode, cases, rec] of modes) {
    // A case bound to a model gets its own script, matched first by `--model`.
    const models = [...new Set(cases.map((c) => c.model).filter((m): m is string => m !== undefined))]
    for (const m of models) {
      const bound = [...cases.filter((c) => c.model === m), ...cases.filter((c) => c.model === undefined)]
      entries.push({
        match: { argvIncludes: ['-p', mode, '--model', m] },
        script: write(`${name}-${m}`, await branchingScript(rec, bound, 'NO FINDINGS')),
        repeat: true,
      })
    }
    entries.push({
      match: { argvIncludes: ['-p', mode] },
      script: write(
        name,
        await branchingScript(
          rec,
          cases.filter((c) => c.model === undefined),
          'NO FINDINGS',
        ),
      ),
      repeat: true,
    })
  }
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(entries, null, 2))
  const log = join(root, 'fake.log.jsonl')
  const state = join(root, 'fake-state')
  return {
    root,
    dir,
    log,
    state,
    env: { FAKE_CLI_SCRIPT: dir, FAKE_CLI_LOG: log, FAKE_CLI_STATE: state, FAKE_CLI_TIMEOUT_MS: '30000' },
    entries: () => readFakeLog(log),
  }
}

/** A custom agent and its prompt, in the user's layer of `home`. */
export function writeAgent(home: string, a: Omit<Agent, 'version' | 'promptTemplate'>, prompt: string): void {
  mkdirSync(join(home, 'agents'), { recursive: true })
  mkdirSync(join(home, 'prompts'), { recursive: true })
  const agent: Agent = { ...a, version: 1, promptTemplate: `agent-${a.id}` }
  writeFileSync(join(home, 'agents', `${a.id}.json`), JSON.stringify(agent, null, 2))
  writeFileSync(join(home, 'prompts', `agent-${a.id}.md`), prompt)
}

export function writeWorkflowFile(home: string, w: Workflow): void {
  mkdirSync(join(home, 'workflows'), { recursive: true })
  writeFileSync(join(home, 'workflows', `${w.id}.json`), JSON.stringify(w, null, 2))
}

let x = 0
/** A workflow from nodes (positions filled in) and [from, to, handle?] connections. */
export function workflowOf(
  id: string,
  nodes: Record<string, unknown>[],
  edges: [string, string, string?][],
): Workflow {
  return {
    id,
    version: 1,
    name: id,
    nodes: nodes.map((n) => ({ position: { x: (x += 200), y: 0 }, ...n })) as unknown as Workflow['nodes'],
    edges: edges.map(([from, to, h], i) => ({
      id: `e${i}`,
      from,
      to,
      ...(h !== undefined ? { fromHandle: h } : {}),
    })),
  }
}

/** A home pointing at the fake, and a git sandbox with the check script (untracked, so in every snapshot). */
export async function flowWorld(
  sc: FlowScenario,
  files: Record<string, string> = {},
): Promise<{ home: string; folder: string }> {
  const { home } = await makeHome(sc, mkdtempSync(join(tmpdir(), 'dim-run-home-')))
  const folder = makeSandbox()
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(folder, rel, '..'), { recursive: true })
    writeFileSync(join(folder, rel), text)
  }
  return { home, folder }
}
