// The Flow engine end to end, with the fake Claude (workflows-helpers.ts flowScenario: one script per permission mode
// answers each node by the marker its agent's prompt starts with). The workflows and their custom agents are seeded
// into the isolated home before launch (tests/integration/flow/flow-scenario.ts writes them as core reads them).
//  9. A Flow workflow of two custom agents: Writer (edits files) and Summarizer, whose prompt reads Writer's answer
//     through {{output.writer}}. Picked in the composer, it runs: the Run view's first tab is the Graph, each node's
//     state moves from Running to Done there, the Summarizer's prompt carries Writer's answer, and the run completes;
//     the Run header says "Workflow: <name> (Flow)".
// 10. A node that fails twice (its spawn exits 3 both times: the engine's one automatic retry, then the card) opens the
//     nodeFailed card on the Graph tab. Skip node: the node reads Skipped, the run goes on to the next node and
//     completes.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { workflowOf, writeAgent, writeWorkflowFile } from '../integration/flow/flow-scenario.ts'
import { fakeProcs } from './attention-helpers.ts'
import { expect, test } from './harness.ts'
import { EM_DASH, flowScenario, nodePrompt, runWithWorkflow } from './workflows-helpers.ts'

const NOTES = { id: 'notes-flow', name: 'Notes flow' } as const
const FLAKY = { id: 'flaky-flow', name: 'Flaky flow' } as const
const FAILURE = 'zork: the frobnicator is out of phase'

