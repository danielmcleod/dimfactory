// Helpers shared by the Workflows mode, Flow engine and Workflow Lab specs (workflows-editor.spec.ts,
// workflows-flow.spec.ts, workflows-lab.spec.ts): workflow copies seeded into the isolated home before launch and read
// back from it, the way into Workflows mode and to one workflow in its library, the composer's Workflow picker, the
// canvas's node places, and the fake Claude for Flow runs. A Flow run's agents are told apart by a marker their prompt
// starts with (tests/integration/flow/flow-scenario.ts does the same for core): one script per permission mode
// (`acceptEdits` for editing nodes, `dontAsk` for read-only ones) reads the prompt, branches on the first marker it
// finds and answers that case (after writing its file or sleeping), or fails (stderr, then exit 3) for a node that
// fails. The answers are the real Claude recordings (C08a for an editing pass, C02 for a read-only one) with the final
// answer replaced. Everything lives under the test's temp root.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { RunSummary } from '../../src/shared/run.ts'
import { builtinWorkflow } from '../../src/shared/workflow.ts'
import type { Workflow } from '../../src/shared/workflow.ts'
import { STDIO, loadConverter } from '../integration/run/scenario.ts'
import type { Scenario } from '../integration/run/scenario.ts'
import { expect } from './harness.ts'
import type { E2EHarness } from './harness.ts'

export const EM_DASH = String.fromCodePoint(0x2014)

/** What Implement writes in the classic runs (so each run changes something). */
export const VERSION_FILE = { path: 'src/version.ts', content: 'export const version = "1.0.0"\n' }

/** A copy of the Built-in in the user's layer (`<home>/workflows/<id>.json`), written before launch. */
export function seedCopy(
  home: string,
  id: string,
  name: string,
  edit: (wf: Workflow) => void = () => undefined,
): Workflow {
  const wf: Workflow = { ...builtinWorkflow(), id, name, basedOn: 'builtin' }
  edit(wf)
  mkdirSync(join(home, 'workflows'), { recursive: true })
  writeFileSync(join(home, 'workflows', `${id}.json`), `${JSON.stringify(wf, null, 2)}\n`)
  return wf
}

/** A node of the workflow, as a record (its kind's own fields). */
export function nodeOf(wf: Workflow, id: string): Record<string, unknown> {
  const n = wf.nodes.find((x) => x.id === id)
  if (n === undefined) throw new Error(`${wf.id} has no node ${id}`)
  return n
}

export function workflowFile(home: string, id: string): string {
  return join(home, 'workflows', `${id}.json`)
}

/** A workflow file in the user's layer as it is on disk now. */
export function readWorkflow(home: string, id: string): Workflow {
  return JSON.parse(readFileSync(workflowFile(home, id), 'utf8')) as Workflow
}

/** The user's dimfactory.json as it is on disk now. */
export function readUserConfig(home: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(home, 'dimfactory.json'), 'utf8')) as Record<string, unknown>
}

/** A toast saying `text`. */
export function toastSaying(page: Page, text: string): ReturnType<Page['locator']> {
  return page.getByRole('region', { name: 'Notifications' }).locator('li[data-toast-id]', { hasText: text })
}

/** The sidebar's switch to Workflows: the editor opens on the Built-in. */
export async function enterWorkflows(page: Page): Promise<void> {
  const option = page.getByTestId('experience-workflows')
  await option.click()
  await expect(option).toHaveAttribute('aria-checked', 'true')
  await expect(page).toHaveURL(/#\/workflows$/)
  await expect(page.getByTestId('workflows-page')).toBeVisible()
  await expect(page.getByTestId('workflow-editor')).toHaveAttribute('data-workflow', 'builtin')
}

/** The library side (it gives way to Details when a node is selected), then one workflow from it. */
export async function openFromLibrary(page: Page, id: string): Promise<void> {
  await showLibrary(page)
  await page.getByTestId(`workflow-item-${id}`).click()
  await expect(page).toHaveURL(new RegExp(`#/workflows/${id}$`))
  await expect(page.getByTestId('workflow-editor')).toHaveAttribute('data-workflow', id)
}

export async function showLibrary(page: Page): Promise<void> {
  const tab = page.getByTestId('workflows-side-library')
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('workflow-library')).toBeVisible()
}

/** Select a node on the canvas: the Details side opens with its inspector. */
export async function selectNode(page: Page, id: string): Promise<void> {
  await page.getByTestId(`workflow-node-${id}`).click()
  await expect(page.getByTestId('workflows-side-details')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('workflow-inspector')).toBeVisible()
}

/** Save the open copy once core has checked the draft, and wait for "Saved". */
export async function saveWorkflow(page: Page): Promise<void> {
  const save = page.getByTestId('workflow-save')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page.getByTestId('workflow-save-status')).toHaveText('Saved')
  await expect(save).toBeDisabled()
}

/** Where the canvas draws each node now (React Flow's node wrappers: `translate(x, y)`), by node id. */
export async function canvasPlaces(page: Page): Promise<Record<string, string>> {
  return page
    .getByTestId('workflow-canvas')
    .locator('.react-flow__node')
    .evaluateAll((els) =>
      Object.fromEntries(
        els.map((el) => [el.getAttribute('data-id') ?? '', (el as HTMLElement).style.transform]),
      ),
    )
}

/**
 * The Dashboard composer: the sandbox, the task, then `workflow` from the Workflow row's menu, and Run. Resolves once
 * the Run view of the new run is open.
 */
