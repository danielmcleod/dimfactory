// Settings writes (one click saves, an undo toast follows; all writes go through config.patch / config.save). One
// config.patch per user action; its toast offers Undo, which takes back that write alone (state/configUndo.ts).
import type { ConfigScope } from '@shared/config-schema.ts'
import type { JsonPatchOp } from '@shared/failure.ts'
import type { ConfigWriteResult } from '@shared/ipc.ts'
import { invoke } from '../../../ipc/client.ts'
import { undoAction } from '../../../state/configUndo.ts'
import { toast } from '../../../state/toasts.ts'

/** Which dimfactory.json a write goes to: the user's, or the project file of `folder`. */
export interface ConfigTarget {
  scope: ConfigScope
  /** Required for the project scope. */
  folder?: string
}

export function targetReq(t: ConfigTarget): { scope: ConfigScope; folder?: string } {
  return t.folder !== undefined ? { scope: t.scope, folder: t.folder } : { scope: t.scope }
}

/** RFC 6901 pointer from segments (`~` → `~0`, `/` → `~1`). */
export function pointer(...segs: readonly string[]): string {
  return segs.map((s) => '/' + s.replace(/~/g, '~0').replace(/\//g, '~1')).join('')
}

export interface WriteConfigOptions {
  target: ConfigTarget
  ops: JsonPatchOp[]
  /** What the toast says was done. */
  message: string
  /** One toast per section: a newer change replaces the older one's toast. */
  toastId: string
  /** After the write and after its Undo (re-read the views). */
  onSettled?: () => void
}

/**
 * Write through config.patch and show the Undo toast. Core's refusal (a value the schema or the semantic rules reject)
 * becomes an error toast with core's message. Resolves to core's answer, or null when nothing was written.
 */
export async function writeConfig(o: WriteConfigOptions): Promise<ConfigWriteResult | null> {
  const r = await invoke('config.patch', { ...targetReq(o.target), ops: o.ops })
  if (!r.ok) {
    toast({ level: 'error', message: r.error.message })
    o.onSettled?.()
    return null
  }
  const res = r.value
  o.onSettled?.()
  if (!res.changed) return res
  toast({
    id: o.toastId,
    level: 'info',
    message: o.message,
    ...undoAction(res.undoToken, () => o.onSettled?.()),
  })
  return res
}
