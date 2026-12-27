// What an ask would do, as the vendor said it: often a whole command, with its line breaks. It is shown exactly as
// written (lines kept, a long word broken) in an inner scroll region with a fixed maximum height, so the buttons stay
// beside it; the region takes keyboard focus, so all of a long command can be read before it is answered.
import { cn } from '../../lib/cn.ts'
import { REGION } from '../run/follow.tsx'

export const ASK_DETAIL_LABEL = 'What it asks to do'

export function AskDetail({
  id,
  detail,
  testId,
}: {
  /** The text's own id (the card's aria-describedby, a toggle's aria-controls). */
  id: string
  detail: string
  testId: string
}): React.JSX.Element {
  return (
    <div
      role="group"
      tabIndex={0}
      aria-label={ASK_DETAIL_LABEL}
      data-testid={testId}
      data-scroll-region="ask-detail"
      className={cn(
        'max-h-[min(12rem,var(--run-region-max,50vh))] rounded-md bg-muted px-2.5 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring',
        REGION,
      )}
    >
      <pre id={id} className="stream-text break-words whitespace-pre-wrap">
        {detail}
      </pre>
    </div>
  )
}
