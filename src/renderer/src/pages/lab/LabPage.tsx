// The Workflow Lab (#/lab): set up a trial (2 to 4 workflows, a new task or past runs, repeats, a budget, and what it
// would cost before it starts), the trials so far, and one trial's results: per workflow the mean and spread across
// repeats and the wins in paired comparisons, each round's attempts with a pick, and "Use by default" (the Built-in is
// one click away). `?workflows=a,b` preselects, `?trial=<id>` opens a trial. The page is one column in the window's
// one scroll region; every line that fills in later keeps its room, and the buttons keep their size.
import { FlaskConical } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  LAB_TEXT,
  TRIAL_REPEATS_DEFAULT,
  TRIAL_REPEATS_MAX,
  TRIAL_REPEATS_MIN,
  TRIAL_TASKS_MAX,
  TRIAL_WORKFLOWS_MAX,
} from '@shared/lab.ts'
import type { TrialEstimate, TrialLine, TrialPastRuns, TrialStartRequest, TrialView } from '@shared/lab.ts'
import { ENGINE_LABEL, WORKFLOW_LAYER_LABEL } from '@shared/workflow.ts'
import type { WorkflowsList } from '@shared/workflow.ts'
import { Button } from '../../components/ui/Button.tsx'
import { Checkbox } from '../../components/ui/Checkbox.tsx'
import { DisabledHint } from '../../components/ui/DisabledHint.tsx'
import { Input } from '../../components/ui/Input.tsx'
import { Switch } from '../../components/ui/Switch.tsx'
import { Textarea } from '../../components/ui/Textarea.tsx'
import { invoke } from '../../ipc/client.ts'
import { cn } from '../../lib/cn.ts'
import { formatAgo, formatUsd } from '../../lib/format.ts'
import { href, navigate } from '../../lib/router.ts'
import type { Query } from '../../lib/router.ts'
import { toast } from '../../state/toasts.ts'
import { SETTINGS_TABLE } from '../settings/kit.tsx'
import {
  ESTIMATING,
  HIDDEN_NAME,
  LAB_INTRO,
  LAB_TITLE,
  LOADING,
  NOT_ENOUGH,
  NO_PAST_RUNS,
  NO_TRIALS,
  PICK_NONE,
  PICK_THIS,
  SHOWN_LABELS,
  START_LABEL,
  STOP_LABEL,
  USE_BUILTIN_LABEL,
  USE_DEFAULT_LABEL,
  attemptLine,
  budgetValue,
  canPick,
  notPickableText,
  estimateText,
  pairText,
  resultCells,
  roundsOf,
  setupBlocked,
  trialStateText,
  workflowsFromQuery,
} from './text.ts'

/** A running trial is read again this often (its attempts end on their own time). */
export const LAB_POLL_MS = 4000

const COLUMNS: readonly { key: string; label: string }[] = [
  { key: 'attempts', label: 'Attempts ended' },
  { key: 'finished', label: 'Finished' },
  { key: 'checks', label: 'Checks passed' },
  { key: 'open', label: 'Open findings' },
  { key: 'wrong', label: 'Wrong findings' },
  { key: 'cost', label: 'Cost' },
  { key: 'time', label: 'Time' },
  { key: 'picked', label: 'You picked' },
  { key: 'wins', label: 'Paired' },
]

// ---- setting up a trial ----------------------------------------------------------------------------------------------

