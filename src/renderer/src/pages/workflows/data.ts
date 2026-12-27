// Core's answers for Workflows mode: workflows.list and agents.list for the folder (asked again after a config change
// and after every write), and the live check of the workflow being edited (workflows.validate, a moment after the
// last edit; an older answer never replaces a newer one).
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConfigScope } from '@shared/config-schema.ts'
import type { Result } from '@shared/ipc.ts'
import type { AgentsList, Workflow, WorkflowCheck, WorkflowsList } from '@shared/workflow.ts'
import { invoke } from '../../ipc/client.ts'

/** How long after the last edit the editor asks core to check it. */
export const VALIDATE_DEBOUNCE_MS = 300

export interface Listed<T> {
  value: T | null
  error: string | null
  reload: () => void
}

function useListed<T>(ask: () => Promise<Result<T>>, key: string): Listed<T> {
  const [state, setState] = useState<{ value: T | null; error: string | null }>({ value: null, error: null })
  const [nonce, setNonce] = useState(0)
  const askRef = useRef(ask)
  askRef.current = ask
  useEffect(() => {
    let live = true
    void askRef.current().then((r) => {
      if (!live) return
      if (r.ok) setState({ value: r.value, error: null })
      else setState((prev) => ({ value: prev.value, error: r.error.message }))
    })
    return () => {
      live = false
    }
  }, [key, nonce])
  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { ...state, reload }
}

export function useWorkflowsList(folder: string | null, epoch: number): Listed<WorkflowsList> {
  return useListed<WorkflowsList>(
    () => invoke('workflows.list', folder !== null ? { folder } : {}),
    `${folder ?? ''}|${epoch}`,
  )
}

export function useAgentsList(folder: string | null, epoch: number): Listed<AgentsList> {
  return useListed<AgentsList>(
    () => invoke('agents.list', folder !== null ? { folder } : {}),
    `${folder ?? ''}|${epoch}`,
  )
}

export interface CheckState {
  /** Core's answer for the workflow as it is now (null: not asked yet, or core could not answer). */
  check: WorkflowCheck | null
  /** The answer shown is for an earlier edit. */
  stale: boolean
}

/** workflows.validate for the draft, a moment after it last changed. */
export function useWorkflowCheck(
  draft: Workflow | null,
  folder: string | null,
  scope: ConfigScope | null,
  agentsEpoch: number,
): CheckState {
  const [state, setState] = useState<{ check: WorkflowCheck | null; for: Workflow | null }>({
    check: null,
    for: null,
  })
  const seq = useRef(0)
  useEffect(() => {
    if (draft === null) return
    const mine = ++seq.current
    const t = setTimeout(() => {
      void invoke('workflows.validate', {
        workflow: draft,
        ...(folder !== null ? { folder } : {}),
        ...(scope !== null ? { scope } : {}),
      }).then((r) => {
        if (mine !== seq.current) return
        setState(r.ok ? { check: r.value, for: draft } : { check: null, for: draft })
      })
    }, VALIDATE_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [draft, folder, scope, agentsEpoch])
  return { check: state.check, stale: state.for !== draft }
}
