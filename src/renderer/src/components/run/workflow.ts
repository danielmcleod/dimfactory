// The run's workflow as the Run header names it: "Workflow: <name> (Classic)" or "(Flow)".
import { ENGINE_LABEL } from '@shared/workflow.ts'
import type { RunWorkflow } from '@shared/workflow.ts'

export function workflowFact(w: Pick<RunWorkflow, 'name' | 'engine'>): string {
  return `Workflow: ${w.name} (${ENGINE_LABEL[w.engine]})`
}
