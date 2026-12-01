// A Flow run's nodes as a list (the canvas's keyboard and screen reader twin: each node a button with its status), and
// the chosen node's runs: an agent node's pass (PassCard, its stream and facts), a check's commands, the way a branch
// or loop went, a Best of node's sides. A node that ran more than once (a loop's rounds) lists each run; the latest is
// shown until another is chosen. UI standards: buttons keep their size, nothing here scrolls or moves on its own.
import { useState } from 'react'
import type { FlowInstView, FlowView } from '@shared/flow.ts'
import type { RunSnapshot } from '@shared/run.ts'
import { cn } from '../../../lib/cn.ts'
import { PassCard } from '../PassCard.tsx'
import { StepStatus } from '../StepStatus.tsx'

const VERIFY_WORD: Readonly<Record<string, string>> = {
  queued: 'Waiting',
  running: 'Running',
  pass: 'Passed',
  fail: 'Failed',
  env: 'Could not run',
  'skipped-untrusted': 'Not trusted',
  skipped: 'Skipped',
}

export function FlowNodeList({
  view,
  selected,
  onSelect,
}: {
  view: FlowView
  selected: string | null
  onSelect: (node: string) => void
}): React.JSX.Element {
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Workflow steps" data-testid="flow-node-list">
      {view.nodes
        .filter((n) => n.kind !== 'start' && n.kind !== 'end')
        .map((n) => {
          const latest = view.latest[n.id]
          const inst = latest !== undefined ? view.insts[latest] : undefined
          return (
            <li key={n.id}>
              <button
                type="button"
                data-testid={`flow-step-${n.id}`}
                aria-pressed={selected === n.id}
                onClick={() => onSelect(n.id)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs hover:bg-accent',
                  selected === n.id && 'border-primary bg-accent',
                )}
              >
                <span className="max-w-40 truncate">{n.label}</span>
                {inst !== undefined ? (
                  <StepStatus status={inst.status} reserve />
                ) : (
                  <span className="text-muted-foreground">Not reached</span>
                )}
              </button>
            </li>
          )
        })}
    </ul>
  )
}

function runLabel(inst: FlowInstView, all: number): string {
  return all > 1 ? `Round ${inst.round}` : 'This run'
}

function InstBody({
  runId,
  snap,
  inst,
}: {
  runId: string
  snap: RunSnapshot
  inst: FlowInstView
}): React.JSX.Element {
  const split = inst.sides?.some((s) => s.title !== undefined) === true
  return (
    <div className="flex flex-col gap-2" data-testid={`flow-inst-${inst.inst}`} data-status={inst.status}>
      {inst.view !== undefined && (
        <PassCard
          runId={runId}
          snap={snap}
          view={inst.view}
          frozen
          instance={inst.inst.replace(/[#/]/g, '-')}
        />
      )}
      {inst.verify !== undefined && (
        <ul
          className="flex flex-col gap-1 text-xs"
          aria-label="Checks"
          data-testid={`flow-checks-${inst.inst}`}
        >
          {inst.verify.commands.length === 0 && (
            <li className="text-muted-foreground">No checks are set up.</li>
          )}
          {inst.verify.commands.map((c) => (
            <li key={c.name} className="flex items-center gap-2" data-status={c.status}>
              <span className="font-medium">{c.name}</span>
              <span className="text-muted-foreground">{VERIFY_WORD[c.status] ?? c.status}</span>
              {c.reason !== undefined && <span className="text-muted-foreground">({c.reason})</span>}
            </li>
          ))}
        </ul>
      )}
      {inst.passed !== undefined && (
        <p className="text-xs" data-testid={`flow-verdict-${inst.inst}`}>
          {inst.passed ? 'The checks passed.' : 'The checks did not pass.'}
        </p>
      )}
      {inst.took !== undefined && (
        <p className="text-xs" data-testid={`flow-took-${inst.inst}`}>
          Went: {inst.took}
        </p>
      )}
      {inst.sides !== undefined && (
        <table className="text-xs" data-testid={`flow-sides-${inst.inst}`}>
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="pr-3 font-medium">{split ? 'Part' : 'Side'}</th>
              <th className="pr-3 font-medium">Vendor</th>
              <th className="pr-3 font-medium">Status</th>
              <th className="pr-3 font-medium">Checks</th>
              <th className="font-medium">{split ? 'Merged' : 'Kept'}</th>
            </tr>
          </thead>
          <tbody>
            {inst.sides.map((s, i) => (
              <tr
                key={i}
                data-picked={s.picked === true ? 'true' : undefined}
                data-merged={s.merged === true ? 'true' : undefined}
              >
                <td className="pr-3">{s.title ?? <span className="tabular-nums">{i + 1}</span>}</td>
                <td className="pr-3">
                  {s.vendor}
                  {s.model !== undefined && s.model !== null ? ` ${s.model}` : ''}
                </td>
                <td className="pr-3">
                  <StepStatus status={s.status} />
                </td>
                <td className="pr-3">
                  {s.passed === undefined ? 'Not run' : s.passed ? 'Passed' : 'Failed'}
                </td>
                <td>{s.picked === true ? 'Kept' : s.merged === true ? 'Merged' : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {inst.view === undefined && inst.reason !== undefined && (
        <p className="text-xs text-muted-foreground">{inst.reason}</p>
      )}
    </div>
  )
}

export function FlowNodeDetails({
  runId,
  snap,
  view,
  node,
}: {
  runId: string
  snap: RunSnapshot
  view: FlowView
  node: string
}): React.JSX.Element {
  const insts = Object.values(view.insts).filter((x) => x.node === node)
  const [chosen, setChosen] = useState<string | null>(null)
  const label = view.nodes.find((n) => n.id === node)?.label ?? node
  const shown = insts.find((x) => x.inst === chosen) ?? insts.at(-1)
  return (
    <section
      className="flex flex-col gap-2 rounded-lg border p-3"
      aria-label={label}
      data-testid={`flow-details-${node}`}
    >
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{label}</h3>
        {insts.length > 1 && (
          <div className="flex gap-1" role="group" aria-label="Runs of this step">
            {insts.map((x) => (
              <button
                key={x.inst}
                type="button"
                aria-pressed={shown?.inst === x.inst}
                onClick={() => setChosen(x.inst)}
                data-testid={`flow-run-${x.inst}`}
                className={cn(
                  'inline-flex h-6 items-center rounded border px-2 text-xs hover:bg-accent',
                  shown?.inst === x.inst && 'border-primary bg-accent',
                )}
              >
                {runLabel(x, insts.length)}
              </button>
            ))}
          </div>
        )}
      </header>
      {shown === undefined ? (
        <p className="text-xs text-muted-foreground">This step has not been reached yet.</p>
      ) : (
        <InstBody runId={runId} snap={snap} inst={shown} />
      )}
    </section>
  )
}