function TrialSetup({ preselect }: { preselect: readonly string[] }): React.JSX.Element {
  const [list, setList] = useState<WorkflowsList | null>(null)
  const [chosen, setChosen] = useState<string[]>(() => [...preselect])
  const [kind, setKind] = useState<'prompt' | 'replay'>('prompt')
  const [folder, setFolder] = useState('')
  const [task, setTask] = useState('')
  const [past, setPast] = useState<TrialPastRuns | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [pastError, setPastError] = useState<string | null>(null)
  const [runs, setRuns] = useState<string[]>([])
  const [repeats, setRepeats] = useState(TRIAL_REPEATS_DEFAULT)
  /** The Repeats box as typed; what counts is the last number in range (put right when the box is left). */
  const [repeatsText, setRepeatsText] = useState(String(TRIAL_REPEATS_DEFAULT))
  const [cost, setCost] = useState('')
  const [minutes, setMinutes] = useState('')
  const [estimate, setEstimate] = useState<
    | { kind: 'none' }
    | { kind: 'busy' }
    | { kind: 'ok'; e: TrialEstimate }
    | { kind: 'error'; message: string }
  >({ kind: 'none' })
  const [starting, setStarting] = useState(false)

  const listFolder = kind === 'prompt' && folder.trim() !== '' ? folder.trim() : undefined
  useEffect(() => {
    let live = true
    void invoke('workflows.list', listFolder !== undefined ? { folder: listFolder } : {}).then((r) => {
      if (!live) return
      if (r.ok) setList(r.value)
      setListError(r.ok ? null : r.error.message)
    })
    return () => {
      live = false
    }
  }, [listFolder])
  useEffect(() => {
    if (kind !== 'replay' || past !== null) return
    let live = true
    void invoke('lab.pastRuns').then((r) => {
      if (!live) return
      setPastError(r.ok ? null : r.error.message)
      if (!r.ok) return
      setPast(r.value)
      setRuns((cur) => (cur.length > 0 ? cur : r.value.suggested))
    })
    return () => {
      live = false
    }
  }, [kind, past])

  const maxCostUsd = budgetValue(cost)
  const maxMinutes = budgetValue(minutes)
  // Only workflows that are here and can run count (a link may name one this folder does not have).
  const picked = useMemo(
    () =>
      list === null
        ? []
        : chosen.filter((id) => list.workflows.some((w) => w.workflow.id === id && w.issues.length === 0)),
    [list, chosen],
  )
  const blocked = setupBlocked({
    workflows: picked.length,
    tasks: kind === 'prompt' ? 1 : runs.length,
    folderMissing: kind === 'prompt' && folder.trim() === '',
    taskMissing: kind === 'prompt' && task.trim() === '',
    budgetBad: maxCostUsd === undefined || maxMinutes === undefined,
  })
  const request = useMemo((): TrialStartRequest | null => {
    if (blocked !== null || maxCostUsd === undefined || maxMinutes === undefined) return null
    return {
      workflows: picked,
      tasks:
        kind === 'prompt'
          ? [{ kind: 'prompt', folder: folder.trim(), task }]
          : runs.map((runId) => ({ kind: 'replay' as const, runId })),
      repeats,
      budget: { maxCostUsd, maxMinutes },
    }
  }, [blocked, picked, kind, folder, task, runs, repeats, maxCostUsd, maxMinutes])

  // The estimate follows the setup, a moment after the last change.
  const key = request === null ? '' : JSON.stringify(request)
  useEffect(() => {
    if (request === null) {
      setEstimate({ kind: 'none' })
      return
    }
    let live = true
    setEstimate({ kind: 'busy' })
    const t = setTimeout(() => {
      void invoke('lab.estimate', request).then((r) => {
        if (!live) return
        setEstimate(r.ok ? { kind: 'ok', e: r.value } : { kind: 'error', message: r.error.message })
      })
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
    }
    // `key` stands for the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const toggle = (id: string, on: boolean): void =>
    setChosen((cur) => (on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id)))
  const toggleRun = (id: string, on: boolean): void =>
    setRuns((cur) =>
      on
        ? cur.includes(id) || cur.length >= TRIAL_TASKS_MAX
          ? cur
          : [...cur, id]
        : cur.filter((x) => x !== id),
    )
  const pick = async (): Promise<void> => {
    const r = await invoke('dialog.pickFolder', folder.trim() !== '' ? { defaultPath: folder.trim() } : {})
    if (r.ok && r.value !== null) setFolder(r.value)
  }
  const start = async (): Promise<void> => {
    if (request === null || starting) return
    setStarting(true)
    const r = await invoke('lab.start', request)
    setStarting(false)
    if (r.ok) navigate({ name: 'lab', query: { trial: r.value.trialId } })
    else toast({ level: 'error', message: r.error.message })
  }
  const notes = [LAB_TEXT.unattended, LAB_TEXT.throughQueue, ...(repeats < 3 ? [LAB_TEXT.fewRepeats] : [])]
  const missing = preselect.filter((id) => list !== null && !list.workflows.some((w) => w.workflow.id === id))
  const reason = blocked ?? (estimate.kind === 'error' ? estimate.message : null)
  const button = (
    <Button
      data-testid="lab-start"
      disabled={reason !== null}
      loading={starting}
      onClick={() => void start()}
    >
      {START_LABEL}
    </Button>
  )

  return (
    <section
      aria-label="New trial"
      className="flex flex-col gap-4 rounded-xl border bg-card p-5 text-card-foreground"
    >
      <h2 className="text-base font-semibold">New trial</h2>

      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">Workflows to compare</h3>
        <p className="text-xs text-muted-foreground">
          Choose 2 to {TRIAL_WORKFLOWS_MAX}. A copy of the Built-in with one change against the Built-in shows
          what that change does.
        </p>
        {list === null ? (
          <p className="min-h-8 text-sm text-muted-foreground">{listError ?? 'Reading your workflows…'}</p>
        ) : (
          <ul data-testid="lab-workflows" className="flex flex-col">
            {list.workflows.map((w) => {
              const id = w.workflow.id
              const on = chosen.includes(id)
              const broken = w.issues.length > 0
              return (
                <li key={id} className="flex h-8 min-w-0 items-center gap-2">
                  <Checkbox
                    id={`lab-wf-${id}`}
                    data-testid={`lab-wf-${id}`}
                    checked={on}
                    disabled={broken || (!on && picked.length >= TRIAL_WORKFLOWS_MAX)}
                    onCheckedChange={(v) => toggle(id, v === true)}
                  />
                  <label
                    htmlFor={`lab-wf-${id}`}
                    className="min-w-0 truncate text-sm"
                    title={w.workflow.name}
                  >
                    {w.workflow.name}
                  </label>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {ENGINE_LABEL[w.engine]} · {WORKFLOW_LAYER_LABEL[w.layer]}
                    {broken ? ' · has problems' : ''}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
        <p data-testid="lab-missing" className="min-h-5 text-xs text-warning">
          {missing.length > 0 ? `Not found here: ${missing.join(', ')}` : ''}
        </p>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Task</h3>
        <div role="radiogroup" aria-label="Kind of task" className="flex h-8 items-center gap-2">
          <Button
            data-testid="lab-kind-prompt"
            size="sm"
            variant={kind === 'prompt' ? 'default' : 'outline'}
            role="radio"
            aria-checked={kind === 'prompt'}
            onClick={() => setKind('prompt')}
          >
            A new task
          </Button>
          <Button
            data-testid="lab-kind-replay"
            size="sm"
            variant={kind === 'replay' ? 'default' : 'outline'}
            role="radio"
            aria-checked={kind === 'replay'}
            onClick={() => setKind('replay')}
          >
            Past runs, replayed
          </Button>
        </div>
        {kind === 'prompt' ? (
          <div className="flex flex-col gap-2">
            <div className="flex h-9 min-w-0 items-center gap-2">
              <Input
                data-testid="lab-folder"
                aria-label="Folder"
                placeholder="The folder the task is for"
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                className="min-w-0 flex-1"
              />
              <Button size="sm" variant="outline" onClick={() => void pick()}>
                Choose folder…
              </Button>
            </div>
            <Textarea
              data-testid="lab-task"
              aria-label="Task"
              placeholder="What every attempt is asked to do, word for word"
              value={task}
              onChange={(e) => setTask(e.target.value)}
              className="h-24 resize-none"
            />
          </div>
        ) : past === null ? (
          <p data-testid="lab-past-status" className="min-h-8 text-sm text-muted-foreground">
            {pastError ?? 'Looking for runs to replay…'}
          </p>
        ) : past.runs.length === 0 ? (
          <p data-testid="lab-no-past" className="text-sm text-muted-foreground">
            {NO_PAST_RUNS}
          </p>
        ) : (
          <ul data-testid="lab-past" className="flex flex-col">
            {past.runs.map((r) => (
              <li key={r.runId} className="flex h-8 min-w-0 items-center gap-2">
                <Checkbox
                  id={`lab-run-${r.runId}`}
                  data-testid={`lab-run-${r.runId}`}
                  checked={runs.includes(r.runId)}
                  disabled={!runs.includes(r.runId) && runs.length >= TRIAL_TASKS_MAX}
                  onCheckedChange={(v) => toggleRun(r.runId, v === true)}
                />
                <label htmlFor={`lab-run-${r.runId}`} className="min-w-0 truncate text-sm" title={r.title}>
                  Run #{r.displayNo}: {r.title}
                </label>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {r.costUsd !== null ? formatUsd(r.costUsd) : 'No price'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-4">
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          Repeats
          <Input
            data-testid="lab-repeats"
            type="number"
            min={TRIAL_REPEATS_MIN}
            max={TRIAL_REPEATS_MAX}
            value={repeatsText}
            onChange={(e) => {
              setRepeatsText(e.target.value)
              const n = Number(e.target.value)
              if (Number.isInteger(n) && n >= TRIAL_REPEATS_MIN && n <= TRIAL_REPEATS_MAX) setRepeats(n)
            }}
            onBlur={() => {
              const n = Math.round(Number(repeatsText))
              const next =
                repeatsText.trim() === '' || !Number.isFinite(n)
                  ? repeats
                  : Math.min(TRIAL_REPEATS_MAX, Math.max(TRIAL_REPEATS_MIN, n))
              setRepeats(next)
              setRepeatsText(String(next))
            }}
            className="w-20"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          Cost budget (dollars, empty for none)
          <Input
            data-testid="lab-cost"
            inputMode="decimal"
            value={cost}
            onChange={(e) => setCost(e.target.value)}
            className="w-40"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          Time budget (minutes, empty for none)
          <Input
            data-testid="lab-minutes"
            inputMode="numeric"
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            className="w-40"
          />
        </label>
      </div>

      <div className="flex flex-col gap-1">
        {/* Two lines kept for the estimate, so its arrival moves nothing; the notes follow what is chosen here. */}
        <p data-testid="lab-estimate" aria-live="polite" className="min-h-10 text-sm">
          {estimate.kind === 'busy'
            ? ESTIMATING
            : estimate.kind === 'ok'
              ? `${estimateText(estimate.e)}${
                  estimate.e.notes.includes(LAB_TEXT.noPrice) ? ` ${LAB_TEXT.noPrice}` : ''
                }`
              : estimate.kind === 'error'
                ? estimate.message
                : (blocked ?? '')}
        </p>
        <ul data-testid="lab-notes" className="flex flex-col text-xs text-muted-foreground">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
        <div className="flex h-9 items-center gap-2">
          {reason !== null ? <DisabledHint reason={reason}>{button}</DisabledHint> : button}
        </div>
      </div>
    </section>
  )
}

// ---- the trials --------------------------------------------------------------------------------------------------

function TrialList({ selected, epoch }: { selected: string | null; epoch: number }): React.JSX.Element {
  const [lines, setLines] = useState<TrialLine[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const running = lines?.some((t) => t.state === 'running') === true
  // Read again when another trial is opened (one just started is), after a Stop, and now and then while one runs.
  useEffect(() => {
    let live = true
    const read = (): void => {
      void invoke('lab.list').then((r) => {
        if (!live) return
        if (r.ok) setLines(r.value)
        setError(r.ok ? null : r.error.message)
      })
    }
    read()
    const t = running ? setInterval(read, LAB_POLL_MS) : undefined
    return () => {
      live = false
      clearInterval(t)
    }
  }, [epoch, selected, running])
  const now = Date.now()
  return (
    <section aria-label="Trials" className="flex flex-col gap-2">
      <h2 className="text-base font-semibold">Trials</h2>
      {lines === null ? (
        <p data-testid="lab-trials-status" className="text-sm text-muted-foreground">
          {error ?? LOADING}
        </p>
      ) : lines.length === 0 ? (
        <p data-testid="lab-no-trials" className="text-sm text-muted-foreground">
          {NO_TRIALS}
        </p>
      ) : (
        <ul data-testid="lab-trials" className="flex flex-col">
          {lines.map((t) => (
            <li key={t.trialId}>
              <a
                data-testid={`lab-trial-${t.trialId}`}
                aria-current={t.trialId === selected ? 'page' : undefined}
                href={href({ name: 'lab', query: { trial: t.trialId } })}
                className={cn(
                  'flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
                  t.trialId === selected && 'bg-accent',
                )}
              >
                <span className="min-w-0 flex-1 truncate" title={t.name}>
                  {t.name}
                </span>
                <span className="shrink-0 truncate text-xs text-muted-foreground">
                  {trialStateText(t)} · {formatAgo(t.createdAt, now)}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function TrialResults({ trialId, onChange }: { trialId: string; onChange: () => void }): React.JSX.Element {
  const [view, setView] = useState<TrialView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [project, setProject] = useState(false)
  const running = view?.state === 'running'
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const liveRef = useRef(true)
  const read = useRef((): void => undefined)
  read.current = (): void => {
    void invoke('lab.get', { trialId }).then((r) => {
      if (!liveRef.current) return
      if (r.ok) {
        setView(r.value)
        setError(null)
      } else setError(r.error.message)
    })
  }
  useEffect(() => {
    liveRef.current = true
    read.current()
    return () => {
      liveRef.current = false
    }
  }, [trialId])
  // While it runs, its attempts end on their own time: it is read again now and then.
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => read.current(), LAB_POLL_MS)
    return () => clearInterval(t)
  }, [running])

  if (error !== null && view === null) {
    return (
      <section aria-label="Trial" className="flex flex-col gap-2">
        <p data-testid="lab-trial-error" role="alert" className="text-sm text-destructive">
          {error}
        </p>
      </section>
    )
  }
  if (view === null) {
    return (
      <section aria-label="Trial" className="min-h-48">
        <p className="text-sm text-muted-foreground">{LOADING}</p>
      </section>
    )
  }
  const name = (id: string): string => view.workflows.find((w) => w.id === id)?.name ?? id
  const act = async (what: string, fn: () => Promise<void>): Promise<void> => {
    if (busy !== null) return
    setBusy(what)
    await fn()
    setBusy(null)
  }
  const stop = (): Promise<void> =>
    act('stop', async () => {
      const r = await invoke('lab.stop', { trialId })
      if (r.ok) {
        setView(r.value)
        onChangeRef.current()
      } else toast({ level: 'error', message: r.error.message })
    })
  const makeDefault = (workflow: string): Promise<void> =>
    act(`default-${workflow}`, async () => {
      const scope = project && view.projectFolder !== null ? 'project' : 'user'
      const r = await invoke('lab.setDefaultFromTrial', { trialId, workflow, scope })
      if (r.ok) {
        const where = scope === 'project' ? 'in this project' : 'in every project without its own'
        toast({
          level: 'info',
          message: `New runs now use ${workflow === 'builtin' ? 'the Built-in' : name(workflow)} ${where}.`,
        })
      } else toast({ level: 'error', message: r.error.message })
    })
  const pick = (task: number, repeat: number, attemptId: string | null): Promise<void> =>
    act(`pick-${task}-${repeat}-${attemptId ?? 'none'}`, async () => {
      const r = await invoke('lab.pick', { trialId, task, repeat, attemptId })
      if (r.ok) setView(r.value)
      else toast({ level: 'error', message: r.error.message })
    })
  const results = view.results
  const stopButton = (
    <Button
      data-testid="lab-stop"
      size="sm"
      variant="outline"
      disabled={!running}
      loading={busy === 'stop'}
      onClick={() => void stop()}
    >
      {STOP_LABEL}
    </Button>
  )
  const budget = [
    view.budget.maxCostUsd !== null ? `${formatUsd(view.budget.maxCostUsd)} budget` : 'no cost budget',
    view.budget.maxMinutes !== null ? `${view.budget.maxMinutes} minutes` : 'no time budget',
  ].join(', ')

  return (
    <section
      data-testid="lab-trial"
      aria-label="Trial"
      className="flex flex-col gap-4 rounded-xl border bg-card p-5 text-card-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold" title={view.name}>
          {view.name}
        </h2>
        {running ? stopButton : <DisabledHint reason="This trial is not running.">{stopButton}</DisabledHint>}
      </div>
      <p data-testid="lab-trial-state" className="text-sm text-muted-foreground">
        {trialStateText({
          state: view.state,
          ...(view.stop !== undefined ? { stop: view.stop } : {}),
          attempts: view.attempts.length,
          ended: view.attempts.filter((a) => a.status === 'ended').length,
        })}
        . Spent {view.spentUsd !== null ? formatUsd(view.spentUsd) : 'nothing priced'} of {budget}.{' '}
        {view.tasks.length} {view.tasks.length === 1 ? 'task' : 'tasks'}, {view.repeats}{' '}
        {view.repeats === 1 ? 'try' : 'tries'} each.
      </p>

      <div className={SETTINGS_TABLE.frame}>
        <table aria-label="Results by workflow" data-testid="lab-results" className={SETTINGS_TABLE.table}>
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th scope="col" className={cn(SETTINGS_TABLE.cell, 'w-40 font-medium')}>
                Workflow
              </th>
              {COLUMNS.map((c) => (
                <th key={c.key} scope="col" className={cn(SETTINGS_TABLE.cell, 'font-medium')}>
                  {c.label}
                </th>
              ))}
              <th scope="col" className={cn(SETTINGS_TABLE.cell, 'w-32 font-medium')}>
                <span className="sr-only">Default</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {results.workflows.map((r) => {
              const cells = resultCells(r)
              return (
                <tr
                  key={r.workflow}
                  data-testid={`lab-row-${r.workflow}`}
                  data-enough={r.enough}
                  className="border-t"
                >
                  <th scope="row" className={cn(SETTINGS_TABLE.cell, 'font-medium')}>
                    {r.name}
                    {!r.enough && <span className="block text-muted-foreground">{NOT_ENOUGH}</span>}
                  </th>
                  {COLUMNS.map((c) => (
                    <td
                      key={c.key}
                      data-testid={`lab-cell-${r.workflow}-${c.key}`}
                      className={cn(SETTINGS_TABLE.cell, 'tabular-nums')}
                    >
                      {cells[c.key]}
                    </td>
                  ))}
                  <td className={SETTINGS_TABLE.cell}>
                    <Button
                      data-testid={`lab-default-${r.workflow}`}
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      loading={busy === `default-${r.workflow}`}
                      onClick={() => void makeDefault(r.workflow)}
                    >
                      {USE_DEFAULT_LABEL}
                    </Button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <Button
          data-testid="lab-use-builtin"
          size="sm"
          variant="outline"
          disabled={busy !== null}
          loading={busy === 'default-builtin'}
          onClick={() => void makeDefault('builtin')}
        >
          {USE_BUILTIN_LABEL}
        </Button>
        <label className="flex h-7 items-center gap-2 text-xs text-muted-foreground">
          <Switch
            data-testid="lab-default-project"
            checked={project && view.projectFolder !== null}
            disabled={view.projectFolder === null}
            onCheckedChange={setProject}
          />
          {view.projectFolder !== null
            ? 'Only for this trial’s project'
            : 'The tasks are in several folders, so the default is set for every project'}
        </label>
      </div>

      <div data-testid="lab-pairs" className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">Paired comparisons</h3>
        <p className="text-xs text-muted-foreground">
          Two workflows’ attempts at the same task in the same try. Your pick decides a round you picked in;
          otherwise the one that finished, then passed more checks, then left fewer findings open, wins.
        </p>
        {results.pairs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No round has two ended attempts yet.</p>
        ) : (
          <ul className="flex flex-col text-sm">
            {results.pairs.map((p) => (
              <li key={`${p.a}/${p.b}`} data-testid={`lab-pair-${p.a}-${p.b}`}>
                {pairText(p, name)}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div data-testid="lab-rounds" className="flex flex-col gap-3">
        <h3 className="text-sm font-medium">Rounds</h3>
        {roundsOf(view).map((round) => {
          const task = view.tasks[round.task]
          const picked = view.picks.find((p) => p.task === round.task && p.repeat === round.repeat)
          const pickable = canPick(round.attempts)
          return (
            <div
              key={`${round.task}/${round.repeat}`}
              data-testid={`lab-round-${round.task}-${round.repeat}`}
              className="flex flex-col gap-2 rounded-lg border p-3"
            >
              <p className="truncate text-sm font-medium" title={task?.title}>
                {task?.title ?? ''} · try {round.repeat} of {view.repeats}
              </p>
              <div className="grid gap-2 md:grid-cols-2">
                {round.attempts.map((a, i) => {
                  // Names come back with the pick, so the pick is about what each attempt made.
                  const shown = picked !== undefined ? name(a.workflow) : HIDDEN_NAME
                  const label = SHOWN_LABELS[i] ?? `Result ${i + 1}`
                  const isPick = picked?.attemptId === a.id
                  return (
                    <div
                      key={a.id}
                      data-testid={`lab-attempt-${a.id}`}
                      data-picked={isPick || undefined}
                      className={cn(
                        'flex min-w-0 flex-col gap-1 rounded-md border p-2',
                        isPick && 'border-primary',
                      )}
                    >
                      <p className="flex min-w-0 items-center gap-2 text-xs">
                        <span className="shrink-0 font-medium">{label}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={shown}>
                          {shown}
                        </span>
                        {a.runId !== undefined && picked !== undefined && (
                          <a
                            className="shrink-0 underline underline-offset-2"
                            href={href({ name: 'run', runId: a.runId })}
                          >
                            Run #{a.displayNo}
                          </a>
                        )}
                      </p>
                      <p className="truncate text-xs text-muted-foreground" title={attemptLine(a)}>
                        {attemptLine(a)}
                      </p>
                      <p className="line-clamp-4 h-16 text-xs whitespace-pre-wrap" title={a.score?.closing}>
                        {a.score?.closing ?? ''}
                      </p>
                      <div className="flex h-7 items-center">
                        <Button
                          data-testid={`lab-pick-${a.id}`}
                          size="sm"
                          variant={isPick ? 'default' : 'outline'}
                          disabled={!pickable || a.status !== 'ended' || a.cut === true || busy !== null}
                          onClick={() => void pick(round.task, round.repeat, a.id)}
                        >
                          {PICK_THIS}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="flex h-7 items-center gap-2">
                <Button
                  data-testid={`lab-pick-none-${round.task}-${round.repeat}`}
                  size="sm"
                  variant={picked !== undefined && picked.attemptId === null ? 'default' : 'ghost'}
                  disabled={!pickable || busy !== null}
                  onClick={() => void pick(round.task, round.repeat, null)}
                >
                  {PICK_NONE}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {!pickable
                    ? notPickableText(round.attempts)
                    : picked === undefined
                      ? 'Names are hidden until you pick.'
                      : 'Picked. Pick again to change it.'}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

export function LabPage({ query }: { query: Query }): React.JSX.Element {
  // The workflows a link asked for stay chosen while a trial is open (its link names none): the setup is kept as typed.
  const asked = query['workflows']
  const [lastAsked, setLastAsked] = useState(asked)
  if (asked !== undefined && asked !== lastAsked) setLastAsked(asked)
  const preselect = useMemo(() => workflowsFromQuery(lastAsked), [lastAsked])
  const trialId = query['trial'] ?? null
  const [epoch, setEpoch] = useState(0)
  return (
    <div data-testid="lab-page" className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-5">
      <header className="flex flex-col gap-1">
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <FlaskConical aria-hidden className="size-5 text-muted-foreground" />
          {LAB_TITLE}
        </h1>
        <p className="text-sm text-muted-foreground">{LAB_INTRO}</p>
      </header>
      <TrialSetup key={preselect.join(',')} preselect={preselect} />
      {trialId !== null && (
        <TrialResults key={trialId} trialId={trialId} onChange={() => setEpoch((n) => n + 1)} />
      )}
      {/* Last on the page: the list growing as trials are added moves nothing below it. */}
      <TrialList selected={trialId} epoch={epoch} />
    </div>
  )
}
