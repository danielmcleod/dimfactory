// The trial records: `<home>/lab/<trialId>/trial.json`, one per trial, written atomically. A record that cannot be read
// (damaged, or written by a later build) is left alone and reads as absent.
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { RunOverridesZ } from '../../shared/config-schema.ts'
import { RUN_ID_PATTERN } from '../../shared/ids.ts'
import { ATTEMPT_STATUSES, TRIAL_STATES, TRIAL_STOP_REASONS } from '../../shared/lab.ts'
import type { TrialRecord } from '../../shared/lab.ts'
import { WORKFLOW_ENGINES, WORKFLOW_ID_PATTERN } from '../../shared/workflow.ts'
import { assertSafeSegment } from '../home.ts'
import type { HomePaths } from '../home.ts'
import { readJsonFile, writeJsonAtomic } from '../store/atomic.ts'

const IdZ = z.string().regex(RUN_ID_PATTERN)
const ShaZ = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
const WorkflowIdZ = z.string().regex(WORKFLOW_ID_PATTERN)
const UsdZ = z.number().nonnegative().nullable()

const TaskZ = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('prompt'),
    folder: z.string().min(1),
    task: z.string().min(1),
    title: z.string(),
    recipe: z.string().min(1).max(64).optional(),
  }),
  z.object({
    kind: z.literal('replay'),
    folder: z.string().min(1),
    task: z.string().min(1),
    title: z.string(),
    runId: IdZ,
    displayNo: z.number().int().nonnegative(),
  }),
])

const ScoreZ = z.object({
  finished: z.boolean(),
  outcome: z.string().max(64).optional(),
  checks: z.object({
    passed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    verify: z.object({ passed: z.number().int(), failed: z.number().int() }).optional(),
    pageLoad: z.boolean().optional(),
    acceptance: z.object({ met: z.number().int(), total: z.number().int() }).optional(),
  }),
  openFindings: z.number().int().nonnegative().nullable(),
  wrongFindings: z.number().int().nonnegative().nullable(),
  costUsd: UsdZ,
  wallMs: z.number().nonnegative().nullable(),
  closing: z.string().max(10_000).optional(),
})

const AttemptZ = z.object({
  id: z.string().regex(/^a\d{1,4}$/),
  workflow: WorkflowIdZ,
  task: z.number().int().nonnegative(),
  repeat: z.number().int().positive(),
  round: z.number().int().nonnegative(),
  status: z.enum(ATTEMPT_STATUSES),
  queueTaskId: z.string().min(1).max(64).optional(),
  runId: IdZ.optional(),
  displayNo: z.number().int().nonnegative().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  reason: z.string().max(4000).optional(),
  cut: z.literal(true).optional(),
  score: ScoreZ.optional(),
})

const EstimateZ = z.object({
  attempts: z.number().int().nonnegative(),
  rounds: z.number().int().nonnegative(),
  perTask: z.array(z.object({ costUsd: UsdZ, ms: z.number().nonnegative().nullable() })),
  totalUsd: UsdZ,
  totalMs: z.number().nonnegative().nullable(),
  roundsInBudget: z.number().int().nonnegative().nullable(),
  notes: z.array(z.string()),
})

const TrialZ = z.object({
  schemaVersion: z.literal(1),
  trialId: IdZ,
  name: z.string().max(200),
  createdAt: z.number(),
  state: z.enum(TRIAL_STATES),
  stop: z
    .object({ reason: z.enum(TRIAL_STOP_REASONS), text: z.string().max(4000), at: z.number() })
    .optional(),
  endedAt: z.number().optional(),
  workflows: z.array(
    z.object({ id: WorkflowIdZ, name: z.string().min(1).max(200), engine: z.enum(WORKFLOW_ENGINES) }),
  ),
  tasks: z.array(TaskZ),
  repeats: z.number().int().positive(),
  budget: z.object({ maxCostUsd: UsdZ, maxMinutes: z.number().positive().nullable() }),
  overrides: RunOverridesZ.optional(),
  starts: z.array(
    z.object({ tree: ShaZ, commit: ShaZ, folderKey: z.string().min(1).max(64), ref: IdZ.optional() }),
  ),
  estimate: EstimateZ,
  attempts: z.array(AttemptZ),
  picks: z.array(
    z.object({
      task: z.number().int().nonnegative(),
      repeat: z.number().int().positive(),
      attemptId: z.string().nullable(),
      at: z.number(),
    }),
  ),
  cleanedAt: z.number().optional(),
})

/** `<home>/lab` */
export function labDir(paths: HomePaths): string {
  return join(paths.home, 'lab')
}

/** `<home>/lab/<trialId>` */
export function trialDir(paths: HomePaths, trialId: string): string {
  return join(labDir(paths), assertSafeSegment(trialId, 'trial id'))
}

export function trialFile(paths: HomePaths, trialId: string): string {
  return join(trialDir(paths, trialId), 'trial.json')
}

export async function writeTrial(paths: HomePaths, rec: TrialRecord): Promise<void> {
  await mkdir(trialDir(paths, rec.trialId), { recursive: true })
  await writeJsonAtomic(trialFile(paths, rec.trialId), rec)
}

/** The record, or null when there is none or it cannot be read as one. */
export async function readTrial(paths: HomePaths, trialId: string): Promise<TrialRecord | null> {
  if (!RUN_ID_PATTERN.test(trialId)) return null
  const r = await readJsonFile(trialFile(paths, trialId))
  if (r.kind !== 'ok') return null
  const parsed = TrialZ.safeParse(r.value)
  if (!parsed.success || parsed.data.trialId !== trialId) return null
  // The schema mirrors the record; keys it does not know were stripped, and optional keys stay absent.
  return parsed.data as TrialRecord
}

/** Every trial id with a folder under `<home>/lab`, newest first (ids start with their creation time). */
export async function listTrialIds(paths: HomePaths): Promise<string[]> {
  const names = await readdir(labDir(paths)).catch(() => [] as string[])
  return names
    .filter((n) => RUN_ID_PATTERN.test(n))
    .sort()
    .reverse()
}

export async function removeTrial(paths: HomePaths, trialId: string): Promise<void> {
  await rm(trialDir(paths, trialId), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
