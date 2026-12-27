// The workflow's conditions (a branch's `when`, a loop's `until`) evaluated over a Flow run's state. A closed set, no
// code: open findings by severity, a check's verdict, the depth, files changed, cost and minutes so far, a JSON
// output's field, an output's text, and all / any / not. Pure.
import { hasEvidence } from '../../shared/findings.ts'
import type { Cmp, Predicate } from '../../shared/workflow.ts'
import { openFindings } from './prompt.ts'
import type { FlowRunState } from './types.ts'
import type { VerifyResultInput } from '../supervisor/types.ts'

export function compare(a: number, op: Cmp, b: number): boolean {
  switch (op) {
    case '<':
      return a < b
    case '<=':
      return a <= b
    case '==':
      return a === b
    case '>=':
      return a >= b
    case '>':
      return a > b
  }
}

/** The value at a dotted path (`a.b[0].c`) of a JSON value; undefined when it is not there. */
export function valueAt(v: unknown, path: string): unknown {
  const parts = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((p) => p !== '')
  let cur: unknown = v
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = Array.isArray(cur)
      ? /^\d+$/.test(p)
        ? cur[Number(p)]
        : undefined
      : (cur as Record<string, unknown>)[p]
  }
  return cur
}

export interface PredicateFacts {
  /** The run's state now. */
  state: FlowRunState
  /** The event's time. */
  at: number
}

/** Open findings that count: by severity, and only those with evidence when asked. */
export function openCount(s: FlowRunState, severity: 'must' | 'should' | 'any', evidence?: boolean): number {
  return openFindings(s).filter(
    (f) => (severity === 'any' || f.severity === severity) && (evidence !== true || hasEvidence(f)),
  ).length
}

/**
 * The commands of a check round that did not run (not trusted, set up wrong, a missing tool), so they say nothing
 * about the folder. Beside a failed command, those skipped because of it are left out.
 */
export function notRun(results: readonly VerifyResultInput[]): VerifyResultInput[] {
  const failed = results.some((r) => r.status === 'fail')
  return results.filter(
    (r) => r.status === 'skipped-untrusted' || r.status === 'env' || (r.status === 'skipped' && !failed),
  )
}

/** Not passed only because a command did not run: neither passed nor failed. */
export function unchecked(c: { passed: boolean; results: readonly VerifyResultInput[] }): boolean {
  return !c.passed && !c.results.some((r) => r.status === 'fail') && notRun(c.results).length > 0
}

export function evaluate(p: Predicate, facts: PredicateFacts): boolean {
  const s = facts.state
  switch (p.kind) {
    case 'always':
      return true
    case 'findings':
      return compare(openCount(s, p.severity, p.evidence), p.op, p.value)
    case 'check': {
      const c = s.checks[p.node]
      // A check that has not run yet, or whose commands did not run, has neither passed nor failed.
      if (c === undefined || unchecked(c)) return false
      return p.is === 'passed' ? c.passed : !c.passed
    }
    case 'depth':
      return s.config.depth === p.is
    case 'changed':
      return compare(s.filesChanged, p.op, p.value)
    case 'cost':
      return compare(s.spentUsd ?? 0, p.op, p.usd)
    case 'minutes':
      return compare(Math.floor(Math.max(0, facts.at - s.createdAt) / 60_000), p.op, p.value)
    case 'output': {
      const out = s.outputs[p.node]
      if (out?.json === undefined) return false
      const v = valueAt(out.json, p.path)
      const scalar = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
      return v === p.equals || (scalar && String(v) === String(p.equals))
    }
    case 'text': {
      const out = s.outputs[p.node]
      return out !== undefined && out.text.toLowerCase().includes(p.contains.toLowerCase())
    }
    case 'all':
      return p.of.every((q) => evaluate(q, facts))
    case 'any':
      return p.of.some((q) => evaluate(q, facts))
    case 'not':
      return !evaluate(p.of, facts)
  }
}
