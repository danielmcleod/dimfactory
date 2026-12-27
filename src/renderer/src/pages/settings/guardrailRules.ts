// One guardrail added to, or taken out of, one config file's own rules. Never the resolved list: that one joins your
// rules with a project's, so writing it back would copy rules from one file into the other. Every edit names its one
// rule (an add at the end of the list, a remove of the rule it means) and edits run one after another, so no edit
// carries an older copy of the list over a newer one: two quick clicks, or an edit made in an editor, both stay.
import type { JsonPatchOp } from '@shared/failure.ts'
import type { GuardrailRule } from '@shared/guardrails.ts'
import { ruleKey } from '@shared/guardrails.ts'
import type { ConfigWriteResult, Result } from '@shared/ipc.ts'
import { invoke } from '../../ipc/client.ts'
import type { ConfigTarget } from './general/configWrite.ts'
import { targetReq } from './general/configWrite.ts'

export type RuleEdit = 'add' | 'remove'

const RULES = '/guardrails/rules'
/** How often an edit reads the file again after it changed between the read and the write. */
const TRIES = 3

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** The rules written in one file (its parsed value, not the resolved config). */
function ownRules(value: unknown): unknown[] {
  const g = isObj(value) ? value['guardrails'] : undefined
  const rules = isObj(g) ? g['rules'] : undefined
  return Array.isArray(rules) ? rules : []
}

/**
 * The ops for one edit of a file holding `value`: none when the rule is there already, or gone already. A remove tests
 * each place first, so core refuses it when the list moved meanwhile rather than take out another rule.
 */
export function ruleOps(value: unknown, edit: RuleEdit, rule: GuardrailRule): JsonPatchOp[] {
  const key = ruleKey(rule)
  const at = ownRules(value).flatMap((r, i) =>
    isObj(r) && ruleKey(r as GuardrailRule) === key ? [{ i, value: r }] : [],
  )
  if (edit === 'add') return at.length > 0 ? [] : [{ op: 'add', path: `${RULES}/-`, value: rule }]
  // The last one first: the places before it stay as they are.
  return at.reverse().flatMap((r): JsonPatchOp[] => [
    { op: 'test', path: `${RULES}/${r.i}`, value: r.value },
    { op: 'remove', path: `${RULES}/${r.i}` },
  ])
}

async function edit(
  target: ConfigTarget,
  what: RuleEdit,
  rule: GuardrailRule,
): Promise<Result<ConfigWriteResult | null>> {
  for (let n = 1; ; n++) {
    const file = await invoke('config.read', targetReq(target))
    if (!file.ok) return file
    const ops = ruleOps(file.value.value, what, rule)
    if (ops.length === 0) return { ok: true, value: null }
    const r = await invoke('config.patch', { ...targetReq(target), ops })
    if (r.ok || r.error.code !== 'CONFLICT' || n === TRIES) return r
  }
}

let last: Promise<unknown> = Promise.resolve()

/** Add or remove one rule in one file, after the edits asked for before it. null: the file already had it that way. */
export function editRule(
  target: ConfigTarget,
  what: RuleEdit,
  rule: GuardrailRule,
): Promise<Result<ConfigWriteResult | null>> {
  const run = last.then(() => edit(target, what, rule))
  last = run.catch(() => undefined)
  return run
}
