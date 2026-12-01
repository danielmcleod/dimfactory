// Workflow Lab commands: `lab.estimate` (what a trial would run and cost, before anything starts), `lab.start`,
// `lab.list`, `lab.get`, `lab.stop`, `lab.pick` (the person's pick in one round) and `lab.setDefaultFromTrial` (make
// one of the trial's workflows, or the Built-in, the one runs use). A HandlerMap fragment createHandlers spreads in;
// the core's side comes through `ctx.lab` (lab/service.ts, wired in app-core.ts), so a context without it answers
// UNSUPPORTED. Requests reach here already through their zod schemas.
import { isAbsolute, resolve } from 'node:path'
import type { RunStarted } from '../shared/ipc.ts'
import type {
  TrialEstimate,
  TrialLine,
  TrialPastRuns,
  TrialPickRequest,
  TrialStartRequest,
  TrialView,
} from '../shared/lab.ts'
import type { WorkflowScoredAttempt } from '../shared/scoreboard.ts'
import type { QueueLabAttempt } from '../shared/factory.ts'
import { DimFactoryError } from './errors.ts'
import type { HandlerContext, HandlerMap } from './handlers.ts'
import { workflowHandlers } from './handlers-workflows.ts'

/** What the Lab commands need (lab/service.ts `LabService`). */
export interface LabHost {
  estimate(req: TrialStartRequest): Promise<TrialEstimate>
  start(req: TrialStartRequest): Promise<TrialView>
  list(): Promise<TrialLine[]>
  pastRuns(): Promise<TrialPastRuns>
  get(trialId: string): Promise<TrialView>
  stop(trialId: string): Promise<TrialView>
  pick(req: TrialPickRequest): Promise<TrialView>
  defaultTarget(
    trialId: string,
    workflow: string,
    scope: 'user' | 'project',
  ): Promise<{ id: string | null; scope: 'user' | 'project'; folder?: string }>
  startAttempt(l: QueueLabAttempt): Promise<RunStarted>
  scoredAttempts(): Promise<WorkflowScoredAttempt[]>
}

const absFolder = (f: string): string => (isAbsolute(f) ? f : resolve(f))

/** The request with its folders made absolute (a relative folder is the process's working folder's). */
function normalized(req: TrialStartRequest): TrialStartRequest {
  return {
    ...req,
    tasks: req.tasks.map((t) => (t.kind === 'prompt' ? { ...t, folder: absFolder(t.folder) } : t)),
  }
}

export function labHandlers(ctx: HandlerContext): HandlerMap {
  const host = (): LabHost => {
    const h = ctx.lab
    if (h === undefined) throw new DimFactoryError('UNSUPPORTED', 'The Workflow Lab is not available here.')
    return h
  }
  const writable = (): void => {
    if (ctx.readOnly) throw new DimFactoryError('FORBIDDEN', 'This Dim Factory process is read-only.')
  }
  return {
    'lab.estimate': (req) => host().estimate(normalized(req)),
    'lab.start': (req) => {
      writable()
      return host().start(normalized(req))
    },
    'lab.list': () => host().list(),
    'lab.pastRuns': () => host().pastRuns(),
    'lab.get': (req) => host().get(req.trialId),
    'lab.stop': (req) => {
      writable()
      return host().stop(req.trialId)
    },
    'lab.pick': (req) => {
      writable()
      return host().pick(req)
    },
    'lab.setDefaultFromTrial': async (req) => {
      writable()
      const t = await host().defaultTarget(req.trialId, req.workflow, req.scope)
      // The same write as workflows.setDefault: only a workflow a run could use now, in the user or project file.
      const setDefault = workflowHandlers(ctx)['workflows.setDefault']
      if (setDefault === undefined)
        throw new DimFactoryError('UNSUPPORTED', 'Workflows are not available here.')
      return setDefault({
        scope: t.scope,
        id: t.id,
        ...(t.folder !== undefined ? { folder: t.folder } : {}),
      })
    },
  }
}
