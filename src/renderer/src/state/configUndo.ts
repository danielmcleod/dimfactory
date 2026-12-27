// The Undo of a settings write, the same for every toast that offers one: core takes back that one write
// (config.undo) and refuses, in words, once the file has changed since, so an older toast never takes a newer change
// (or an edit made in an editor) with it.
import { invoke } from '../ipc/client.ts'
import type { ToastActionSpec } from './store.ts'
import { toast } from './toasts.ts'

/** Take back one config write; core's refusal becomes an error toast. Resolves to whether it was taken back. */
export async function undoConfigWrite(undoToken: string): Promise<boolean> {
  const r = await invoke('config.undo', { undoToken })
  if (!r.ok) toast({ level: 'error', message: r.error.message })
  return r.ok
}

/**
 * The `action` of a write's toast, to spread into it: nothing when there is nothing to take back. `after` runs once core
 * answered, with whether the write was taken back.
 */
export function undoAction(
  undoToken: string | null,
  after?: (undone: boolean) => void,
): { action?: ToastActionSpec } {
  if (undoToken === null) return {}
  return {
    action: {
      label: 'Undo',
      onClick: async () => {
        const undone = await undoConfigWrite(undoToken)
        after?.(undone)
      },
    },
  }
}
