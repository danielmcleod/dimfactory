// A small structured editor for a branch's or a loop's condition: the closed set of predicates (no code), each kind
// with its own few fields, and All of / Any of / Not around others, nested up to the validator's depth. Each change
// hands back the whole condition.
import { Plus, X } from 'lucide-react'
import { CMPS, PREDICATE_DEPTH_MAX } from '@shared/workflow.ts'
import type { Cmp, Predicate, WorkflowNode } from '@shared/workflow.ts'
import { Button } from '../../components/ui/Button.tsx'
import { CMP_LABEL } from '../../components/workflow/text.ts'
import { nodeName } from '@shared/workflow.ts'
import { ChoiceSelect, NumberField, TextField } from './fields.tsx'
import type { Choice } from './fields.tsx'

type Kind = Predicate['kind']

const KIND_CHOICES: readonly Choice<Kind>[] = [
  { value: 'always', label: 'Always' },
  { value: 'findings', label: 'Open findings' },
  { value: 'check', label: "A check's result" },
  { value: 'depth', label: 'Quick or Thorough' },
  { value: 'changed', label: 'Files changed' },
  { value: 'cost', label: 'Cost so far' },
  { value: 'minutes', label: 'Minutes so far' },
  { value: 'output', label: 'A field of a JSON output' },
  { value: 'text', label: "An agent's text" },
  { value: 'all', label: 'All of these' },
  { value: 'any', label: 'Any of these' },
  { value: 'not', label: 'Not this' },
]
const GROUPS: ReadonlySet<Kind> = new Set<Kind>(['all', 'any', 'not'])
const CMP_CHOICES: readonly Choice<Cmp>[] = CMPS.map((c) => ({ value: c, label: CMP_LABEL[c] }))
const SEVERITY_CHOICES: readonly Choice<'must' | 'should' | 'any'>[] = [
  { value: 'must', label: '[must]' },
  { value: 'should', label: '[should]' },
  { value: 'any', label: 'Any severity' },
]

/** A predicate of a new kind, keeping the old one inside when the new kind wraps others. */
export function predicateOfKind(kind: Kind, from: Predicate, nodes: readonly WorkflowNode[]): Predicate {
  const check = nodes.find((n) => n.kind === 'check')?.id ?? 'verify-1'
  const agents = nodes.filter((n) => n.kind === 'agent')
  const agent = agents[0]?.id ?? 'plan'
  const json = agents.find((n) => n.kind === 'agent' && n.output === 'json')?.id ?? agent
  switch (kind) {
    case 'always':
      return { kind }
    case 'findings':
      return { kind, op: '==', value: 0, severity: 'must' }
    case 'check':
      return { kind, node: check, is: 'passed' }
    case 'depth':
      return { kind, is: 'full' }
    case 'changed':
      return { kind, op: '>', value: 0 }
    case 'cost':
      return { kind, op: '>', usd: 1 }
    case 'minutes':
      return { kind, op: '>', value: 30 }
    case 'output':
      return { kind, node: json, path: 'result', equals: true }
    case 'text':
      return { kind, node: agent, contains: 'done' }
    case 'all':
    case 'any':
      return { kind, of: [from.kind === 'all' || from.kind === 'any' ? { kind: 'always' } : from] }
    case 'not':
      return { kind, of: from.kind === 'not' ? from.of : from }
  }
}

/** What a typed "equals" value is: true, false, a number, else the text. */
export function parseEquals(text: string): string | number | boolean {
  const t = text.trim()
  if (t === 'true') return true
  if (t === 'false') return false
  if (t !== '' && Number.isFinite(Number(t))) return Number(t)
  return t
}

function nodeChoices(
  nodes: readonly WorkflowNode[],
  kind: WorkflowNode['kind'],
  current: string,
): Choice<string>[] {
  const out = nodes.filter((n) => n.kind === kind).map((n) => ({ value: n.id, label: nodeName(n) }))
  return out.some((c) => c.value === current) ? out : [...out, { value: current, label: current }]
}

