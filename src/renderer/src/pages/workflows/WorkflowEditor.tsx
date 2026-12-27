// One workflow open in the editor: the toolbar (the node palette, Arrange, then Discard and Save with what saving
// would do beside them), the canvas, the engine with its reasons and the list of problems under it, and the
// inspector on the right (the selected node, else the workflow itself). The Built-in is shown locked: its nodes can be
// selected and read, and "Duplicate to edit" makes a copy. Edits are kept as a draft (model.ts) until Save or Discard;
// core checks the draft a moment after each edit (workflows.validate) and its problems show on the nodes and below.
import { ReactFlowProvider, useReactFlow } from '@xyflow/react'
import { LayoutGrid, Lock, Plus, Save, Undo2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ConfigScope } from '@shared/config-schema.ts'
import { WORKFLOW_DESCRIPTION_MAX } from '@shared/workflow.ts'
import type { AgentView, Workflow, WorkflowIssue, WorkflowNode, WorkflowView } from '@shared/workflow.ts'
import type { ProbeView } from '@shared/vendors.ts'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { Tooltip } from '../../components/ui/Tooltip.tsx'
import { WorkflowCanvas } from '../../components/workflow/WorkflowCanvas.tsx'
import { KIND_ICON } from '../../components/workflow/WorkflowNodeView.tsx'
import { replaceNode } from '../../components/workflow/graph.ts'
import { ADDABLE_KINDS, addNode, freePlace, newNode } from '../../components/workflow/kinds.ts'
import type { AddableKind } from '../../components/workflow/kinds.ts'
import { NODE_HEIGHT, NODE_WIDTH, arranged } from '../../components/workflow/layout.ts'
import {
  lockedText,
  DUPLICATE_TO_EDIT,
  ENGINE_HINT,
  ENGINE_WORD,
  KIND_HINT,
  KIND_LABEL,
  LAYER_WORD,
} from '../../components/workflow/text.ts'
import { cannotRunReason, inSentence } from '../../components/workflow/engine.ts'
import { invoke } from '../../ipc/client.ts'
import { toast } from '../../state/toasts.ts'
import { useWorkflowCheck } from './data.ts'
import { TextField } from './fields.tsx'
import { NodeInspector } from './Inspector.tsx'
import { LeaveGuard, staysOnWorkflow } from './LeaveGuard.tsx'
import { draftOf, keepDraft, moveDraft, sameWorkflow, scopeOf } from './model.ts'

export interface WorkflowEditorProps {
  view: WorkflowView
  folder: string | null
  agents: readonly AgentView[]
  agentsEpoch: number
  probes: readonly ProbeView[]
  /** The draft as it is now (the library's Export copies it). */
  onDraft: (wf: Workflow) => void
  /** A save or a duplicate went through: list again (and open `id`). */
  onSaved: (id?: string) => void
  /**
   * Where the details (the selected node's inspector, else the workflow's summary) go: the page's Details panel beside
   * the library, so the canvas has the page's width. Absent or null: beside the canvas.
   */
  detailsSlot?: HTMLElement | null
  /** A node was selected on the canvas or in the problems list (the page shows the Details panel). */
  onSelectNode?: (id: string) => void
}

export function WorkflowEditor(props: WorkflowEditorProps): React.JSX.Element {
  return (
    <ReactFlowProvider>
      <EditorBody {...props} />
    </ReactFlowProvider>
  )
}

