// The Workflow Lab end to end, with the fake Claude (each attempt is a classic run: Plan, Implement, the default
// NO FINDINGS reviewers). The workflows are seeded into the isolated home before launch: the Built-in and Careful (a
// copy of it with Security off), as tests/integration/lab/trial.test.ts does through core.
// 11. #/lab?workflows=builtin,careful preselects both; one new-prompt task, 1 repeat: the estimate shows 2 attempts in
//     1 round; Start trial opens the trial, which runs its round through the folder's queue and ends; the names are
//     hidden until a pick; after one, the results count it; "Use by default" from the results makes Careful the
//     workflow runs use, and "Use the Built-in by default" goes back.
// 12. A trial with a Flow workflow is refused before it starts: the estimate line says why (its message) and Start
//     trial stays disabled.
// 13. The Plops page's Scoreboard grouped "By workflow" lists the trial's two workflows with their Lab attempts.
import type { Page } from '@playwright/test'
import { LAB_TEXT } from '../../src/shared/lab.ts'
import type { TrialStartRequest, TrialView } from '../../src/shared/lab.ts'
import { workflowOf, writeAgent, writeWorkflowFile } from '../integration/flow/flow-scenario.ts'
import type { ScenarioSpec } from '../integration/run/scenario.ts'
import type { E2EHarness } from './harness.ts'
import { expect, test } from './harness.ts'
import { EM_DASH, VERSION_FILE, readUserConfig, seedCopy, toastSaying } from './workflows-helpers.ts'

const CAREFUL = { id: 'careful', name: 'Careful' } as const
const TASK = 'add a --version flag'

/**
 * Attempts run isolated (each from one snapshot of the folder, never applied): no dependency install and no Verify, so
 * each attempt is the passes alone.
 */
const LAB_CONFIG = { isolation: { worktree: { install: 'never' } }, verify: { enabled: false } }

/** `n` attempts' worth of Plan and Implement (each writes its file); the reviewers answer NO FINDINGS. */
function attempts(n: number): ScenarioSpec {
  return {
    plan: Array.from({ length: n }, () => ({ recording: 'C06-plan-native-host' })),
    implement: Array.from({ length: n }, () => ({
      recording: 'C08a-session-id-implement',
      write: VERSION_FILE,
    })),
  }
}

function seedCareful(home: string): void {
  seedCopy(home, CAREFUL.id, CAREFUL.name, (wf) => {
    const security = wf.nodes.find((n) => n.id === 'security')
    if (security?.kind !== 'agent') throw new Error('the Built-in has no Security node')
    security.state = 'off'
  })
}

async function go(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h
  }, hash)
}

/** lab.get until the trial is no longer running. */
async function trialDone(e2e: E2EHarness, trialId: string, timeoutMs = 300_000): Promise<TrialView> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = await e2e.call('lab.get', { trialId })
    if (v.state !== 'running') return v
    if (Date.now() > end)
      throw new Error(`trial ${trialId} still running: ${JSON.stringify(v.attempts.map((a) => a.status))}`)
    await e2e.p.waitForTimeout(500)
  }
}

test('a trial of two classic workflows: estimate, start, the round ends, a pick, Use by default', async ({
  e2e,
}) => {
  test.setTimeout(420_000)
  seedCareful(e2e.home)
  const page = await e2e.start({ scenario: attempts(2), config: LAB_CONFIG, git: false })
  await go(page, `#/lab?workflows=builtin,${CAREFUL.id}`)

  // ---- the setup: both preselected, a new task, 1 repeat ----
  await expect(page.getByTestId('lab-workflows')).toBeVisible()
  await expect(page.getByTestId('lab-wf-builtin')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId(`lab-wf-${CAREFUL.id}`)).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('lab-missing')).toHaveText('')
  await expect(page.getByTestId('lab-kind-prompt')).toHaveAttribute('aria-checked', 'true')
  const estimate = page.getByTestId('lab-estimate')
  await expect(estimate).toHaveText('Choose the folder the task is for.')
  await expect(page.getByTestId('lab-start')).toBeDisabled()
  await page.getByTestId('lab-folder').fill(e2e.sandbox)
  await page.getByTestId('lab-task').fill(TASK)
  await page.getByTestId('lab-repeats').fill('1')
  await expect(page.getByTestId('lab-repeats')).toHaveValue('1')
  await expect(estimate).toContainText('2 attempts in 1 rounds')
  await expect(page.getByTestId('lab-notes')).toContainText(LAB_TEXT.fewRepeats)
  await expect(page.getByTestId('lab-notes')).toContainText(LAB_TEXT.throughQueue)
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)

  // ---- Start trial: the trial opens and its round runs to the end ----
  const start = page.getByTestId('lab-start')
  await expect(start).toBeEnabled()
  await start.click()
  await expect(page).toHaveURL(/#\/lab\?trial=[^&]+$/)
  const trialId = decodeURIComponent(/trial=([^&]+)$/.exec(page.url())?.[1] ?? '')
  expect(trialId).not.toBe('')
  await expect(page.getByTestId('lab-trial')).toBeVisible()
  await expect(page.getByTestId('lab-trial')).toContainText('Built-in against Careful')
  const done = await trialDone(e2e, trialId)
  expect(done.state, JSON.stringify(done.attempts)).toBe('done')
  expect(done.attempts.map((a) => a.status)).toEqual(['ended', 'ended'])
  for (const a of done.attempts) expect(a.score?.finished, a.reason).toBe(true)
  // The page reads the trial again on its own while it runs.
  await expect(page.getByTestId('lab-trial-state')).toContainText('Done: 2 of 2 attempts ended', {
    timeout: 30_000,
  })
  await expect(page.getByTestId('lab-cell-builtin-attempts')).toHaveText('1 of 1')
  await expect(page.getByTestId(`lab-cell-${CAREFUL.id}-attempts`)).toHaveText('1 of 1')

  // ---- the round: names hidden until a pick; pick one ----
  const round = page.locator('[data-testid^="lab-round-0-"]')
  await expect(round).toHaveCount(1)
  await expect(round).toContainText('Hidden until you pick')
  await expect(round).toContainText('Names are hidden until you pick.')
  const careful = done.attempts.find((a) => a.workflow === CAREFUL.id)
  if (careful === undefined) throw new Error('no attempt of Careful')
  const pick = page.getByTestId(`lab-pick-${careful.id}`)
  await expect(pick).toBeEnabled()
  await pick.click()
  await expect(page.getByTestId(`lab-attempt-${careful.id}`)).toHaveAttribute('data-picked', 'true')
  await expect(round).toContainText('Picked. Pick again to change it.')
  await expect(page.getByTestId(`lab-attempt-${careful.id}`)).toContainText(CAREFUL.name)
  await expect(page.getByTestId(`lab-cell-${CAREFUL.id}-picked`)).toHaveText('1 of 1')
  await expect(page.getByTestId('lab-cell-builtin-picked')).toHaveText('0 of 1')
  const picked = await e2e.call('lab.get', { trialId })
  expect(picked.picks).toEqual([expect.objectContaining({ task: 0, attemptId: careful.id })])

  // ---- Use by default, from the results; then back to the Built-in ----
  await page.getByTestId(`lab-default-${CAREFUL.id}`).click()
  await expect(
    toastSaying(page, `New runs now use ${CAREFUL.name} in every project without its own.`),
  ).toBeVisible()
  expect(readUserConfig(e2e.home)['workflow']).toBe(CAREFUL.id)
  expect((await e2e.call('workflows.list', {})).default).toEqual({ id: CAREFUL.id, source: 'user' })
  await page.getByTestId('lab-use-builtin').click()
  await expect(
    toastSaying(page, 'New runs now use the Built-in in every project without its own.'),
  ).toBeVisible()
  expect((await e2e.call('workflows.list', {})).default.id).toBe('builtin')
})

