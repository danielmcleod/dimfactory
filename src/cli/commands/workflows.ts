// `dimf workflows [--folder <dir>]`: every workflow (the Built-in, the user's `<home>/workflows/` files and the
// folder's `.dimfactory/workflows/` files) with its layer, its engine (Classic, or Flow and why) and its problems, plus
// the default runs use and the files that could not be used. Read-only. `dimf run --workflow <id>` runs with one.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ENGINE_LABEL, WORKFLOW_LAYER_LABEL } from '../../shared/workflow.ts'
import type { WorkflowsList } from '../../shared/workflow.ts'
import { UsageError } from '../args.ts'
import type { CliIo } from '../io.ts'
import { EXIT, usage, withReadOnlyCore } from '../session.ts'

export const WORKFLOWS_USAGE = 'dimf workflows [--folder <dir>] [--json] [--home dir]'

const SOURCE_WORDS: Readonly<Record<WorkflowsList['default']['source'], string>> = {
  none: 'nothing sets one',
  user: 'your settings',
  project: "this folder's settings",
}

/** The list as lines: one block per workflow, then the default, where the files live and the problems. */
export function workflowLines(list: WorkflowsList): string[] {
  const out: string[] = []
  const width = Math.max(0, ...list.workflows.map((v) => v.workflow.id.length))
  const pad = ' '.repeat(width)
  for (const v of list.workflows) {
    const w = v.workflow
    const mark = v.workflow.id === list.default.id ? '  (default)' : ''
    out.push(
      `${w.id.padEnd(width)}  ${w.name} (${WORKFLOW_LAYER_LABEL[v.layer]}): ${ENGINE_LABEL[v.engine]}${mark}`,
    )
    if (w.basedOn !== undefined) out.push(`${pad}  Based on ${w.basedOn}`)
    for (const r of v.reasons) out.push(`${pad}  Flow: ${r}`)
    for (const i of v.issues) out.push(`${pad}  Problem: ${i.message}`)
    if (v.path !== null) out.push(`${pad}  File: ${v.path}`)
  }
  out.push('')
  out.push(`Runs use: ${list.default.id} (${SOURCE_WORDS[list.default.source]})`)
  out.push(`Your workflows: ${list.dirs.user}`)
  if (list.dirs.project !== null) out.push(`This folder's workflows: ${list.dirs.project}`)
  if (list.issues.length > 0) {
    out.push('')
    out.push('Workflow files that could not be used:')
    for (const i of list.issues) out.push(`  ${i.file}: ${i.message}`)
  }
  out.push('')
  out.push('Run with one: dimf run <folder> <task> --workflow <id>')
  return out
}

export async function workflowsCommand(args: readonly string[], io: CliIo): Promise<number> {
  let v: { folder?: string | undefined; json?: boolean | undefined; home?: string | undefined }
  let folder: string | undefined
  try {
    const parsed = parseArgs({
      args: [...args],
      options: {
        folder: { type: 'string' },
        json: { type: 'boolean', default: false },
        home: { type: 'string' },
      },
      allowPositionals: false,
      strict: true,
    })
    v = parsed.values
    if (v.folder === '') throw new UsageError('--folder needs a folder')
    folder = v.folder !== undefined ? resolve(io.cwd, v.folder) : undefined
  } catch (err) {
    return usage(io, 'workflows', WORKFLOWS_USAGE, err)
  }
  return withReadOnlyCore(
    io,
    v.home,
    async (core) => {
      const r = await core.invoke('workflows.list', folder !== undefined ? { folder } : {})
      if (!r.ok) {
        io.err(`dimf workflows: ${r.error.message}`)
        return r.error.code === 'VALIDATION' ? EXIT.usage : EXIT.failed
      }
      if (v.json === true) io.out(JSON.stringify(r.value, null, 2))
      else for (const l of workflowLines(r.value)) io.out(l)
      return EXIT.completed
    },
    { configBanner: false },
  )
}
