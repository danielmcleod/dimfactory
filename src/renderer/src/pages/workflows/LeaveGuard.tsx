// The unsaved-changes guard: while the workflow (or agent) being edited has changes that are not saved, leaving it
// (another one in the library, a sidebar link, the palette, a shortcut) first asks. Keep them for later (a workflow's
// edit stays as a draft until it is saved or discarded), discard them, or stay. Links are held here; navigate() asks through
// lib/router.ts's leave guard.
import { Dialog } from 'radix-ui'
import { useEffect, useRef, useState } from 'react'
import { Button } from '../../components/ui/Button.tsx'
import { navigate, parseHash, setLeaveGuard } from '../../lib/router.ts'

export const LEAVE_TITLE = 'This has unsaved changes'
export const LEAVE_BODY_KEEP =
  'Keep them for later and they stay here, unsaved, until you come back to save or discard them.'
export const LEAVE_BODY_LOSE = 'Leave without saving and they are lost.'

/** A route stays on the workflow being edited (a tab change, the same link): it never asks. */
export function staysOnWorkflow(target: string, workflowId: string): boolean {
  const r = parseHash(target)
  return r.name === 'workflows' && r.query['tab'] !== 'agents' && (r.id ?? 'builtin') === workflowId
}

export function LeaveGuard({
  dirty,
  name,
  stays,
  keepable = true,
  onDiscard,
}: {
  dirty: boolean
  name: string
  /** Targets that stay on what is being edited. */
  stays: (target: string) => boolean
  /** The edit survives leaving (a workflow's draft); else leaving loses it. */
  keepable?: boolean
  onDiscard: () => void
}): React.JSX.Element {
  const [pending, setPending] = useState<string | null>(null)
  const staysRef = useRef(stays)
  staysRef.current = stays
  useEffect(() => {
    if (!dirty) return
    const stays = (target: string): boolean => staysRef.current(target)
    const removeGuard = setLeaveGuard((target) => {
      if (stays(target)) return true
      setPending(target)
      return false
    })
    const onClick = (e: MouseEvent): void => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = (e.target as Element | null)?.closest?.('a[href]')
      const target = a?.getAttribute('href') ?? null
      if (target === null || !target.startsWith('#') || target === window.location.hash || stays(target))
        return
      e.preventDefault()
      setPending(target)
    }
    document.addEventListener('click', onClick, true)
    return () => {
      removeGuard()
      document.removeEventListener('click', onClick, true)
    }
  }, [dirty])

  const go = (discard: boolean): void => {
    const target = pending
    setPending(null)
    if (target === null) return
    if (discard) onDiscard()
    navigate(target, { force: true })
  }

  return (
    <Dialog.Root open={pending !== null} onOpenChange={(o) => (o ? undefined : setPending(null))}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content
          data-testid="workflow-leave"
          onKeyDown={(e) => e.nativeEvent.stopPropagation()}
          className="fixed top-[20vh] left-1/2 z-50 flex w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-3 rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg outline-none"
        >
          <Dialog.Title className="text-sm font-semibold">{LEAVE_TITLE}</Dialog.Title>
          <Dialog.Description className="text-xs text-muted-foreground">
            {`${name}: ${keepable ? LEAVE_BODY_KEEP : LEAVE_BODY_LOSE}`}
          </Dialog.Description>
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid="workflow-leave-stay"
              onClick={() => setPending(null)}
            >
              Stay
            </Button>
            <Button
              variant={keepable ? 'outline' : 'default'}
              size="sm"
              data-testid="workflow-leave-discard"
              onClick={() => go(true)}
            >
              Discard changes
            </Button>
            {keepable && (
              <Button size="sm" data-testid="workflow-leave-keep" onClick={() => go(false)}>
                Keep them for later
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
