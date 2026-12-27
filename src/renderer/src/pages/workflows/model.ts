// Workflows mode as logic: which layer a copy lives in, what Use by default would refuse, Export and Import as text,
// and the drafts the editor keeps (an edit survives leaving the page, until it is saved or discarded). Pure apart from
// the drafts' module-level memory.
import type { ConfigScope } from '@shared/config-schema.ts'
import { BUILTIN_WORKFLOW_ID, WORKFLOW_ID_PATTERN, uniqueId } from '@shared/workflow.ts'
import type { Workflow, WorkflowDefault, WorkflowView, WorkflowsList } from '@shared/workflow.ts'
import { cannotRunReason } from '../../components/workflow/engine.ts'
import { placeMissing } from '../../components/workflow/layout.ts'

/** The settings scope a copy is written to (null: the Built-in, which is not a file). */
export function scopeOf(v: Pick<WorkflowView, 'layer'>): ConfigScope | null {
  return v.layer === 'builtin' ? null : v.layer
}

/** The workflow of `id` in the list, else the Built-in (the list always starts with it). */
export function viewById(list: WorkflowsList | null, id: string | null): WorkflowView | undefined {
  if (list === null) return undefined
  return list.workflows.find((v) => v.workflow.id === (id ?? BUILTIN_WORKFLOW_ID)) ?? list.workflows[0]
}

/** Where the default comes from, in words. */
export function defaultSourceText(d: WorkflowDefault): string {
  if (d.source === 'project') return 'the default in this project'
  if (d.source === 'user') return 'your default everywhere'
  return 'the default'
}

/** Why Use by default refuses this workflow for that scope (null: it can be the default). */
export function defaultProblem(
  v: Pick<WorkflowView, 'engine' | 'issues'>,
  scope: ConfigScope,
  folder: string | null,
): string | null {
  if (scope === 'project' && folder === null) return 'Choose a project folder first'
  return cannotRunReason(v)
}

/** Export: the workflow as the file's JSON text. */
export function exportText(wf: Workflow): string {
  return `${JSON.stringify(wf, null, 2)}\n`
}

export type ImportResult = { ok: true; workflow: unknown; id: string } | { ok: false; message: string }

/**
 * Import: pasted text as a workflow to save. It must be JSON with nodes; nodes without a place get one (dagre), the
 * schema version is filled in, and an id that is missing, taken or the Built-in's becomes a free one made from its
 * name. Everything else is the validator's to judge when it is saved.
 */
export function parseImport(text: string, taken: readonly string[]): ImportResult {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { ok: false, message: 'This is not JSON: paste a workflow as Export copies it.' }
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { ok: false, message: 'This is not a workflow: it needs an id, a name, nodes and connections.' }
  }
  const raw = json as Record<string, unknown>
  if (!Array.isArray(raw['nodes'])) {
    return { ok: false, message: 'This is not a workflow: it has no nodes.' }
  }
  const name = typeof raw['name'] === 'string' && raw['name'].trim() !== '' ? raw['name'].trim() : 'Imported'
  const given = typeof raw['id'] === 'string' ? raw['id'] : ''
  const usable = WORKFLOW_ID_PATTERN.test(given) && given !== BUILTIN_WORKFLOW_ID && !taken.includes(given)
  const id = usable
    ? given
    : uniqueId(given !== '' && given !== BUILTIN_WORKFLOW_ID ? given : name, [...taken, BUILTIN_WORKFLOW_ID])
  const placed = placeMissing({
    ...raw,
    id,
    name,
    version: raw['version'] ?? 1,
    edges: Array.isArray(raw['edges']) ? raw['edges'] : [],
  })
  return { ok: true, workflow: placed, id }
}

/** The same workflow (key order aside). */
export function sameWorkflow(a: Workflow, b: Workflow): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
}
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted)
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
    )
  }
  return v
}

// ---- drafts -------------------------------------------------------------------------------------------------------

interface Draft {
  /** The file's sha256 the draft was started from: a draft of an older file is dropped. */
  base: string
  workflow: Workflow
}
const drafts = new Map<string, Draft>()
type FileOf = Pick<WorkflowView, 'layer' | 'workflow' | 'sha256'>
/**
 * A write by the app itself (a rename, a save) that the list on screen has not caught up with: an edit of the file
 * before it counts as an edit of the file after it.
 */
const moved = new Map<string, { from: string; to: FileOf }>()
const draftKey = (v: Pick<WorkflowView, 'layer' | 'workflow'>): string => `${v.layer}:${v.workflow.id}`

/** The file `v` is now: itself, or what the app wrote over it since. */
function fileNow(v: FileOf): FileOf {
  const m = moved.get(draftKey(v))
  return m?.from === v.sha256 ? m.to : v
}

/** The unsaved edit of this workflow, if one was left (and its file has not changed since, but by the app itself). */
export function draftOf(v: FileOf): Workflow | null {
  const k = draftKey(v)
  const now = fileNow(v)
  // The list has caught up with the app's own write.
  if (moved.get(k)?.to.sha256 === v.sha256) moved.delete(k)
  const d = drafts.get(k)
  if (d === undefined) return null
  if (d.base !== now.sha256) {
    drafts.delete(k)
    return null
  }
  return d.workflow
}

/** Keep an edit (null: forget it, after a save or Discard). */
export function keepDraft(v: FileOf, wf: Workflow | null): void {
  const now = fileNow(v)
  const next = wf !== null && now !== v ? { ...wf, name: now.workflow.name } : wf
  if (next === null || sameWorkflow(next, now.workflow)) drafts.delete(draftKey(v))
  else drafts.set(draftKey(v), { base: now.sha256, workflow: next })
}

/** The app wrote `to` over `from` (a rename, a save): an unsaved edit stays, now as an edit of `to`, under its name. */
export function moveDraft(from: FileOf, to: FileOf): void {
  const wf = draftOf(from)
  moved.set(draftKey(from), { from: from.sha256, to })
  if (wf !== null) keepDraft(from, wf)
}

/** Tests: forget every draft. */
export function resetDraftsForTests(): void {
  drafts.clear()
  moved.clear()
}
