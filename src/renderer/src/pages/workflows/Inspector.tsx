// The inspector for the selected node: its name and note, then what its kind takes. Agent: the agent (filtered by the
// step's role), on or off, vendor, model, effort, mode, extensions (each "As settings say" until set), the session
// it starts from, its output and, for Fix, what sends a finding to it. Check: which check and on or off (the secret
// scan always runs). Gate: on or off, and a custom gate's question. Branch: Quick or Thorough for the depth branch,
// else its condition. Join: what it waits for. Loop: the most rounds, the stop condition, cost and time caps and
// stopping without progress. Best of: the agent, two or three sides (vendor and model) and how one is picked.
// Read-only (the Built-in) shows the same fields, disabled. Every change hands back the whole node.
import { Plus, X } from 'lucide-react'
import { EXTENSION_LEVELS, EXTENSION_LEVEL_LABEL } from '@shared/extensions.ts'
import type { ExtensionLevel } from '@shared/extensions.ts'
import {
  AGENT_OUTPUTS,
  BEST_OF_PICKS,
  CHECK_KINDS,
  JOIN_RULES,
  LOOP_ROUNDS_MAX,
  SPLIT_ON_CONFLICT,
  SPLIT_PARTS_MAX,
  SPLIT_PART_CHECKS,
  STEP_LABEL,
  WORKFLOW_DESCRIPTION_MAX,
  WORKFLOW_LABEL_MAX,
  isReadonlyRole,
  nodeName,
} from '@shared/workflow.ts'
import type {
  AgentNode,
  AgentRole,
  AgentView,
  BestOfNode,
  NodeMode,
  NodeSession,
  SplitNode,
  WorkflowNode,
} from '@shared/workflow.ts'
import type { ProbeView } from '@shared/vendors.ts'
import { Button } from '../../components/ui/Button.tsx'
import { Switch } from '../../components/ui/Switch.tsx'
import { KIND_ICON } from '../../components/workflow/WorkflowNodeView.tsx'
import {
  JOIN_RULE_LABEL,
  KIND_HINT,
  KIND_LABEL,
  MODE_WORD,
  SPLIT_CHECKS_LABEL,
  SPLIT_CONFLICT_LABEL,
  OUTPUT_LABEL,
  PICK_LABEL,
  ROLE_LABEL,
} from '../../components/workflow/text.ts'
import { effortChoices } from '../dashboard/composer/EffortSelect.tsx'
import { ModelField } from '../dashboard/composer/ModelField.tsx'
import { vendorChoiceText, vendorChoices } from '../dashboard/composer/model.ts'
import { useVendorModels } from '../dashboard/composer/useVendorModels.ts'
import { ChoiceSelect, NumberField, Row, StateField, TextField } from './fields.tsx'
import type { Choice } from './fields.tsx'
import { PredicateEditor } from './PredicateEditor.tsx'

/** What sends a finding to Fix (config FIX_TRIGGERS). */
const FIX_TRIGGER_CHOICES: readonly Choice<NonNullable<AgentNode['fixTrigger']>>[] = [
  { value: 'evidence', label: 'Findings with evidence' },
  { value: 'all', label: 'Every finding' },
]
const DEFAULT_EFFORT = '__default'
const SESSION_AUTO = 'auto'

