// A Flow run on disk: its run.json (a FlowRunDoc: `engine: 'flow'` with the Flow engine's state in `flow`), and what
// boot does with one left unfinished: its recorded processes are swept and it is loaded with a `relaunch`, which
// pauses whatever was running at the node boundary and opens a card (Resume node, Skip node, Stop run).
import type { HomePaths } from '../home.ts'
import { listRunIds, readRunJson } from '../store/run-store.ts'
import { isPlainObject } from '../store/versions.ts'
import type { RecoveredRun } from '../supervisor/recovery.ts'
import type { FlowDoc } from './controller.ts'
import { flowNodeName, instStepKey, isOver } from './machine.ts'
import type { FlowRunState } from './types.ts'

/** Whether a run.json is a Flow run's. */
export function isFlowRunJson(doc: Record<string, unknown>): boolean {
  return doc['engine'] === 'flow' && isPlainObject(doc['flow']) && isPlainObject(doc['scope'])
}

/** A Flow run's run.json, or null (missing, unreadable, or a classic run's). */
export async function readFlowDoc(paths: HomePaths, runId: string): Promise<FlowDoc | null> {
  const r = await readRunJson<FlowDoc>(paths, runId, {
    validate: (doc) =>
      isFlowRunJson(doc) && typeof doc['runId'] === 'string' ? (doc as unknown as FlowDoc) : null,
  }).catch(() => null)
  if (r === null || r.kind !== 'ok') return null
  return { ...r.value, lastSeq: typeof r.value.lastSeq === 'number' ? r.value.lastSeq : 0 }
}

/**
 * What the last process ending interrupted in a run, from its state before and after the relaunch, for the notice at
 * start (RecoveryReport.paused). As for a classic run, nothing for what was paused already (a normal quit's nodes).
 */
export function pausedByRelaunch(before: FlowRunState, after: FlowRunState): RecoveredRun | undefined {
  const insts = Object.values(after.insts).filter(
    (x) => x.status === 'paused' && x.pause === 'interrupted' && before.insts[x.id]?.status !== 'paused',
  )
  if (insts.length === 0) return undefined
  return {
    runId: after.runId,
    displayNo: after.displayNo,
    steps: [...new Set(insts.map((x) => instStepKey(after, x)))],
    nodes: insts.map((x) => flowNodeName(after, x.node)),
  }
}

/**
 * The Flow runs a boot should reopen: their run.json says they did not finish. `ended` hears of those that did, though
 * `over` did not know it (Dim Factory was killed before it wrote the index line).
 */
export async function unfinishedFlowRuns(
  paths: HomePaths,
  /** Runs known to be over (the index says so): not read. */
  over: (runId: string) => boolean = () => false,
  ended: (flow: FlowRunState) => void = () => undefined,
): Promise<FlowDoc[]> {
  const out: FlowDoc[] = []
  for (const id of await listRunIds(paths)) {
    if (over(id)) continue
    const doc = await readFlowDoc(paths, id)
    if (doc === null) continue
    const s = doc.flow as Partial<FlowRunState>
    if (typeof s.status === 'string' && isOver(s.status)) ended(doc.flow)
    else if (typeof s.status === 'string' && s.started === true) out.push(doc)
    else if (s.status === 'queued' && s.lock === 'requested') out.push(doc)
  }
  return out
}
