// A Flow run's graph, read only: the workflow's nodes where the workflow placed them, each with its live state (the
// latest instance's status, its loop round), and the connections between them (a branch's or loop's way by name).
// React Flow (@xyflow/react) draws it. UI standards: the canvas is not a scroll region (the wheel scrolls the page, a
// drag pans), it fits the graph once when it mounts and never moves on its own after that, and a node's box keeps its
// size whatever its status (the status label reserves its widest width).
import '@xyflow/react/dist/style.css'
import { Handle, Position, ReactFlow, ReactFlowProvider } from '@xyflow/react'
import type { Edge, Node, NodeProps } from '@xyflow/react'
import { memo, useMemo } from 'react'
import type { FlowNodeView, FlowView } from '@shared/flow.ts'
import type { PassStatus } from '@shared/run.ts'
import { cn } from '../../../lib/cn.ts'
import { StepStatus } from '../StepStatus.tsx'
import { EDGE_STYLE } from '../../workflow/graph.ts'

/** What a node of the canvas carries. */
interface FlowNodeData extends Record<string, unknown> {
  node: FlowNodeView
  status: PassStatus | null
  round: { n: number; of: number } | null
  instances: number
  selected: boolean
}

type FlowCanvasNode = Node<FlowNodeData, 'flow'>

const KIND_WORD: Readonly<Record<string, string>> = {
  start: 'Start',
  end: 'End',
  agent: 'Agent',
  check: 'Check',
  gate: 'Gate',
  branch: 'Branch',
  join: 'Join',
  loop: 'Loop',
  bestOf: 'Best of',
  split: 'Split',
}

const FlowNodeBox = memo(function FlowNodeBox({ data }: NodeProps<FlowCanvasNode>) {
  const { node, status, round, selected } = data
  const small = node.kind === 'start' || node.kind === 'end'
  return (
    <div
      data-testid={`flow-node-${node.id}`}
      data-status={status ?? 'not-reached'}
      data-selected={selected ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-1 rounded-md border bg-card px-2 py-1.5 text-card-foreground shadow-sm',
        small ? 'w-28' : 'w-48',
        selected && 'ring-2 ring-ring',
        status === null && 'opacity-60',
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="flex min-w-0 items-center justify-between gap-1">
        <span className="truncate text-xs font-semibold" title={node.label}>
          {node.label}
        </span>
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {KIND_WORD[node.kind] ?? node.kind}
        </span>
      </div>
      {!small && (
        <div className="flex h-4 min-w-0 items-center justify-between gap-1">
          {status !== null ? (
            <StepStatus status={status} reserve />
          ) : (
            <span className="text-xs text-muted-foreground">Not reached</span>
          )}
          {round !== null && (
            <span
              className="shrink-0 text-[10px] text-muted-foreground tabular-nums"
              data-testid={`flow-round-${node.id}`}
            >
              round {round.n} of {round.of}
            </span>
          )}
        </div>
      )}
      {!small && node.agent !== undefined && (
        <span className="truncate text-[10px] text-muted-foreground" title={node.agent}>
          {node.agent}
        </span>
      )}
      {node.handles.map((h, i) => (
        <Handle
          key={h}
          id={h}
          type="source"
          position={Position.Right}
          isConnectable={false}
          style={
            node.handles.length > 1 ? { top: `${((i + 1) / (node.handles.length + 1)) * 100}%` } : undefined
          }
        />
      ))}
    </div>
  )
})

const NODE_TYPES = { flow: FlowNodeBox }

export interface FlowCanvasProps {
  view: FlowView
  selected: string | null
  onSelect: (node: string) => void
}

/** The graph's nodes with their live state (the latest instance of each). */
export function canvasNodes(view: FlowView, selected: string | null): FlowCanvasNode[] {
  return view.nodes.map((n) => {
    const latest = view.latest[n.id]
    const inst = latest !== undefined ? view.insts[latest] : undefined
    const instances = Object.values(view.insts).filter((x) => x.node === n.id).length
    const loop = n.kind === 'loop' ? view.loops[n.id] : undefined
    const round =
      loop !== undefined && loop.round > 0
        ? { n: loop.round, of: loop.max }
        : inst?.view?.round !== undefined
          ? inst.view.round
          : null
    return {
      id: n.id,
      type: 'flow',
      position: n.position,
      data: { node: n, status: inst?.status ?? null, round, instances, selected: selected === n.id },
      draggable: false,
      connectable: false,
    }
  })
}

export function canvasEdges(view: FlowView): Edge[] {
  return view.edges.map((e) => {
    const handle = e.fromHandle ?? 'out'
    return {
      id: e.id,
      ...EDGE_STYLE,
      source: e.from,
      target: e.to,
      sourceHandle: handle,
      ...(handle !== 'out' ? { label: handle } : {}),
      focusable: false,
    }
  })
}

export function FlowCanvas({ view, selected, onSelect }: FlowCanvasProps): React.JSX.Element {
  const nodes = useMemo(() => canvasNodes(view, selected), [view, selected])
  const edges = useMemo(() => canvasEdges(view), [view])
  return (
    <div
      data-testid="flow-canvas"
      className="h-[22rem] w-full overflow-hidden rounded-lg border bg-background"
      aria-label={`The ${view.workflow.name} workflow`}
      role="group"
    >
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          edgesFocusable={false}
          zoomOnScroll={false}
          zoomOnDoubleClick={false}
          panOnScroll={false}
          preventScrolling={false}
          fitView
          minZoom={0.2}
          onNodeClick={(_, n) => onSelect(n.id)}
        />
      </ReactFlowProvider>
    </div>
  )
}
