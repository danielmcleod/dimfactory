// The composer's Workflow row: a menu of the folder's workflows (the Built-in, yours, the project's), the settings'
// default marked and shown until another is picked, and a one-line note: what the workflow is, or why a run cannot
// use it ("Needs the Flow engine", its problems). UI standard: the row is always there and one line high; the menu
// keeps one width (it is there, disabled, before the list arrives) and the note is cut to fit.
import type { WorkflowsList } from '@shared/workflow.ts'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/Select.tsx'
import { shownWorkflowId, workflowLabel, workflowNote, workflowOf } from './workflows.ts'

export function WorkflowRow({
  list,
  picked,
  error,
  onChange,
}: {
  list: WorkflowsList | null
  /** The user's pick (null: the default). */
  picked: string | null
  error: string | null
  onChange: (id: string | null) => void
}): React.JSX.Element {
  const id = 'composer-workflow'
  const shown = shownWorkflowId(list, picked)
  const view = workflowOf(list, shown)
  const defaultId = list?.default.id
  const note = workflowNote(view, error)
  return (
    <div data-testid={`${id}-row`} className="flex min-h-7 min-w-0 items-center gap-2">
      <span id={`${id}-label`} className="shrink-0 text-xs font-medium text-muted-foreground">
        Workflow
      </span>
      <Select
        value={list === null ? '' : shown}
        // Picking the default again goes back to "the default" (nothing is sent).
        onValueChange={(v) => onChange(v === defaultId ? null : v)}
        disabled={list === null}
      >
        <SelectTrigger
          size="sm"
          data-testid={id}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-note`}
          className="w-36 shrink-0 lg:w-44"
        >
          <SelectValue placeholder="Built-in" />
        </SelectTrigger>
        <SelectContent>
          {(list?.workflows ?? []).map((v) => (
            <SelectItem
              key={`${v.layer}:${v.workflow.id}`}
              value={v.workflow.id}
              data-testid={`${id}-option-${v.workflow.id}`}
            >
              {workflowLabel(v, v.workflow.id === defaultId)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p
        id={`${id}-note`}
        data-testid={`${id}-note`}
        title={note}
        className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
      >
        {note}
      </p>
    </div>
  )
}
