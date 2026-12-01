// The workflows the command palette can open: the names of core's last workflows.list answer (the Workflows page
// publishes each answer it gets; the palette asks once more when it opens, for the composer's folder).
import { useSyncExternalStore } from 'react'
import type { WorkflowsList } from '@shared/workflow.ts'
import { invoke } from '../ipc/client.ts'

export interface WorkflowName {
  id: string
  name: string
}

let names: readonly WorkflowName[] = []
const listeners = new Set<() => void>()

function set(next: readonly WorkflowName[]): void {
  const same =
    next.length === names.length && next.every((n, i) => n.id === names[i]?.id && n.name === names[i]?.name)
  if (same) return
  names = next
  for (const l of [...listeners]) l()
}

/** Remember a workflows.list answer's names. */
export function publishWorkflows(list: Pick<WorkflowsList, 'workflows'> | null): void {
  if (list === null) return
  set(list.workflows.map((v) => ({ id: v.workflow.id, name: v.workflow.name })))
}

/** Ask core again (the palette, when it opens). */
export async function refreshWorkflowNames(folder: string | null): Promise<void> {
  const r = await invoke('workflows.list', folder !== null ? { folder } : {})
  if (r.ok) publishWorkflows(r.value)
}

export function useWorkflowNames(): readonly WorkflowName[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => names,
    () => names,
  )
}

/** Tests: forget the names. */
export function resetWorkflowNamesForTests(): void {
  names = []
}