/** The node with `key` set, or taken out when the value is undefined. */
export function withField<N extends WorkflowNode, K extends keyof N>(
  n: N,
  key: K,
  value: N[K] | undefined,
): N {
  const next = { ...n }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

/** The agents a node may use: a step of the Built-in needs its role; a custom node any role but the re-check. */
export function agentChoices(
  agents: readonly AgentView[],
  role: AgentRole | undefined,
  editingOnly = false,
): Choice<string>[] {
  return agents
    .filter((v) => (role !== undefined ? v.agent.role === role : v.agent.role !== 'recheck'))
    .filter((v) => !editingOnly || !isReadonlyRole(v.agent.role))
    .map((v) => ({
      value: v.agent.id,
      label:
        v.layer === 'builtin'
          ? v.agent.name
          : `${v.agent.name} (${v.layer === 'user' ? 'yours' : 'project'})`,
    }))
}

function sessionValue(s: NodeSession | undefined): string {
  if (s === undefined || s === 'auto') return SESSION_AUTO
  if (s === 'fresh') return 'fresh'
  return 'continue' in s ? `continue:${s.continue}` : `fork:${s.fork}`
}
function sessionOf(v: string | undefined): NodeSession | undefined {
  if (v === undefined || v === SESSION_AUTO) return undefined
  if (v === 'fresh') return 'fresh'
  const [how, id] = v.split(':') as [string, string]
  return how === 'continue' ? { continue: id } : { fork: id }
}

export function VendorModel({
  id,
  vendor,
  model,
  effort,
  probes,
  disabled,
  unset = true,
  modelLabel = 'Model',
  onChange,
}: {
  id: string
  modelLabel?: string
  vendor: string | undefined
  model: string | null | undefined
  effort?: string | null | undefined
  probes: readonly ProbeView[]
  disabled: boolean
  unset?: boolean
  onChange: (v: {
    vendor?: string | undefined
    model?: string | null | undefined
    effort?: string | null | undefined
  }) => void
}): React.JSX.Element {
  const models = useVendorModels(probes)
  const options = vendor !== undefined ? models.options(vendor) : null
  const vendors = vendorChoices(probes, [], vendor ?? '')
    .filter((c) => c.id !== '')
    .map((c) => ({
      value: c.id,
      label: vendorChoiceText(c),
      ...(c.disabled ? { disabled: c.note ?? 'Not available' } : {}),
    }))
  const levels = effortChoices(options, model ?? null, effort ?? null)
  return (
    <>
      <ChoiceSelect
        id={`${id}-vendor`}
        label="Vendor"
        value={vendor}
        choices={vendors}
        unset={unset}
        disabled={disabled}
        // A new vendor's models are its own: the model and effort go back to the settings.
        onChange={(v) => onChange({ vendor: v, model: undefined, effort: undefined })}
      />
      <Row label="Model">
        <ModelField
          pass={id}
          label={modelLabel}
          value={model ?? null}
          options={options}
          noPricing={false}
          disabled={disabled || vendor === undefined}
          placeholder={vendor === undefined ? 'As settings say' : 'CLI default'}
          onWantOptions={() => {
            if (vendor !== undefined) models.want(vendor)
          }}
          onCommit={(m) => onChange({ vendor, model: m ?? undefined, effort })}
        />
      </Row>
      {effort !== undefined || unset ? (
        <ChoiceSelect
          id={`${id}-effort`}
          label="Effort"
          value={effort === null ? DEFAULT_EFFORT : (effort ?? undefined)}
          choices={[
            { value: DEFAULT_EFFORT, label: 'Default effort' },
            ...levels.map((l) => ({ value: l, label: l })),
          ]}
          unset
          disabled={disabled}
          onChange={(e) =>
            onChange({ vendor, model, effort: e === undefined ? undefined : e === DEFAULT_EFFORT ? null : e })
          }
        />
      ) : null}
    </>
  )
}

function AgentFields({
  n,
  nodes,
  agents,
  probes,
  disabled,
  onChange,
}: {
  n: AgentNode
  nodes: readonly WorkflowNode[]
  agents: readonly AgentView[]
  probes: readonly ProbeView[]
  disabled: boolean
  onChange: (n: WorkflowNode) => void
}): React.JSX.Element {
  const agent = agents.find((v) => v.agent.id === n.agent)?.agent
  const role = n.role ?? agent?.role
  const readOnlyRole = role !== undefined && isReadonlyRole(role)
  const choices = agentChoices(agents, n.role)
  const shown = choices.some((c) => c.value === n.agent)
    ? choices
    : [...choices, { value: n.agent, label: n.agent }]
  const others = nodes.filter((o): o is AgentNode => o.kind === 'agent' && o.id !== n.id)
  const sessions: Choice<string>[] = [
    { value: 'fresh', label: 'A fresh session' },
    ...others.map((o) => ({ value: `continue:${o.id}`, label: `Continue ${nodeName(o)}` })),
    ...others.map((o) => ({ value: `fork:${o.id}`, label: `Fork ${nodeName(o)}` })),
  ]
  const modes: Choice<NodeMode>[] = [
    { value: 'readonly', label: MODE_WORD.readonly },
    {
      value: 'autoedit',
      label: MODE_WORD.autoedit,
      ...(readOnlyRole ? { disabled: `${ROLE_LABEL[role]} only reads` } : {}),
    },
  ]
  return (
    <>
      <ChoiceSelect
        id="inspector-agent"
        label="Agent"
        value={n.agent}
        choices={shown}
        disabled={disabled}
        onChange={(v) => {
          if (v !== undefined) onChange({ ...n, agent: v })
        }}
      />
      {agent?.description !== undefined && (
        <p className="-mt-1 text-[11px] text-muted-foreground">{agent.description}</p>
      )}
      <StateField
        id="inspector-state"
        value={n.state}
        disabled={disabled}
        onChange={(state) => onChange({ ...n, state })}
      />
      <VendorModel
        id="inspector"
        vendor={n.vendor}
        model={n.model}
        effort={n.effort}
        probes={probes}
        disabled={disabled}
        onChange={(v) => {
          let next = withField(n, 'vendor', v.vendor)
          next = withField(next, 'model', v.model)
          next = withField(next, 'effort', v.effort)
          onChange(next)
        }}
      />
      <ChoiceSelect
        id="inspector-mode"
        label="Mode"
        value={n.mode}
        choices={modes}
        unset
        disabled={disabled}
        onChange={(m) => onChange(withField(n, 'mode', m))}
      />
      <ChoiceSelect<ExtensionLevel>
        id="inspector-extensions"
        label="Extensions"
        value={n.extensions}
        choices={EXTENSION_LEVELS.map((l) => ({ value: l, label: EXTENSION_LEVEL_LABEL[l] }))}
        unset
        disabled={disabled}
        onChange={(l) => onChange(withField(n, 'extensions', l))}
      />
      <ChoiceSelect
        id="inspector-session"
        label="Session"
        value={sessionValue(n.session) === SESSION_AUTO ? undefined : sessionValue(n.session)}
        choices={sessions}
        unset
        unsetLabel="Dim Factory decides"
        disabled={disabled}
        onChange={(v) => onChange(withField(n, 'session', sessionOf(v)))}
      />
      <ChoiceSelect
        id="inspector-output"
        label="Output"
        value={n.output}
        choices={AGENT_OUTPUTS.map((o) => ({ value: o, label: OUTPUT_LABEL[o] }))}
        disabled={disabled}
        onChange={(o) => {
          if (o !== undefined) onChange({ ...n, output: o })
        }}
      />
      {role === 'fix' && (
        <ChoiceSelect
          id="inspector-fix-trigger"
          label="Sent to Fix"
          value={n.fixTrigger}
          choices={FIX_TRIGGER_CHOICES}
          unset
          disabled={disabled}
          onChange={(t) => onChange(withField(n, 'fixTrigger', t))}
        />
      )}
    </>
  )
}

function BestOfFields({
  n,
  agents,
  probes,
  disabled,
  onChange,
}: {
  n: BestOfNode
  agents: readonly AgentView[]
  probes: readonly ProbeView[]
  disabled: boolean
  onChange: (n: WorkflowNode) => void
}): React.JSX.Element {
  const choices = agentChoices(agents, undefined, true)
  const shown = choices.some((c) => c.value === n.agent)
    ? choices
    : [...choices, { value: n.agent, label: n.agent }]
  return (
    <>
      <ChoiceSelect
        id="inspector-agent"
        label="Agent"
        value={n.agent}
        choices={shown}
        disabled={disabled}
        onChange={(v) => {
          if (v !== undefined) onChange({ ...n, agent: v })
        }}
      />
      {n.sides.map((side, i) => (
        <fieldset
          key={i}
          data-testid={`inspector-side-${i}`}
          className="flex flex-col gap-2 rounded-md border p-2"
        >
          <legend className="px-1 text-xs font-medium">{`Copy ${i + 1}`}</legend>
          <VendorModel
            id={`inspector-side-${i}`}
            modelLabel={`Copy ${i + 1} model`}
            vendor={side.vendor}
            model={side.model}
            probes={probes}
            disabled={disabled}
            unset={false}
            onChange={(v) => {
              const next = {
                vendor: v.vendor ?? side.vendor,
                ...(v.model !== undefined ? { model: v.model } : {}),
              }
              onChange({ ...n, sides: n.sides.map((s, j) => (j === i ? next : s)) })
            }}
          />
          <Button
            variant="ghost"
            size="sm"
            icon={<X aria-hidden />}
            data-testid={`inspector-side-${i}-remove`}
            disabled={disabled || n.sides.length <= 2}
            onClick={() => onChange({ ...n, sides: n.sides.filter((_, j) => j !== i) })}
            className="self-start"
          >
            Remove this copy
          </Button>
        </fieldset>
      ))}
      <Button
        variant="outline"
        size="sm"
        icon={<Plus aria-hidden />}
        data-testid="inspector-side-add"
        disabled={disabled || n.sides.length >= 3}
        onClick={() => onChange({ ...n, sides: [...n.sides, { vendor: 'claude' }] })}
        className="self-start"
      >
        Add a copy
      </Button>
      <ChoiceSelect
        id="inspector-pick"
        label="Pick"
        value={n.pick}
        choices={BEST_OF_PICKS.map((p) => ({ value: p, label: PICK_LABEL[p] }))}
        disabled={disabled}
        onChange={(pick) => {
          if (pick !== undefined) onChange({ ...n, pick })
        }}
      />
    </>
  )
}

/** An agent picker that keeps a value no longer listed (a deleted agent stays visible until changed). */
function withValue(choices: Choice<string>[], value: string | undefined): Choice<string>[] {
  return value === undefined || choices.some((c) => c.value === value)
    ? choices
    : [...choices, { value, label: value }]
}

function SplitFields({
  n,
  agents,
  disabled,
  onChange,
}: {
  n: SplitNode
  agents: readonly AgentView[]
  disabled: boolean
  onChange: (n: WorkflowNode) => void
}): React.JSX.Element {
  const readers = agents
    .filter((v) => v.agent.role !== 'recheck' && isReadonlyRole(v.agent.role))
    .map((v) => ({ value: v.agent.id, label: v.agent.name }))
  const editors = agentChoices(agents, undefined, true)
  return (
    <>
      <ChoiceSelect
        id="inspector-split-planner"
        label="Planner"
        value={n.planner}
        choices={withValue(readers, n.planner)}
        disabled={disabled}
        onChange={(v) => {
          if (v !== undefined) onChange({ ...n, planner: v })
        }}
      />
      <ChoiceSelect
        id="inspector-split-builder"
        label="Builder"
        value={n.builder}
        choices={withValue(editors, n.builder)}
        disabled={disabled}
        onChange={(v) => {
          if (v !== undefined) onChange({ ...n, builder: v })
        }}
      />
      <ChoiceSelect
        id="inspector-split-merger"
        label="Merge agent"
        value={n.merger}
        choices={withValue(editors, n.merger)}
        unset
        disabled={disabled}
        onChange={(v) => onChange(withField(n, 'merger', v))}
      />
      <NumberField
        id="inspector-split-parts"
        label="Most parts"
        value={n.maxParts}
        min={2}
        max={SPLIT_PARTS_MAX}
        disabled={disabled}
        onCommit={(v) => {
          if (v !== undefined) onChange({ ...n, maxParts: v })
        }}
      />
      <NumberField
        id="inspector-split-concurrency"
        label="Parts at once"
        value={n.concurrency}
        min={1}
        max={SPLIT_PARTS_MAX}
        optional
        placeholder="All of them"
        disabled={disabled}
        onCommit={(v) => onChange(withField(n, 'concurrency', v))}
      />
      <ChoiceSelect
        id="inspector-split-checks"
        label="Checks"
        value={n.partChecks}
        choices={SPLIT_PART_CHECKS.map((c) => ({ value: c, label: SPLIT_CHECKS_LABEL[c] }))}
        disabled={disabled}
        onChange={(v) => {
          if (v !== undefined) onChange({ ...n, partChecks: v })
        }}
      />
      <ChoiceSelect
        id="inspector-split-conflict"
        label="Conflicts"
        value={n.onConflict}
        choices={SPLIT_ON_CONFLICT.map((c) => ({ value: c, label: SPLIT_CONFLICT_LABEL[c] }))}
        disabled={disabled}
        onChange={(v) => {
          if (v !== undefined) onChange({ ...n, onConflict: v })
        }}
      />
      <NumberField
        id="inspector-split-cost"
        label="Cost limit (USD)"
        value={n.maxCostUsd}
        min={0.01}
        max={10_000}
        step={0.01}
        optional
        placeholder="None"
        disabled={disabled}
        onCommit={(v) => onChange(withField(n, 'maxCostUsd', v))}
      />
    </>
  )
}

const CHECK_CHOICES = CHECK_KINDS.map((c) => ({
  value: c,
  label: c === 'verify' ? 'Verify' : c === 'verify-red' ? 'Red check (tests must fail first)' : 'Secret scan',
}))

export function NodeInspector({
  node,
  nodes,
  agents,
  probes,
  readOnly,
  issues,
  warnings = [],
  onChange,
}: {
  node: WorkflowNode
  nodes: readonly WorkflowNode[]
  agents: readonly AgentView[]
  probes: readonly ProbeView[]
  readOnly: boolean
  /** The validator's messages about this node. */
  issues: readonly string[]
  /** Order warnings about this node (shown, never blocking). */
  warnings?: readonly string[]
  onChange: (n: WorkflowNode) => void
}): React.JSX.Element {
  const n = node
  const Icon = KIND_ICON[n.kind]
  const role = 'role' in n ? n.role : undefined
  return (
    <div data-testid="node-inspector" data-node={n.id} data-kind={n.kind} className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{nodeName(n)}</h3>
        <span className="shrink-0 text-xs text-muted-foreground">{KIND_LABEL[n.kind]}</span>
      </div>
      <p className="text-xs text-muted-foreground">
        {role !== undefined
          ? `The built-in ${STEP_LABEL[role] ?? role} step (id ${n.id}).`
          : `${KIND_HINT[n.kind]}. Custom node (id ${n.id}): it runs on the Flow engine.`}
      </p>
      {issues.length > 0 && (
        <ul
          data-testid="node-issues"
          className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2"
        >
          {issues.map((m, i) => (
            <li key={i} className="text-xs text-destructive">
              {m}
            </li>
          ))}
        </ul>
      )}
      {warnings.length > 0 && (
        <ul
          data-testid="node-warnings"
          className="flex flex-col gap-1 rounded-md border border-warning/50 p-2"
        >
          {warnings.map((m, i) => (
            <li key={i} className="text-xs text-warning">
              {m}
            </li>
          ))}
        </ul>
      )}
      <TextField
        id="inspector-label"
        label="Name"
        value={n.label}
        placeholder={nodeName({ id: n.id, ...(role !== undefined ? { role } : {}) })}
        optional
        maxLength={WORKFLOW_LABEL_MAX}
        disabled={readOnly}
        onCommit={(label) => onChange(withField(n, 'label', label))}
      />
      {n.kind === 'agent' && (
        <AgentFields
          n={n}
          nodes={nodes}
          agents={agents}
          probes={probes}
          disabled={readOnly}
          onChange={onChange}
        />
      )}
      {n.kind === 'check' && (
        <>
          <ChoiceSelect
            id="inspector-check"
            label="Check"
            value={n.check}
            choices={CHECK_CHOICES}
            disabled={readOnly}
            onChange={(check) => {
              if (check !== undefined) onChange({ ...n, check })
            }}
          />
          <StateField
            id="inspector-state"
            value={n.state}
            disabled={readOnly}
            {...(n.role === 'scan' ? { fixed: 'Always: the secret scan cannot be turned off' } : {})}
            onChange={(state) => onChange({ ...n, state })}
          />
        </>
      )}
      {n.kind === 'gate' && (
        <>
          <StateField
            id="inspector-state"
            label="Asks you"
            value={n.state}
            disabled={readOnly}
            onChange={(state) => onChange({ ...n, state })}
          />
          {n.role === undefined && (
            <TextField
              id="inspector-question"
              label="Question"
              value={n.question}
              optional
              multiline
              maxLength={WORKFLOW_DESCRIPTION_MAX}
              disabled={readOnly}
              onCommit={(q) => onChange(withField(n, 'question', q))}
            />
          )}
        </>
      )}
      {n.kind === 'branch' &&
        (n.role === 'depth' ? (
          <ChoiceSelect
            id="inspector-depth"
            label="Path"
            value={n.depth ?? 'auto'}
            choices={[
              { value: 'auto', label: 'Quick or Thorough, per task' },
              { value: 'direct', label: 'Always Quick' },
              { value: 'full', label: 'Always Thorough' },
            ]}
            disabled={readOnly}
            onChange={(d) => onChange({ ...n, depth: d ?? 'auto' })}
          />
        ) : (
          <PredicateEditor
            id="inspector-when"
            label="Yes when"
            value={n.when ?? { kind: 'always' }}
            nodes={nodes}
            disabled={readOnly}
            onChange={(when) => onChange({ ...n, when })}
          />
        ))}
      {n.kind === 'join' && (
        <ChoiceSelect
          id="inspector-rule"
          label="Waits for"
          value={n.rule}
          choices={JOIN_RULES.map((r) => ({ value: r, label: JOIN_RULE_LABEL[r] }))}
          disabled={readOnly}
          onChange={(rule) => {
            if (rule !== undefined) onChange({ ...n, rule })
          }}
        />
      )}
      {n.kind === 'loop' && (
        <>
          <ChoiceSelect
            id="inspector-rounds"
            label="Most rounds"
            value={n.maxRounds !== undefined ? String(n.maxRounds) : undefined}
            choices={Array.from({ length: LOOP_ROUNDS_MAX }, (_, i) => ({
              value: String(i + 1),
              label: String(i + 1),
            }))}
            unset={n.role === 'fix-loop'}
            disabled={readOnly}
            onChange={(r) => onChange(withField(n, 'maxRounds', r !== undefined ? Number(r) : undefined))}
          />
          <PredicateEditor
            id="inspector-until"
            label="Stops when"
            value={n.until}
            nodes={nodes}
            disabled={readOnly}
            onChange={(until) => onChange({ ...n, until })}
          />
          <div className="grid grid-cols-2 gap-2">
            <NumberField
              id="inspector-max-cost"
              label="Cost cap (US$)"
              value={n.maxCostUsd}
              min={0.01}
              max={10_000}
              step={0.01}
              optional
              placeholder="None"
              disabled={readOnly}
              onCommit={(v) => onChange(withField(n, 'maxCostUsd', v))}
            />
            <NumberField
              id="inspector-max-minutes"
              label="Time cap (minutes)"
              value={n.maxMinutes}
              min={1}
              max={1_440}
              optional
              placeholder="None"
              disabled={readOnly}
              onCommit={(v) => onChange(withField(n, 'maxMinutes', v))}
            />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <Switch
              data-testid="inspector-no-progress"
              aria-label="Stop when a round makes no progress"
              checked={n.stopOnNoProgress}
              disabled={readOnly}
              onCheckedChange={(v) => onChange({ ...n, stopOnNoProgress: v })}
            />
            <span aria-hidden>Stop when a round makes no progress</span>
          </label>
        </>
      )}
      {n.kind === 'bestOf' && (
        <BestOfFields n={n} agents={agents} probes={probes} disabled={readOnly} onChange={onChange} />
      )}
      {n.kind === 'split' && <SplitFields n={n} agents={agents} disabled={readOnly} onChange={onChange} />}
      <TextField
        id="inspector-note"
        label="Note"
        value={n.note}
        optional
        multiline
        maxLength={WORKFLOW_DESCRIPTION_MAX}
        disabled={readOnly}
        onCommit={(note) => onChange(withField(n, 'note', note))}
      />
    </div>
  )
}
