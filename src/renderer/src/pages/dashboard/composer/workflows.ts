// The composer's Workflow picker, as logic: the folder's workflows (core's workflows.list, with the default its
// settings files name), which one a run would use (the user's pick, else the default), what is sent (only a pick: a
// run that names none takes the default in core too), and why a run could not use it now (components/workflow/
// engine.ts, the one place that knows whether the Flow engine is built).
import { useEffect, useState } from 'react'
import { BUILTIN_WORKFLOW_ID } from '@shared/workflow.ts'
import type { WorkflowView, WorkflowsList } from '@shared/workflow.ts'
import { cannotRunReason, inSentence } from '../../../components/workflow/engine.ts'
import { ENGINE_WORD } from '../../../components/workflow/text.ts'
import { invoke } from '../../../ipc/client.ts'

export interface ComposerWorkflows {
  list: WorkflowsList | null
  /** workflows.list failed (the picker then offers the default only). */
  error: string | null
}

/** workflows.list for the folder (again after a config change: a default may have been set). */
export function useComposerWorkflows(folder: string | null, epoch: number): ComposerWorkflows {
  const [state, setState] = useState<ComposerWorkflows>({ list: null, error: null })
  useEffect(() => {
    let live = true
    void invoke('workflows.list', folder !== null ? { folder } : {}).then((r) => {
      if (!live) return
      if (r.ok) setState({ list: r.value, error: null })
      // A core without workflows: the row stays at the Built-in, with nothing to report.
      else if (r.error.code === 'UNSUPPORTED') setState({ list: null, error: null })
      else setState((prev) => ({ list: prev.list, error: r.error.message }))
    })
    return () => {
      live = false
    }
  }, [folder, epoch])
  return state
}

/** The id the picker shows: the user's pick, else the settings' default, else the Built-in. */
export function shownWorkflowId(list: WorkflowsList | null, picked: string | null): string {
  return picked ?? list?.default.id ?? BUILTIN_WORKFLOW_ID
}

/** The workflow a run would use (undefined until the list answers or when the default is not in it). */
export function workflowOf(list: WorkflowsList | null, id: string): WorkflowView | undefined {
  return list?.workflows.find((v) => v.workflow.id === id)
}

/** A choice's label: its name, where it lives, and "(default)" for the one the settings name. */
export function workflowLabel(v: WorkflowView, isDefault: boolean): string {
  const where = v.layer === 'project' ? ' (project)' : ''
  return `${v.workflow.name}${where}${isDefault ? ' (default)' : ''}`
}

/** The note beside the picker: what the workflow is, or why a run cannot use it now. */
export function workflowNote(v: WorkflowView | undefined, error: string | null): string {
  if (error !== null) return `Workflows could not be read: ${error}`
  if (v === undefined) return 'The Built-in: plan, build, review and fix, as your settings say.'
  const why = cannotRunReason(v)
  if (why !== null) return `${why}.`
  if (v.locked) return 'The Built-in: plan, build, review and fix, as your settings say.'
  return `${ENGINE_WORD[v.engine]} engine: the steps run with this workflow's settings. Your own changes still win.`
}

/** Why Run is disabled for this workflow (null: it is not). */
export function workflowBlock(v: WorkflowView | undefined): string | null {
  if (v === undefined) return null
  const why = cannotRunReason(v)
  return why !== null ? `${v.workflow.name}: ${inSentence(why)}` : null
}
