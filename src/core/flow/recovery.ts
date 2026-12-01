// A Flow run on disk: its run.json (a FlowRunDoc: `engine: 'flow'` with the Flow engine's state in `flow`), and what
// boot does with one left unfinished: its recorded processes are swept and it is loaded with a `relaunch`, which
// pauses whatever was running at the node boundary and opens a card (Resume node, Skip node, Stop run).
import type { HomePaths } from '../home.ts'
import { listRunIds, readRunJson } from '../store/run-store.ts'
import { isPlainObject } from '../store/versions.ts'
import type { FlowDoc } from './controller.ts'
import { isOver } from './machine.ts'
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

/** The Flow runs a boot should reopen: their run.json says they did not finish. */
export async function unfinishedFlowRuns(
  paths: HomePaths,
  /** Runs known to be over (the index says so): not read. */
  over: (runId: string) => boolean = () => false,
): Promise<FlowDoc[]> {
  const out: FlowDoc[] = []
  for (const id of await listRunIds(paths)) {
    if (over(id)) continue
    const doc = await readFlowDoc(paths, id)
    if (doc === null) continue
    const s = doc.flow as Partial<FlowRunState>
    if (typeof s.status === 'string' && !isOver(s.status) && s.started === true) out.push(doc)
    else if (s.status === 'queued' && s.lock === 'requested') out.push(doc)
  }
  return out
}