export async function runWithWorkflow(
  e2e: E2EHarness,
  page: Page,
  task: string,
  workflow: { id: string; name: string },
): Promise<RunSummary> {
  await expect(page.getByTestId('composer')).toBeVisible()
  const folder = page.getByTestId('composer-folder-input')
  await folder.fill(e2e.sandbox)
  await folder.press('Enter')
  await page.getByTestId('composer-task').fill(task)
  await expect(page.getByTestId('composer-passes')).toContainText('Claude')
  const picker = page.getByTestId('composer-workflow')
  await expect(picker).toBeEnabled()
  await picker.click()
  await page.getByTestId(`composer-workflow-option-${workflow.id}`).click()
  await expect(picker).toContainText(workflow.name)
  await expect(page.getByTestId('composer-run')).toBeEnabled()
  await page.getByTestId('composer-run').click()
  await expect(page).toHaveURL(/#\/runs\/[^/]+$/)
  const run = await e2e.onlyRun()
  await expect(page).toHaveURL(new RegExp(`#/runs/${run.runId}$`))
  await expect(page.getByTestId('run-view')).toBeVisible()
  return run
}

/**
 * Every element that scrolls (overflow auto or scroll, content past its box) besides <main>, and the document itself
 * when it scrolls: an empty list is "one scroll region" (UI standards). A marked inner region counts here only while it
 * really scrolls, unlike git-helpers' auditScreen, which also refuses a marked region that is not on its whitelist.
 */
export async function scrollersBesidesMain(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = []
    const doc = document.documentElement
    if (doc.scrollHeight > doc.clientHeight + 1) out.push('the document scrolls')
    const main = document.querySelector('main')
    for (const el of document.body.querySelectorAll('*')) {
      if (el === main) continue
      const s = getComputedStyle(el)
      const y = (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1
      const x = (s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1
      if (y || x) {
        const id = el.getAttribute('data-testid') ?? el.getAttribute('data-scroll-region') ?? el.tagName
        out.push(`${id} scrolls ${y ? 'vertically' : 'sideways'}`)
      }
    }
    return out
  })
}

// ---- the fake Claude for Flow runs ------------------------------------------------------------------------------

type Op = Record<string, unknown> & { op: string }

export interface FlowCase {
  /** A regular expression the prompt (the stdin user line, as JSON) must match: a marker. */
  when: string
  /** The answer (default `DONE`). */
  text?: string
  write?: { path: string; content: string }
  /** Sleep this long before answering (the node stays Running on the Graph tab for a while). */
  sleepMs?: number
  /** Fail instead of answering: this line on stderr, then exit 3 (every spawn of the case fails). */
  fail?: string
}

export interface FlowSpec {
  /** Editing nodes (`acceptEdits`). */
  edit?: FlowCase[]
  /** Read-only nodes (`dontAsk`). */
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

/** The recorded answer replaced by `text` (one text delta before the result; the result and assistant text set). */
function answer(ops: readonly Op[], text: string): Op[] {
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
    out.push(structuredClone(op))
  }
  return out
}

/** A recording split at its user message: the handshake before it, the answer after it. */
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

/** One script: the handshake, the prompt, a branch per case, each case's answer or failure, else `NO FINDINGS`. */
async function branchingScript(recordingId: string, cases: readonly FlowCase[]): Promise<Op[]> {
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
    if (c.fail !== undefined) {
      ops.push({ op: 'stderr', line: c.fail }, { op: 'exit', code: 3 })
      return
    }
    if (c.write !== undefined) ops.push({ op: 'writeFile', path: c.write.path, content: c.write.content })
    ops.push(...answer(tail, c.text ?? 'DONE'))
  })
  ops.push({ op: 'label', name: 'fallback' }, ...answer(tail, 'NO FINDINGS'))
  return ops
}

interface Entry {
  match: { argvIncludes?: string[]; argvExcludes?: string[] }
  script: string
  repeat?: boolean
}

/**
 * The harness's `editScenario` for a Flow run (built before launch, since the recordings are converted
 * asynchronously): the scenario keeps makeScenario's probe entries (`--version`, `auth status`, the `-p default`
 * handshake) and gets one repeatable branching script per permission mode in place of the classic passes.
 */
export async function flowScenario(spec: FlowSpec): Promise<(sc: Scenario) => void> {
  const scripts: { name: string; mode: string; ops: Op[] }[] = [
    {
      name: 'flow-edit',
      mode: 'acceptEdits',
      ops: await branchingScript('C08a-session-id-implement', spec.edit ?? []),
    },
    { name: 'flow-read', mode: 'dontAsk', ops: await branchingScript('C02-review-shape', spec.read ?? []) },
  ]
  return (sc) => {
    const file = join(sc.dir, 'scenario.json')
    const probes = (JSON.parse(readFileSync(file, 'utf8')) as Entry[]).filter((e) => {
      const inc = e.match.argvIncludes ?? []
      return (
        inc.includes('--version') ||
        (inc.includes('auth') && inc.includes('status')) ||
        inc.includes('default')
      )
    })
    const entries: Entry[] = [...probes]
    for (const s of scripts) {
      const path = join(sc.dir, `${s.name}.script.jsonl`)
      writeFileSync(path, `${s.ops.map((o) => JSON.stringify(o)).join('\n')}\n`)
      entries.push({ match: { argvIncludes: ['-p', s.mode] }, script: path, repeat: true })
    }
    writeFileSync(file, JSON.stringify(entries, null, 2))
  }
}

/** The run's saved prompt for a node's first instance (`<home>/runs/<id>/prompts/<node>-1-*`), or null. */
export function nodePrompt(home: string, runId: string, node: string): string | null {
  const dir = join(home, 'runs', runId, 'prompts')
  if (!existsSync(dir)) return null
  const name = readdirSync(dir).find((f) => f.startsWith(`${node}-1-`))
  return name === undefined ? null : readFileSync(join(dir, name), 'utf8')
}
