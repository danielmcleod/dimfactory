// The workflow graph on a React Flow canvas (MIT; its attribution stays). Reusable: the editor passes onChange and
// edits (move, connect, delete with Delete or Backspace); a run view passes `readOnly` and a status per node. The
// canvas pans and zooms inside its own fixed box (it is not a scroll region: the page never scrolls under it), and it
// fits the graph once, when it is first shown; after that only the user moves the view (nothing moves on its own).
// The workflow is the source of truth: the canvas keeps only what React Flow measures and a drag in progress, and
// hands every finished edit back as a new workflow.
import { Background, Controls, ReactFlow, applyNodeChanges } from '@xyflow/react'
import type { Connection, EdgeChange, NodeChange, NodeTypes, ReactFlowInstance } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Workflow, WorkflowIssue } from '@shared/workflow.ts'
import { cn } from '../../lib/cn.ts'
import { connect, connectionProblem, moveNodes, remove, toFlowEdges, toFlowNodes } from './graph.ts'
import type { FlowEdge, FlowNode, NodeRunStatus } from './graph.ts'
import { WorkflowNodeView } from './WorkflowNodeView.tsx'

const NODE_TYPES: NodeTypes = { workflow: WorkflowNodeView }

export interface WorkflowCanvasProps {
  workflow: Workflow
  /** The validator's issues: shown on their nodes and connections. */
  issues?: readonly WorkflowIssue[]
  /** Steps in an unusual order: shown on their nodes, never blocking. */
  warnings?: readonly WorkflowIssue[]
  /** A run view: each node's state in the run. */
  statuses?: Readonly<Record<string, NodeRunStatus>>
  /** No edits (the Built-in, a run view): nodes can still be selected to read them. */
  readOnly?: boolean
  selectedNode?: string | null
  onSelectNode?: (id: string | null) => void
  /** A finished edit: the workflow as it is now. */
  onChange?: (next: Workflow) => void
  className?: string
  /** The canvas's accessible name. */
  label?: string
}

const FIT_VIEW = { padding: 0.06, maxZoom: 1 } as const

export function WorkflowCanvas({
  workflow,
  issues,
  warnings,
  statuses,
  readOnly = false,
  selectedNode = null,
  onSelectNode,
  onChange,
  className,
  label = 'Workflow graph',
}: WorkflowCanvasProps): React.JSX.Element {
  const editable = !readOnly && onChange !== undefined
  const options = useMemo(
    () => ({
      ...(issues !== undefined ? { issues } : {}),
      ...(warnings !== undefined ? { warnings } : {}),
      ...(statuses !== undefined ? { statuses } : {}),
      readOnly: !editable,
      selectedNode,
    }),
    [issues, warnings, statuses, editable, selectedNode],
  )
  const [nodes, setNodes] = useState<FlowNode[]>(() => toFlowNodes(workflow, options))
  const [selectedEdges, setSelectedEdges] = useState<ReadonlySet<string>>(() => new Set())

  // The first fit can land before the canvas has its final size (the page lays out around it), cutting the graph off.
  // Until the person pans or zooms, a change of the canvas's size fits the whole graph again.
  const box = useRef<HTMLDivElement>(null)
  const flow = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null)
  const moved = useRef(false)
  useEffect(() => {
    const el = box.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (!moved.current) void flow.current?.fitView(FIT_VIEW)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // The workflow changed (an edit, a save, another workflow): draw it again, keeping what React Flow measured.
  useEffect(() => {
    setNodes((prev) => {
      const measured = new Map(prev.map((n) => [n.id, n.measured]))
      return toFlowNodes(workflow, options).map((n) => {
        const m = measured.get(n.id)
        return m !== undefined ? { ...n, measured: m } : n
      })
    })
  }, [workflow, options])

  const edges = useMemo<FlowEdge[]>(
    () => toFlowEdges(workflow, { ...options, selectedEdges }),
    [workflow, options, selectedEdges],
  )

  const onNodesChange = useCallback((changes: NodeChange<FlowNode>[]) => {
    // Selection is the page's (selectedNode); removal comes back through onDelete as a workflow edit.
    const kept = changes.filter((c) => c.type !== 'select' && c.type !== 'remove')
    if (kept.length > 0) setNodes((ns) => applyNodeChanges(kept, ns))
  }, [])

  const onEdgesChange = useCallback((changes: EdgeChange<FlowEdge>[]) => {
    const selects = changes.filter((c) => c.type === 'select')
    if (selects.length === 0) return
    setSelectedEdges((cur) => {
      const next = new Set(cur)
      for (const c of selects) {
        if (c.selected) next.add(c.id)
        else next.delete(c.id)
      }
      return next
    })
  }, [])

  const isValidConnection = useCallback(
    (c: FlowEdge | Connection) =>
      connectionProblem(workflow, {
        source: c.source,
        sourceHandle: c.sourceHandle ?? null,
        target: c.target,
      }) === null,
    [workflow],
  )

  return (
    <div
      ref={box}
      data-testid="workflow-canvas"
      data-readonly={!editable || undefined}
      role="group"
      aria-label={label}
      className={cn(
        'workflow-canvas relative min-h-0 overflow-hidden rounded-md border bg-background',
        className,
      )}
    >
      <ReactFlow<FlowNode, FlowEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={(_e, n) => onSelectNode?.(n.id)}
        onPaneClick={() => {
          onSelectNode?.(null)
          setSelectedEdges(new Set())
        }}
        onEdgeClick={() => onSelectNode?.(null)}
        onConnect={(c) => {
          if (editable) onChange?.(connect(workflow, c))
        }}
        isValidConnection={isValidConnection}
        onNodeDragStop={(_e, _n, dragged) => {
          if (editable) onChange?.(moveNodes(workflow, new Map(dragged.map((d) => [d.id, d.position]))))
        }}
        onDelete={({ nodes: gone, edges: cut }) => {
          if (!editable) return
          onChange?.(remove(workflow, { nodes: gone.map((n) => n.id), edges: cut.map((e) => e.id) }))
          if (gone.some((n) => n.id === selectedNode)) onSelectNode?.(null)
          setSelectedEdges(new Set())
        }}
        deleteKeyCode={editable ? ['Delete', 'Backspace'] : null}
        nodesDraggable={editable}
        nodesConnectable={editable}
        elementsSelectable
        selectionOnDrag={false}
        multiSelectionKeyCode={null}
        onInit={(instance) => {
          flow.current = instance
        }}
        // A move the person makes (it has an event; a fit does not) keeps their view from then on.
        onMoveStart={(event) => {
          if (event !== null) moved.current = true
        }}
        fitView
        fitViewOptions={FIT_VIEW}
        minZoom={0.2}
        maxZoom={1.5}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}