export function PredicateEditor({
  id,
  label,
  value,
  nodes,
  disabled,
  depth = 1,
  onChange,
}: {
  id: string
  label: string
  value: Predicate
  /** The workflow's nodes (the checks and agents a condition may name). */
  nodes: readonly WorkflowNode[]
  disabled?: boolean
  depth?: number
  onChange: (p: Predicate) => void
}): React.JSX.Element {
  const off = disabled === true
  const kinds = KIND_CHOICES.map((c) =>
    GROUPS.has(c.value) && depth >= PREDICATE_DEPTH_MAX
      ? { ...c, disabled: `At most ${PREDICATE_DEPTH_MAX} levels` }
      : c,
  )
  const p = value
  return (
    <div data-testid={id} className="flex flex-col gap-2">
      <ChoiceSelect
        id={`${id}-kind`}
        label={label}
        value={p.kind}
        choices={kinds}
        disabled={off}
        onChange={(k) => {
          if (k !== undefined && k !== p.kind) onChange(predicateOfKind(k, p, nodes))
        }}
      />
      {(p.kind === 'findings' || p.kind === 'changed' || p.kind === 'cost' || p.kind === 'minutes') && (
        <div className="grid grid-cols-2 gap-2">
          <ChoiceSelect
            id={`${id}-op`}
            label="Is"
            value={p.op}
            choices={CMP_CHOICES}
            disabled={off}
            onChange={(op) => {
              if (op !== undefined) onChange({ ...p, op })
            }}
          />
          {p.kind === 'cost' ? (
            <NumberField
              id={`${id}-usd`}
              label="US dollars"
              value={p.usd}
              min={0}
              max={10_000}
              step={0.01}
              disabled={off}
              onCommit={(usd) => {
                if (usd !== undefined) onChange({ ...p, usd })
              }}
            />
          ) : (
            <NumberField
              id={`${id}-value`}
              label={p.kind === 'findings' ? 'How many' : p.kind === 'changed' ? 'Files' : 'Minutes'}
              value={p.value}
              min={0}
              max={p.kind === 'minutes' ? 1_440 : p.kind === 'changed' ? 100_000 : 1_000}
              disabled={off}
              onCommit={(v) => {
                if (v !== undefined) onChange({ ...p, value: v })
              }}
            />
          )}
        </div>
      )}
      {p.kind === 'findings' && (
        <div className="grid grid-cols-2 gap-2">
          <ChoiceSelect
            id={`${id}-severity`}
            label="Severity"
            value={p.severity}
            choices={SEVERITY_CHOICES}
            disabled={off}
            onChange={(severity) => {
              if (severity !== undefined) onChange({ ...p, severity })
            }}
          />
          <ChoiceSelect
            id={`${id}-evidence`}
            label="Counted"
            value={p.evidence === true ? 'evidence' : 'every'}
            choices={[
              { value: 'every', label: 'Every one' },
              { value: 'evidence', label: 'With evidence only' },
            ]}
            disabled={off}
            onChange={(v) => {
              const { evidence: _drop, ...rest } = p
              onChange(v === 'evidence' ? { ...rest, evidence: true } : rest)
            }}
          />
        </div>
      )}
      {p.kind === 'check' && (
        <div className="grid grid-cols-2 gap-2">
          <ChoiceSelect
            id={`${id}-node`}
            label="Check"
            value={p.node}
            choices={nodeChoices(nodes, 'check', p.node)}
            disabled={off}
            onChange={(node) => {
              if (node !== undefined) onChange({ ...p, node })
            }}
          />
          <ChoiceSelect
            id={`${id}-is`}
            label="Has"
            value={p.is}
            choices={[
              { value: 'passed', label: 'Passed' },
              { value: 'failed', label: 'Failed' },
            ]}
            disabled={off}
            onChange={(is) => {
              if (is !== undefined) onChange({ ...p, is })
            }}
          />
        </div>
      )}
      {p.kind === 'depth' && (
        <ChoiceSelect
          id={`${id}-is`}
          label="The run is"
          value={p.is}
          choices={[
            { value: 'direct', label: 'Quick' },
            { value: 'full', label: 'Thorough' },
          ]}
          disabled={off}
          onChange={(is) => {
            if (is !== undefined) onChange({ ...p, is })
          }}
        />
      )}
      {(p.kind === 'output' || p.kind === 'text') && (
        <ChoiceSelect
          id={`${id}-node`}
          label="Agent step"
          value={p.node}
          choices={nodeChoices(nodes, 'agent', p.node)}
          disabled={off}
          onChange={(node) => {
            if (node !== undefined) onChange({ ...p, node })
          }}
        />
      )}
      {p.kind === 'output' && (
        <div className="grid grid-cols-2 gap-2">
          <TextField
            id={`${id}-path`}
            label="Field"
            value={p.path}
            maxLength={200}
            disabled={off}
            onCommit={(path) => {
              if (path !== undefined) onChange({ ...p, path })
            }}
          />
          <TextField
            id={`${id}-equals`}
            label="Equals"
            value={String(p.equals)}
            maxLength={500}
            disabled={off}
            hint="true, false, a number or text"
            onCommit={(t) => {
              if (t !== undefined) onChange({ ...p, equals: parseEquals(t) })
            }}
          />
        </div>
      )}
      {p.kind === 'text' && (
        <TextField
          id={`${id}-contains`}
          label="Contains"
          value={p.contains}
          maxLength={500}
          disabled={off}
          onCommit={(contains) => {
            if (contains !== undefined) onChange({ ...p, contains })
          }}
        />
      )}
      {p.kind === 'not' && (
        <div className="border-l-2 pl-2">
          <PredicateEditor
            id={`${id}-of`}
            label="Condition"
            value={p.of}
            nodes={nodes}
            disabled={off}
            depth={depth + 1}
            onChange={(of) => onChange({ ...p, of })}
          />
        </div>
      )}
      {(p.kind === 'all' || p.kind === 'any') && (
        <div className="flex flex-col gap-2 border-l-2 pl-2">
          {p.of.map((q, i) => (
            <div key={i} className="flex items-start gap-1">
              <div className="min-w-0 flex-1">
                <PredicateEditor
                  id={`${id}-${i}`}
                  label={`Condition ${i + 1}`}
                  value={q}
                  nodes={nodes}
                  disabled={off}
                  depth={depth + 1}
                  onChange={(next) => onChange({ ...p, of: p.of.map((x, j) => (j === i ? next : x)) })}
                />
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove condition ${i + 1}`}
                data-testid={`${id}-${i}-remove`}
                disabled={off || p.of.length <= 1}
                onClick={() => onChange({ ...p, of: p.of.filter((_, j) => j !== i) })}
                className="mt-5 size-7"
              >
                <X aria-hidden />
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            size="sm"
            icon={<Plus aria-hidden />}
            data-testid={`${id}-add`}
            disabled={off || p.of.length >= 20}
            onClick={() =>
              onChange({ ...p, of: [...p.of, { kind: 'findings', op: '==', value: 0, severity: 'must' }] })
            }
            className="self-start"
          >
            Add a condition
          </Button>
        </div>
      )}
    </div>
  )
}