function AddBar({
  disabled,
  canvas,
  draft,
  onAdd,
}: {
  disabled: boolean
  canvas: React.RefObject<HTMLDivElement | null>
  draft: Workflow
  onAdd: (n: WorkflowNode) => void
}): React.JSX.Element {
  const rf = useReactFlow()
  const add = (kind: AddableKind): void => {
    // The middle of what the canvas shows now (a new node never lands out of sight; the view does not move).
    const r = canvas.current?.getBoundingClientRect()
    const mid =
      r !== undefined && r.width > 0
        ? rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
        : { x: 0, y: 0 }
    const at = freePlace(draft, { x: mid.x - NODE_WIDTH / 2, y: mid.y - NODE_HEIGHT / 2 })
    onAdd(newNode(draft, kind, at))
  }
  return (
    <div
      role="toolbar"
      aria-label="Add a node"
      data-testid="workflow-palette"
      className="flex flex-wrap items-center gap-1"
    >
      <span className="mr-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
        <Plus aria-hidden className="size-3.5" />
        Add
      </span>
      {ADDABLE_KINDS.map((kind) => {
        const Icon = KIND_ICON[kind]
        return (
          <Tooltip key={kind} content={KIND_HINT[kind]}>
            <Button
              variant="outline"
              size="sm"
              icon={<Icon aria-hidden />}
              data-testid={`workflow-add-${kind}`}
              disabled={disabled}
              onClick={() => add(kind)}
            >
              {KIND_LABEL[kind]}
            </Button>
          </Tooltip>
        )
      })}
    </div>
  )
}

