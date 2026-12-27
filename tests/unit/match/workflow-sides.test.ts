// Match sides that name a workflow: two tries differ when their workflows do, the sides share Clarify and Research only
// on the same workflow, the record keeps each side's workflow, the view says which one its run used, and the
// scoreboard groups the sides and the Lab's attempts by workflow.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { homePaths } from '@core/home.ts'
import { sideView } from '@core/match/service.ts'
import { canShare } from '@core/match/shared.ts'
import { readMatch, writeMatch } from '@core/match/store.ts'
import { sameContestant } from '@shared/match.ts'
import type { MatchRecord } from '@shared/match.ts'
import type { RunSummary } from '@shared/run.ts'
import { NO_WORKFLOW_NAME, scoreWorkflows } from '@shared/scoreboard.ts'
import type { ScoredMatch, WorkflowScoredAttempt } from '@shared/scoreboard.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const MATCH = '20261110T120000Z-ab12'

describe('sides with workflows', () => {
  it('the same builder on two workflows is not two tries', () => {
    expect(sameContestant({ vendor: 'claude' }, { vendor: 'claude' })).toBe(true)
    expect(sameContestant({ vendor: 'claude', workflow: 'a' }, { vendor: 'claude', workflow: 'b' })).toBe(
      false,
    )
    expect(sameContestant({ vendor: 'claude', workflow: 'a' }, { vendor: 'claude', workflow: 'a' })).toBe(
      true,
    )
  })

  it('Clarify and Research are shared only when both sides run the same workflow', () => {
    expect(canShare({ vendor: 'claude' }, { vendor: 'codex' })).toBe(true)
    expect(canShare({ vendor: 'claude' }, { vendor: 'codex' }, 'mine')).toBe(true)
    expect(canShare({ vendor: 'claude', workflow: 'mine' }, { vendor: 'codex' }, 'mine')).toBe(true)
    expect(canShare({ vendor: 'claude', workflow: 'a' }, { vendor: 'claude', workflow: 'b' })).toBe(false)
    expect(canShare({ vendor: 'claude', workflow: 'a' }, { vendor: 'claude' })).toBe(false)
  })

  it('the record keeps each side’s workflow and the one each run used', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dim-match-wf-'))
    dirs.push(home)
    const paths = homePaths(home)
    const rec: MatchRecord = {
      schemaVersion: 1,
      matchId: MATCH,
      kind: 'headToHead',
      folder: 'C:\\work',
      folderKey: 'f'.repeat(16),
      task: 't',
      createdAt: 1,
      start: { tree: 'a'.repeat(40), commit: 'b'.repeat(40) },
      sides: [
        { side: 'a', contestant: { vendor: 'claude', workflow: 'builtin' } },
        { side: 'b', contestant: { vendor: 'claude', workflow: 'plain-close' } },
      ],
      result: {
        at: 2,
        category: 'software',
        sides: [
          { builder: { vendor: 'claude', workflow: 'builtin' }, finished: true },
          { builder: { vendor: 'claude' }, finished: true, workflow: { id: 'plain-close', name: 'Plain' } },
        ],
      },
    }
    await writeMatch(paths, rec)
    expect(await readMatch(paths, MATCH)).toEqual(rec)
  })

  it('a side’s view says which workflow its run used', () => {
    const s = {
      runId: 'r',
      status: 'running',
      progress: { tokens: 1, costUsd: 0, filesChanged: 0 },
      findings: { must: 0, should: 0 },
      workflow: { id: 'plain-close', name: 'Plain', layer: 'user', engine: 'classic', sha256: 'x' },
    } as unknown as RunSummary
    expect(sideView({ side: 'a', contestant: { vendor: 'claude' } }, s).workflowUsed).toEqual({
      id: 'plain-close',
      name: 'Plain',
    })
  })
})

describe('the scoreboard by workflow', () => {
  const match = (over: Partial<ScoredMatch> = {}): ScoredMatch => ({
    matchId: 'm1',
    kind: 'headToHead',
    at: 1,
    category: 'software',
    sides: [
      {
        builder: { vendor: 'claude' },
        finished: true,
        checks: { passed: 2, failed: 0 },
        costUsd: 1,
        buildMs: 10,
      },
      {
        builder: { vendor: 'claude' },
        finished: true,
        checks: { passed: 1, failed: 1 },
        costUsd: 3,
        buildMs: 30,
        workflow: { id: 'plain', name: 'Plain' },
      },
    ],
    ...over,
  })
  const attempt = (over: Partial<WorkflowScoredAttempt> = {}): WorkflowScoredAttempt => ({
    trialId: 't',
    workflow: { id: 'plain', name: 'Plain' },
    finished: true,
    checks: { passed: 1, total: 1 },
    costUsd: 2,
    ms: 20,
    judged: false,
    picked: false,
    ...over,
  })

  it('every side and Lab attempt under its workflow; a pick counts only between two workflows', () => {
    const rows = scoreWorkflows(
      [
        match({ pick: 'b' }),
        match({ matchId: 'm2', sides: [match().sides[0], match().sides[0]], pick: 'a' }),
      ],
      [attempt({ judged: true, picked: true }), attempt({ judged: true })],
    )
    expect(rows.map((r) => [r.workflow, r.name, r.matches, r.attempts, r.judged, r.picked])).toEqual([
      ['plain', 'Plain', 1, 2, 3, 2],
      [null, NO_WORKFLOW_NAME, 2, 0, 1, 0],
    ])
    expect(rows[0]).toMatchObject({
      checksPassed: 3,
      checksTotal: 4,
      typicalCostUsd: 2,
      // Never one median over both: the side's build time, and the Lab runs' time from start to end.
      typicalMs: 30,
      typicalRunMs: 20,
      enough: false,
    })
    expect(rows[1]).toMatchObject({ typicalMs: 10, typicalRunMs: null })
    expect(scoreWorkflows([], [])).toEqual([])
  })

  it('five plays, matches and attempts together, are enough to tell', () => {
    const rows = scoreWorkflows(
      [],
      [1, 2, 3, 4, 5].map(() => attempt()),
    )
    expect(rows[0]?.enough).toBe(true)
  })
})