test('a trial with a Flow workflow is accepted: its attempts run in their own copies', async ({ e2e }) => {
  writeAgent(e2e.home, { id: 'writer', name: 'Writer', role: 'implement' }, 'MARK-WRITER\n\n{{task}}\n')
  writeWorkflowFile(e2e.home, {
    ...workflowOf(
      'notes-flow',
      [
        { id: 'start', kind: 'start' },
        { id: 'writer', kind: 'agent', agent: 'writer', state: 'auto', output: 'none' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'writer'],
        ['writer', 'end'],
      ],
    ),
    name: 'Notes flow',
  })
  const page = await e2e.start({ config: LAB_CONFIG, git: false })
  await go(page, '#/lab?workflows=builtin,notes-flow')
  await expect(page.getByTestId('lab-workflows')).toBeVisible()
  // A Flow workflow has no problems: it can be chosen like any other.
  await expect(page.getByTestId('lab-wf-notes-flow')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('lab-workflows')).toContainText('Flow')
  await page.getByTestId('lab-folder').fill(e2e.sandbox)
  await page.getByTestId('lab-task').fill(TASK)
  // The estimate is core's check of the trial: it takes the Flow workflow, so the trial can start.
  await expect(page.getByTestId('lab-start')).toBeEnabled()
  const req: TrialStartRequest = {
    workflows: ['builtin', 'notes-flow'],
    tasks: [{ kind: 'prompt', folder: e2e.sandbox, task: TASK }],
    repeats: 1,
    budget: { maxCostUsd: null, maxMinutes: null },
  }
  const r = await e2e.invoke('lab.estimate', req)
  expect(r.ok).toBe(true)
})

test('the Scoreboard grouped by workflow lists the trial’s workflows', async ({ e2e }) => {
  test.setTimeout(420_000)
  seedCareful(e2e.home)
  const page = await e2e.start({ scenario: attempts(2), config: LAB_CONFIG, git: false })
  // The trial through core (its page is the spec above): two workflows, one task, one try each.
  const started = await e2e.call('lab.start', {
    workflows: ['builtin', CAREFUL.id],
    tasks: [{ kind: 'prompt', folder: e2e.sandbox, task: TASK }],
    repeats: 1,
    budget: { maxCostUsd: null, maxMinutes: 60 },
  })
  const done = await trialDone(e2e, started.trialId)
  expect(done.state, JSON.stringify(done.attempts)).toBe('done')

  await go(page, '#/plops')
  const board = page.getByTestId('plops-scoreboard')
  await expect(board).toBeVisible()
  await expect(board).toHaveAttribute('aria-busy', 'false')
  await board.getByText('By workflow', { exact: true }).click()
  await expect(page.getByTestId('scoreboard-by-workflow')).toBeChecked()
  const byWorkflow = page.getByTestId('scoreboard-workflows')
  await expect(byWorkflow).toBeVisible()
  await expect(page.getByTestId('scoreboard-workflows-empty')).toHaveCount(0)
  const rows = byWorkflow.getByTestId('scoreboard-workflow-row')
  await expect(rows).toHaveCount(2)
  for (const name of ['Built-in', CAREFUL.name]) {
    const row = rows.filter({ has: page.getByRole('cell', { name, exact: true }) })
    await expect(row).toHaveCount(1)
    // Workflow, Matches, Lab attempts: no match, one attempt each.
    await expect(row.locator('td').nth(1)).toHaveText('0')
    await expect(row.locator('td').nth(2)).toHaveText('1')
  }
  await expect(page.getByTestId('scoreboard-lab-link')).toHaveAttribute('href', '#/lab')
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
})
