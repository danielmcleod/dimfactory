// Whether a run can use a workflow now, in one place: core runs a workflow without problems on the Classic engine;
// a Flow workflow runs on the Flow engine. FLOW_ENGINE_READY stays as the one switch should a build leave it out
// (core would refuse such runs too).
import type { WorkflowView } from '@shared/workflow.ts'
import { NEEDS_FLOW } from './text.ts'

/** The Flow engine is part of this build. */
export const FLOW_ENGINE_READY = true

/** A reason inside a sentence ("Needs the Flow engine" → "needs the Flow engine"). */
export function inSentence(reason: string): string {
  return reason.charAt(0).toLowerCase() + reason.slice(1)
}

/** Why a run cannot use this workflow now (null: it can). */
export function cannotRunReason(
  v: { engine: WorkflowView['engine']; issues: readonly WorkflowView['issues'][number][] },
  flowReady: boolean = FLOW_ENGINE_READY,
): string | null {
  if (v.issues.length > 0) {
    return v.issues.length === 1
      ? 'Has a problem to fix first'
      : `Has ${v.issues.length} problems to fix first`
  }
  if (v.engine === 'flow' && !flowReady) return NEEDS_FLOW
  return null
}
