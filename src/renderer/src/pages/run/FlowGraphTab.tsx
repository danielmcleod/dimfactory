// A Flow run's main tab: the workflow's graph with each node's live state (a read-only canvas), the nodes as a list of
// buttons (the same choice by keyboard), the chosen node's runs, and the run's open cards (a gate, a node that failed,
// a relaunch's pause, a Best of choice) after them, so a card arriving never moves what is above it. Nothing is chosen
// at first: the view never jumps to a node on its own.
import { useState } from 'react'
import type { RunSnapshot } from '@shared/run.ts'
import { CardView } from '../../components/cards/CardView.tsx'
import { FlowCanvas } from '../../components/run/flow/FlowCanvas.tsx'
import { FlowNodeDetails, FlowNodeList } from '../../components/run/flow/FlowNodeDetails.tsx'

export function FlowGraphTab({ snap }: { snap: RunSnapshot }): React.JSX.Element | null {
  const view = snap.flow
  const [selected, setSelected] = useState<string | null>(null)
  if (view === undefined) return null
  const runId = snap.summary.runId
  return (
    <div className="flex flex-col gap-3" data-testid="flow-graph-tab">
      <FlowCanvas view={view} selected={selected} onSelect={setSelected} />
      <FlowNodeList view={view} selected={selected} onSelect={setSelected} />
      {selected !== null && (
        <FlowNodeDetails key={selected} runId={runId} snap={snap} view={view} node={selected} />
      )}
      {snap.cards.map((c) => (
        <CardView key={c.id} runId={runId} card={c} folder={snap.summary.folder} />
      ))}
    </div>
  )
}