/** Writer (an editing custom agent) and Summarizer (a read-only one that reads Writer's answer). */
function seedNotesFlow(home: string): void {
  writeAgent(home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
  writeAgent(
    home,
    { id: 'summarizer', name: 'Summarizer', role: 'review' },
    'MARK-SUMMARIZER\n\nThe writer said:\n{{output.writer}}\n\n<diff>\n{{diff}}\n</diff>\n',
  )
  writeWorkflowFile(home, {
    ...workflowOf(
      NOTES.id,
      [
        { id: 'start', kind: 'start' },
        { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
        { id: 'summarizer', kind: 'agent', agent: 'summarizer', state: 'auto', output: 'none' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'writer'],
        ['writer', 'summarizer'],
        ['summarizer', 'end'],
      ],
    ),
    name: NOTES.name,
  })
}

/** The Graph tab of the open run: the first tab of a Flow run. */
async function graphTab(page: Page): Promise<void> {
  const tab = page.getByTestId('run-tab-flow')
  await expect(tab).toHaveText('Graph')
  await tab.click()
  await expect(page.getByTestId('flow-graph-tab')).toBeVisible()
  await expect(page.getByTestId('flow-canvas')).toBeVisible()
}

test('a Flow workflow whose agent reads another node’s answer runs on the Graph tab to completion', async ({
  e2e,
}) => {
  test.setTimeout(240_000)
  seedNotesFlow(e2e.home)
  const page = await e2e.start({
    editScenario: await flowScenario({
      edit: [
        {
          when: 'MARK-WRITER',
          // Long enough for the Graph tab to show Writer running.
          sleepMs: 4_000,
          write: { path: 'notes.txt', content: 'hello\n' },
          text: 'WROTE-NOTES-42',
        },
      ],
      read: [{ when: 'MARK-SUMMARIZER', text: 'SUMMARY-OK' }],
    }),
  })

  // ---- the composer: the workflow says it is a Flow one ----
  const run = await runWithWorkflow(e2e, page, 'write a notes file', NOTES)
  await expect(page.getByTestId('run-workflow')).toHaveText(`Workflow: ${NOTES.name} (Flow)`)
  await expect(page.getByTestId('run-workflow')).toHaveAttribute('data-engine', 'flow')

  // ---- the Graph tab: Writer runs, then is done; then Summarizer ----
  await graphTab(page)
  const writer = page.getByTestId('flow-node-writer')
  const summarizer = page.getByTestId('flow-node-summarizer')
  await expect(writer).toHaveAttribute('data-status', 'running', { timeout: 60_000 })
  await expect(summarizer).toHaveAttribute('data-status', 'not-reached')
  await expect(writer).toHaveAttribute('data-status', 'done', { timeout: 90_000 })
  await expect(summarizer).toHaveAttribute('data-status', 'done', { timeout: 90_000 })
  // The steps as buttons: one opens its node's runs.
  await page.getByTestId('flow-step-summarizer').click()
  await expect(page.getByTestId('flow-step-summarizer')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('flow-details-summarizer')).toBeVisible()
  await expect(page.getByTestId('flow-inst-summarizer#1')).toHaveAttribute('data-status', 'done')

  const ended = await e2e.waitForEnd(run.runId)
  expect(ended.status, e2e.describeRun(ended)).toBe('completed')
  expect(ended.workflow).toMatchObject({ id: NOTES.id, engine: 'flow' })
  const snap = await e2e.snapshot(run.runId)
  expect(snap.flow?.engine).toBe('flow')
  expect(snap.flow?.insts['writer#1']?.status).toBe('done')
  expect(snap.flow?.insts['summarizer#1']?.status).toBe('done')
  // The Summarizer was told what Writer answered ({{output.writer}}) and what it changed ({{diff}}).
  const prompt = nodePrompt(e2e.home, run.runId, 'summarizer')
  expect(prompt).not.toBeNull()
  expect(prompt).toContain('WROTE-NOTES-42')
  expect(prompt).toContain('notes.txt')
  expect(readFileSync(join(e2e.sandbox, 'notes.txt'), 'utf8')).toBe('hello\n')
  // A Flow run's steps are its graph's nodes: no classic timeline.
  await expect(page.getByTestId('timeline-node-implement')).toHaveCount(0)
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
})

test('a node that fails twice opens the nodeFailed card; Skip node lets the run go on', async ({ e2e }) => {
  test.setTimeout(240_000)
  writeAgent(
    e2e.home,
    { id: 'scout', name: 'Scout', role: 'review' },
    'MARK-SCOUT\n\n{{task}}\n\n<diff>\n{{diff}}\n</diff>\n',
  )
  writeAgent(e2e.home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
  writeWorkflowFile(e2e.home, {
    ...workflowOf(
      FLAKY.id,
      [
        { id: 'start', kind: 'start' },
        { id: 'scout', kind: 'agent', agent: 'scout', state: 'auto', output: 'none' },
        { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'scout'],
        ['scout', 'writer'],
        ['writer', 'end'],
      ],
    ),
    name: FLAKY.name,
  })
  const page = await e2e.start({
    editScenario: await flowScenario({
      read: [{ when: 'MARK-SCOUT', fail: FAILURE }],
      edit: [{ when: 'MARK-WRITER', write: { path: 'notes.txt', content: 'hi\n' }, text: 'WROTE' }],
    }),
  })
  const run = await runWithWorkflow(e2e, page, 'write a notes file', FLAKY)
  await graphTab(page)

  // ---- Scout fails, is retried once, fails again: the card ----
  const card = page.getByTestId('card-nodeFailed')
  await expect(card).toBeVisible({ timeout: 90_000 })
  await expect(card).toContainText('Scout failed')
  await expect(card.getByTestId('card-choice-retry')).toBeVisible()
  await expect(card.getByTestId('card-choice-stop')).toBeVisible()
  await expect(page.getByTestId('flow-node-scout')).toHaveAttribute('data-status', 'failed')
  await expect(page.getByTestId('flow-node-writer')).toHaveAttribute('data-status', 'not-reached')
  const scouts = fakeProcs(e2e).filter((p) => p.stdin.some((l) => l.includes('MARK-SCOUT')))
  expect(scouts).toHaveLength(2)
  expect((await e2e.snapshot(run.runId)).summary.status).not.toBe('completed')

  // ---- Skip node: the run goes on ----
  await card.getByTestId('card-choice-skip').click()
  await expect(card).toBeHidden({ timeout: 30_000 })
  await expect(page.getByTestId('flow-node-scout')).toHaveAttribute('data-status', 'skipped')
  await expect(page.getByTestId('flow-node-writer')).toHaveAttribute('data-status', 'done', {
    timeout: 90_000,
  })
  const ended = await e2e.waitForEnd(run.runId)
  expect(ended.status, e2e.describeRun(ended)).toBe('completed')
  const snap = await e2e.snapshot(run.runId)
  expect(snap.flow?.insts['scout#1']?.status).toBe('skipped')
  expect(snap.flow?.insts['writer#1']?.status).toBe('done')
  expect(existsSync(join(e2e.sandbox, 'notes.txt'))).toBe(true)
  // Skipping never ran Scout a third time.
  expect(fakeProcs(e2e).filter((p) => p.stdin.some((l) => l.includes('MARK-SCOUT')))).toHaveLength(2)
})
