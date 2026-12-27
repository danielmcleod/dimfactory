// One workflow node on the canvas: a fixed-size card (its kind, name and one line of what it does, the state chip, a
// marker for its problems and, in a run view, its status), an input on the left and one output per way out on the
// right, each named when there is more than one. The card never changes size: every line is cut to fit.
import { Handle, Position } from '@xyflow/react'
import type { NodeProps } from '@xyflow/react'
import {
  Bot,
  Columns3,
  Flag,
  Hand,
  Merge,
  Play,
  Repeat,
  ShieldCheck,
  Split,
  TriangleAlert,
  Trophy,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { handlesOf } from '@shared/workflow.ts'
import type { NodeKind, WorkflowNode } from '@shared/workflow.ts'
import { cn } from '../../lib/cn.ts'
import { Badge } from '../ui/Badge.tsx'
import { IN_HANDLE } from './graph.ts'
import type { FlowNode, NodeRunStatus } from './graph.ts'
import { NODE_HEIGHT, NODE_WIDTH } from './layout.ts'
import { HANDLE_LABEL, JOIN_RULE_LABEL, KIND_LABEL, STATE_LABEL } from './text.ts'

export const KIND_ICON: Readonly<Record<NodeKind, LucideIcon>> = {
  start: Play,
  end: Flag,
  agent: Bot,
  check: ShieldCheck,
  gate: Hand,
  branch: Split,
  join: Merge,
  loop: Repeat,
  bestOf: Trophy,
  split: Columns3,
}

const CHECK_WORD = { verify: 'Verify', 'verify-red': 'Red check', scan: 'Secret scan' } as const
const DEPTH_WORD = { auto: 'Quick or Thorough', direct: 'Always Quick', full: 'Always Thorough' } as const

export const RUN_STATUS_WORD: Readonly<Record<NodeRunStatus, string>> = {
  queued: 'Waiting',
  running: 'Running',
  waiting: 'Needs you',
  done: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Stopped',
}

/** The node's one line: what it runs or decides. */
export function nodeSummary(n: WorkflowNode): string {
  switch (n.kind) {
    case 'start':
      return 'The task and the brief'
    case 'end':
      return 'The run ends'
    case 'agent':
      return `Agent: ${n.agent}`
    case 'check':
      return CHECK_WORD[n.check]
    case 'gate':
      return n.question ?? 'Asks you to go on'
    case 'branch':
      return n.role === 'depth' ? DEPTH_WORD[n.depth ?? 'auto'] : 'By a condition'
    case 'join':
      return `Waits for ${JOIN_RULE_LABEL[n.rule].toLowerCase()}`
    case 'loop':
      return n.maxRounds !== undefined ? `Up to ${n.maxRounds} rounds` : 'Rounds as settings say'
    case 'bestOf':
      return `${n.sides.length} copies, ${n.pick === 'ask' ? 'you pick' : 'the checks pick'}`
    case 'split':
      return `Up to ${n.maxParts} parts, then a merge`
  }
}

function stateOf(n: WorkflowNode): string | null {
  if (n.kind === 'agent' || n.kind === 'check' || n.kind === 'gate') {
    if (n.kind === 'check' && n.role === 'scan') return 'Always'
    return STATE_LABEL[n.state]
  }
  return null
}

export function WorkflowNodeView({ data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const n = data.node
  const Icon = KIND_ICON[n.kind]
  const outs = handlesOf(n)
  const state = stateOf(n)
  const off = 'state' in n && n.state === 'off'
  const problems = data.issues.length
  const warnings = data.warnings?.length ?? 0
  return (
    <div
      data-testid={`workflow-node-${n.id}`}
      data-kind={n.kind}
      data-selected={selected || undefined}
      data-issues={problems > 0 ? problems : undefined}
      data-warnings={warnings > 0 ? warnings : undefined}
      data-status={data.status}
      title={problems + warnings > 0 ? [...data.issues, ...(data.warnings ?? [])].join('\n') : undefined}
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
      className={cn(
        'relative flex flex-col justify-between rounded-md border bg-card px-2.5 py-1.5 text-card-foreground shadow-sm',
        selected && 'ring-2 ring-ring',
        problems > 0 ? 'border-destructive' : warnings > 0 && 'border-warning/60',
        off && 'opacity-60',
      )}
    >
      {n.kind !== 'start' && (
        <Handle type="target" id={IN_HANDLE} position={Position.Left} isConnectable={!data.readOnly} />
      )}
      <div className="flex min-w-0 items-center gap-1.5">
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{data.name}</span>
        {problems > 0 && (
          <span
            role="img"
            aria-label={problems === 1 ? '1 problem' : `${problems} problems`}
            className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-destructive tabular-nums"
          >
            <TriangleAlert aria-hidden className="size-3" />
            {problems}
          </span>
        )}
        {problems === 0 && warnings > 0 && (
          <span
            role="img"
            aria-label={warnings === 1 ? '1 warning' : `${warnings} warnings`}
            className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-warning tabular-nums"
          >
            <TriangleAlert aria-hidden className="size-3" />
            {warnings}
          </span>
        )}
      </div>
      <p className="truncate text-[11px] text-muted-foreground">{nodeSummary(n)}</p>
      <div className="flex min-w-0 items-center gap-1">
        <span className="truncate text-[11px] text-muted-foreground">{KIND_LABEL[n.kind]}</span>
        {state !== null && (
          <Badge variant="outline" className="ml-auto px-1 py-0 text-[10px]">
            {state}
          </Badge>
        )}
        {data.status !== undefined && (
          <Badge
            variant={data.status}
            data-testid={`workflow-node-status-${n.id}`}
            className={cn('px-1 py-0 text-[10px]', state === null && 'ml-auto')}
          >
            {RUN_STATUS_WORD[data.status]}
          </Badge>
        )}
      </div>
      {outs.map((h, i) => {
        const top = `${((i + 1) / (outs.length + 1)) * 100}%`
        const label = HANDLE_LABEL[h] ?? h
        return (
          <Handle
            key={h}
            type="source"
            id={h}
            position={Position.Right}
            isConnectable={!data.readOnly}
            style={{ top }}
            title={label !== '' ? label : undefined}
          >
            {label !== '' && (
              <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[10px] whitespace-nowrap text-muted-foreground">
                {label}
              </span>
            )}
          </Handle>
        )
      })}
    </div>
  )
}