function IssueList({
  issues,
  stale,
  onPick,
}: {
  issues: readonly WorkflowIssue[]
  stale: boolean
  onPick: (nodeId: string) => void
}): React.JSX.Element {
  return (
    <section
      aria-label="Problems"
      data-testid="workflow-issues"
      data-stale={stale || undefined}
      className="flex flex-col gap-1"
    >
      <h3 className="text-xs font-medium">
        {issues.length === 0
          ? 'No problems'
          : issues.length === 1
            ? '1 problem'
            : `${issues.length} problems`}
      </h3>
      {issues.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {issues.map((i, k) => (
            <li key={k} className="text-xs text-destructive">
              {i.nodeId !== undefined ? (
                <button
                  type="button"
                  data-testid={`workflow-issue-${k}`}
                  onClick={() => onPick(i.nodeId as string)}
                  className="text-left underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {i.message}
                </button>
              ) : (
                <span data-testid={`workflow-issue-${k}`}>{i.message}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** Steps in an unusual order: listed under the problems, never blocking a save or a run. */
function WarningList({
  warnings,
  onPick,
}: {
  warnings: readonly WorkflowIssue[]
  onPick: (nodeId: string) => void
}): React.JSX.Element | null {
  if (warnings.length === 0) return null
  return (
    <section aria-label="Warnings" data-testid="workflow-warnings" className="flex flex-col gap-1">
      <h3 className="text-xs font-medium">
        {warnings.length === 1 ? '1 warning' : `${warnings.length} warnings`}
      </h3>
      <ul className="flex flex-col gap-0.5">
        {warnings.map((w, k) => (
          <li key={k} className="text-xs text-warning">
            {w.nodeId !== undefined ? (
              <button
                type="button"
                data-testid={`workflow-warning-${k}`}
                onClick={() => onPick(w.nodeId as string)}
                className="text-left underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {w.message}
              </button>
            ) : (
              <span data-testid={`workflow-warning-${k}`}>{w.message}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function EditorBody({
  view,
  folder,
  agents,
  agentsEpoch,
  probes,
  onDraft,
  onSaved,
  detailsSlot,
  onSelectNode,
}: WorkflowEditorProps): React.JSX.Element {
  const locked = view.locked
  const [draft, setDraft] = useState<Workflow>(() => draftOf(view) ?? view.workflow)
  const [selected, setSelected] = useState<string | null>(null)
  const select = (id: string | null): void => {
    setSelected(id)
    if (id !== null) onSelectNode?.(id)
  }
  const slot = detailsSlot ?? null
  const inSlot = (details: React.JSX.Element): React.ReactNode =>
    slot !== null ? createPortal(details, slot) : details
  const latest = useRef(draft)
  latest.current = draft
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [duplicating, setDuplicating] = useState(false)
  const canvas = useRef<HTMLDivElement>(null)
  const scope: ConfigScope | null = scopeOf(view)
  const dirty = useMemo(() => !sameWorkflow(draft, view.workflow), [draft, view.workflow])
  const { check, stale } = useWorkflowCheck(locked ? null : draft, folder, scope, agentsEpoch)

  useEffect(() => onDraft(draft), [draft, onDraft])

  const change = (next: Workflow): void => {
    if (locked) return
    setDraft(next)
    setSaveError(null)
    keepDraft(view, next)
  }
  const discard = (): void => {
    setDraft(view.workflow)
    setSaveError(null)
    keepDraft(view, null)
  }

  // Until core has checked this draft, an unchanged workflow's problems are the list's.
  const issues: readonly WorkflowIssue[] = check?.issues ?? (dirty ? [] : view.issues)
  const warnings: readonly WorkflowIssue[] =
    (check !== null ? check.warnings : dirty ? undefined : view.warnings) ?? []
  const engine = check !== null ? check.engine : view.engine
  const reasons = check !== null ? check.reasons : view.reasons
  const selectedNode = draft.nodes.find((n) => n.id === selected) ?? null

  const save = async (): Promise<void> => {
    if (scope === null) return
    const sent = draft
    setSaving(true)
    const r = await invoke('workflows.save', {
      scope,
      ...(scope === 'project' && folder !== null ? { folder } : {}),
      workflow: sent,
    })
    setSaving(false)
    if (!r.ok) {
      setSaveError(r.error.message)
      return
    }
    // What was changed while it was being saved is not in the file: it stays, as an edit of the saved one.
    if (sameWorkflow(latest.current, sent)) keepDraft(view, null)
    moveDraft(view, r.value)
    toast({ level: 'info', message: `Saved ${r.value.workflow.name}.` })
    onSaved(r.value.workflow.id)
  }

  const duplicate = async (): Promise<void> => {
    setDuplicating(true)
    const r = await invoke('workflows.duplicate', { scope: 'user', id: view.workflow.id })
    setDuplicating(false)
    if (!r.ok) {
      toast({ level: 'error', message: r.error.message })
      return
    }
    toast({ level: 'info', message: `Made ${r.value.workflow.name} in your files: edit it here.` })
    onSaved(r.value.workflow.id)
  }

  const runReason = engine !== null ? cannotRunReason({ engine, issues }) : null
  const saveStatus = saving
    ? 'Saving…'
    : saveError !== null
      ? saveError
      : dirty
        ? issues.length > 0
          ? 'Unsaved changes: fix the problems to save'
          : 'Unsaved changes'
        : 'Saved'

  return (
    <div
      data-testid="workflow-editor"
      data-workflow={view.workflow.id}
      className={
        slot !== null
          ? 'flex min-w-0 flex-col gap-4'
          : 'grid min-w-0 grid-cols-[minmax(0,1fr)_18rem] gap-4 max-lg:grid-cols-1'
      }
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-h-9 flex-wrap items-center gap-2">
          {locked ? (
            <>
              <p className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                <Lock aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">{lockedText(view.workflow.id, view.workflow.name)}</span>
              </p>
              <Button
                size="sm"
                data-testid="workflow-duplicate-to-edit"
                loading={duplicating}
                onClick={() => void duplicate()}
              >
                {DUPLICATE_TO_EDIT}
              </Button>
            </>
          ) : (
            <>
              <AddBar
                disabled={false}
                canvas={canvas}
                draft={draft}
                onAdd={(n) => {
                  change(addNode(draft, n))
                  select(n.id)
                }}
              />
              <Tooltip content="Lay the graph out again, left to right">
                <Button
                  variant="outline"
                  size="sm"
                  icon={<LayoutGrid aria-hidden />}
                  data-testid="workflow-arrange"
                  onClick={() => change(arranged(draft))}
                >
                  Arrange
                </Button>
              </Tooltip>
            </>
          )}
        </div>
        <div ref={canvas}>
          <WorkflowCanvas
            key={`${view.layer}:${view.workflow.id}`}
            workflow={draft}
            issues={issues}
            warnings={warnings}
            readOnly={locked}
            selectedNode={selected}
            onSelectNode={select}
            {...(locked ? {} : { onChange: change })}
            label={`${view.workflow.name} graph`}
            className="h-[clamp(30rem,calc(100vh-14rem),80rem)]"
          />
        </div>
        {!locked && (
          // One line that never wraps: the buttons keep their places whatever the status beside them says.
          <div data-testid="workflow-save-row" className="flex items-center gap-2">
            <p
              id="workflow-save-status"
              data-testid="workflow-save-status"
              role={saveError !== null ? 'alert' : undefined}
              title={saveStatus}
              className={`min-w-0 flex-1 truncate text-xs ${saveError !== null ? 'text-destructive' : 'text-muted-foreground'}`}
            >
              {saveStatus}
            </p>
            <Button
              variant="outline"
              size="sm"
              icon={<Undo2 aria-hidden />}
              data-testid="workflow-discard"
              disabled={!dirty || saving}
              onClick={discard}
            >
              Discard
            </Button>
            <Button
              size="sm"
              icon={<Save aria-hidden />}
              data-testid="workflow-save"
              aria-describedby="workflow-save-status"
              disabled={!dirty || issues.length > 0 || stale}
              loading={saving}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        )}
        <section
          aria-label="Engine"
          data-testid="workflow-engine"
          data-engine={engine ?? 'none'}
          className="flex flex-col gap-1"
        >
          <p className="flex items-center gap-2 text-xs">
            <Badge variant="outline" className="px-1 py-0 text-[10px]">
              {engine !== null ? ENGINE_WORD[engine] : 'Not checked'}
            </Badge>
            <span className="text-muted-foreground">
              {engine !== null ? ENGINE_HINT[engine] : 'Core could not read this as a workflow yet.'}
              {runReason !== null ? `. Runs cannot use it now: ${inSentence(runReason)}.` : ''}
            </span>
          </p>
          {reasons.length > 0 && (
            <ul data-testid="workflow-engine-reasons" className="list-disc pl-5">
              {reasons.map((r, i) => (
                <li key={i} className="text-xs text-muted-foreground">
                  {r}
                </li>
              ))}
            </ul>
          )}
        </section>
        <IssueList issues={issues} stale={stale && !locked} onPick={select} />
        <WarningList warnings={warnings} onPick={select} />
      </div>
      {inSlot(
        <section
          aria-label="Inspector"
          data-testid="workflow-inspector"
          className="flex min-w-0 flex-col gap-3"
        >
          {selectedNode !== null ? (
            <NodeInspector
              key={selectedNode.id}
              node={selectedNode}
              nodes={draft.nodes}
              agents={agents}
              probes={probes}
              readOnly={locked}
              issues={issues.filter((i) => i.nodeId === selectedNode.id).map((i) => i.message)}
              warnings={warnings.filter((i) => i.nodeId === selectedNode.id).map((i) => i.message)}
              onChange={(n) => change(replaceNode(draft, n))}
            />
          ) : (
            <div data-testid="workflow-summary" className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{draft.name}</h3>
                <span className="shrink-0 text-xs text-muted-foreground">{LAYER_WORD[view.layer]}</span>
              </div>
              {locked ? (
                <p className="text-xs text-muted-foreground">{draft.description}</p>
              ) : (
                <TextField
                  id="workflow-description"
                  label="Description"
                  value={draft.description}
                  optional
                  multiline
                  maxLength={WORKFLOW_DESCRIPTION_MAX}
                  onCommit={(d) => {
                    const { description: _old, ...rest } = draft
                    change(d === undefined ? rest : { ...draft, description: d })
                  }}
                />
              )}
              {draft.basedOn !== undefined && (
                <p className="text-xs text-muted-foreground">{`Made from ${draft.basedOn}.`}</p>
              )}
              {view.path !== null && (
                <p className="truncate text-[11px] text-muted-foreground" title={view.path}>
                  {view.path}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {`${draft.nodes.length} nodes, ${draft.edges.length} connections. Select a node to see or change it.`}
              </p>
            </div>
          )}
        </section>,
      )}
      {!locked && (
        <LeaveGuard
          dirty={dirty}
          name={draft.name}
          stays={(t) => staysOnWorkflow(t, view.workflow.id)}
          onDiscard={() => keepDraft(view, null)}
        />
      )}
    </div>
  )
}
