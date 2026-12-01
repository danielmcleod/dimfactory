// An attempt's score, read from its run when it ends (pure): the checks Dim Factory ran on the result (the last Verify
// round's commands, the page-load check, the acceptance review's verdicts), the findings still open at the end, the
// findings that turned out wrong, what it cost and how long it took on the clock. A Flow run's attempt is scored the
// same way from its Flow state (flowAttemptScore).
import type { AttemptChecks, AttemptScore } from '../../shared/lab.ts'
import type { PreviewSmokeView } from '../../shared/preview.ts'
import type { RunSummary } from '../../shared/run.ts'
import type { FlowRunState } from '../flow/types.ts'
import { CLOSING_MAX, sideDetail } from '../match/detail.ts'
import { projectRelativePaths } from '../supervisor/derive.ts'
import type { RunState, StepState } from '../supervisor/types.ts'

/** A closing message is kept this long in the record (the run has it whole). */
export const LAB_CLOSING_MAX = Math.min(CLOSING_MAX, 4000)

/** The verify commands' and the page-load check's part of a score. */
function baseChecks(
  runId: string,
  verify: { passed: number; failed: number } | undefined,
  smoke: PreviewSmokeView | null,
): AttemptChecks {
  const out: AttemptChecks = { passed: 0, total: 0 }
  if (verify !== undefined && verify.passed + verify.failed > 0) {
    out.verify = verify
    out.passed += verify.passed
    out.total += verify.passed + verify.failed
  }
  // The run's own page-load check (Run & Preview's smoke check of this run), when one ran.
  if (smoke !== null && (smoke.runId === undefined || smoke.runId === runId)) {
    const ok = smoke.loaded && smoke.error === undefined && smoke.consoleErrors.length === 0
    out.pageLoad = ok
    out.total += 1
    if (ok) out.passed += 1
  }
  return out
}

export function attemptChecks(s: RunState, smoke: PreviewSmokeView | null): AttemptChecks {
  const out = baseChecks(s.runId, sideDetail(s).checks, smoke)
  const results = s.acceptance?.results
  if (results !== undefined) {
    const judged = Object.values(results).filter((r) => r.status !== 'unknown')
    if (judged.length > 0) {
      const met = judged.filter((r) => r.status === 'met').length
      out.acceptance = { met, total: judged.length }
      out.passed += met
      out.total += judged.length
    }
  }
  return out
}

const ran = (st: StepState | undefined): boolean =>
  st !== undefined && st.status !== 'queued' && st.status !== 'skipped'

/**
 * Findings still open when the run ended. With Fix until green: what its last round left open. With one Fix: what the
 * findings gate left out of Fix, plus the checks that still fail after it. Without Fix: every finding, plus the checks
 * that fail. Null when no reviewer and no check produced any list to count.
 */
export function openFindings(s: RunState): number | null {
  const fs = s.findings
  const verifyMust = (fs?.verify?.findings ?? []).filter((f) => f.severity === 'must').length
  const rounds = s.fixLoop?.rounds ?? []
  const last = rounds[rounds.length - 1]
  if (last !== undefined && last.status !== 'running') return last.open.length
  if (fs === undefined) return null
  const wrong = new Set(fs.wrong?.wrong ?? [])
  const listed = fs.list.filter((f) => !wrong.has(f.id))
  if (ran(s.steps.fix)) {
    const selected = new Set(fs.selected)
    return listed.filter((f) => !selected.has(f.id)).length + verifyMust
  }
  return listed.length + verifyMust
}

/** Findings that turned out wrong (Fix disputed them and the checks after confirmed it); null when Fix did not run. */
export function wrongFindings(s: RunState): number | null {
  if (!ran(s.steps.fix)) return null
  return s.findings?.wrong?.wrong.length ?? 0
}

export function attemptScore(
  s: RunState,
  summary: Pick<RunSummary, 'status' | 'outcome' | 'progress' | 'createdAt' | 'endedAt'> | undefined,
  smoke: PreviewSmokeView | null,
): AttemptScore {
  const status = summary?.status ?? s.status
  const endedAt = summary?.endedAt ?? s.endedAt
  const createdAt = summary?.createdAt ?? s.createdAt
  const closing = sideDetail(s).closing
  const outcome = summary?.outcome ?? s.outcome
  return {
    finished: status === 'completed',
    ...(outcome !== undefined ? { outcome } : {}),
    checks: attemptChecks(s, smoke),
    openFindings: openFindings(s),
    wrongFindings: wrongFindings(s),
    costUsd: summary?.progress.costUsd ?? null,
    wallMs: endedAt !== undefined ? Math.max(0, endedAt - createdAt) : null,
    ...closingOf(closing),
  }
}

const closingOf = (closing: string | undefined): { closing?: string } =>
  closing !== undefined
    ? { closing: closing.length > LAB_CLOSING_MAX ? `${closing.slice(0, LAB_CLOSING_MAX)}\n…` : closing }
    : {}

// ---- a Flow run's score ------------------------------------------------------------------------------------------

/** A Flow run's checks: its last verify round's commands and the page-load check (it has no acceptance review). */
export function flowAttemptChecks(s: FlowRunState, smoke: PreviewSmokeView | null): AttemptChecks {
  const results = s.verified?.results ?? []
  const verify = {
    passed: results.filter((r) => r.status === 'pass').length,
    failed: results.filter((r) => r.status === 'fail').length,
  }
  return baseChecks(s.runId, verify, smoke)
}

/**
 * A Flow run's findings still open when it ended (its merged list, re-checks applied); null when no reviewer, check or
 * scan produced any list to count.
 */
export function flowOpenFindings(s: FlowRunState): number | null {
  if (Object.keys(s.findings.bySource).length === 0 && s.findings.list.length === 0) return null
  return s.findings.list.length
}

/** What a Flow run's last builder (a build or fix node) said at the end, paths made relative to the folder. */
export function flowClosing(s: FlowRunState): string | undefined {
  for (let i = s.order.length - 1; i >= 0; i--) {
    const inst = s.insts[s.order[i] ?? '']
    if (inst === undefined || inst.kind !== 'agent' || inst.status !== 'done') continue
    const step = s.config.agents[inst.node]?.step
    if (step !== 'implement' && step !== 'fix') continue
    const said = inst.result?.trim() ?? ''
    if (said === '') continue
    const roots = s.copy !== undefined ? [s.copy.path, s.folder] : [s.folder]
    const text = projectRelativePaths(said, roots)
    return text.length > CLOSING_MAX ? `${text.slice(0, CLOSING_MAX)}\n…` : text
  }
  return undefined
}

/** A Flow run's attempt score, read as attemptScore reads a classic run's (no finding is ever judged wrong). */
export function flowAttemptScore(
  s: FlowRunState,
  summary: Pick<RunSummary, 'status' | 'outcome' | 'progress' | 'createdAt' | 'endedAt'> | undefined,
  smoke: PreviewSmokeView | null,
): AttemptScore {
  const status = summary?.status ?? s.status
  const endedAt = summary?.endedAt ?? s.endedAt
  const createdAt = summary?.createdAt ?? s.createdAt
  const outcome = summary?.outcome ?? s.outcome
  return {
    finished: status === 'completed',
    ...(outcome !== undefined ? { outcome } : {}),
    checks: flowAttemptChecks(s, smoke),
    openFindings: flowOpenFindings(s),
    wrongFindings: null,
    costUsd: summary?.progress.costUsd ?? s.spentUsd,
    wallMs: endedAt !== undefined ? Math.max(0, endedAt - createdAt) : null,
    ...closingOf(flowClosing(s)),
  }
}
