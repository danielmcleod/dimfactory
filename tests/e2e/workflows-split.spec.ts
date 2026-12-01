// The Split node end to end, with the fake Claude (workflows-helpers.ts flowScenario: one script per permission mode
// answers each agent by text its prompt holds).
// 14. The Split builder example sits in the library beside the Built-in, locked under its own name; its "Build in
//     parts" node shows the Split settings; Duplicate to edit makes a copy whose Most parts is changed and saved.
// 15. A Split workflow picked in the composer runs: the planner (a read-only custom agent, Dim Factory's own prompt)
//     divides the task into two parts, each part's builder writes its file in its own copy, the parts are merged and
//     both files land in the folder. The Graph tab lists the parts by title, both Merged, and the run completes.
// 16. Order warnings: a copy whose Plan comes after the build shows the warning on the node, in its inspector and
//     under the problems ("No problems" still), and a change to it can be saved.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workflowOf, writeAgent, writeWorkflowFile } from '../integration/flow/flow-scenario.ts'
import { expect, test } from './harness.ts'
import {
  EM_DASH,
  enterWorkflows,
  flowScenario,
  openFromLibrary,
  readWorkflow,
  runWithWorkflow,
  saveWorkflow,
  selectNode,
} from './workflows-helpers.ts'

const SPLIT = { id: 'split-flow', name: 'Split flow' } as const
const PARTS = {
  parts: [
    { title: 'Page', goal: 'Write the page', files: ['src/page.ts'] },
    { title: 'API', goal: 'Write the API', files: ['src/api.ts'] },
  ],
}

test('the Split builder example: locked beside the Built-in, its Split settings, a copy saved with fewer parts', async ({
  e2e,
}) => {
  const page = await e2e.start()
  await enterWorkflows(page)
  await openFromLibrary(page, 'split-builder')
  await expect(page.getByTestId('workflow-item-split-builder').locator('[aria-label="Locked"]')).toHaveCount(
    1,
  )
  await expect(page.getByTestId('workflow-canvas')).toHaveAttribute('data-readonly', 'true')
  await expect(page.getByTestId('workflow-editor')).toContainText(
    'The Split builder example is locked: duplicate it to make your own.',
  )
  await expect(page.getByTestId('workflow-engine')).toHaveAttribute('data-engine', 'flow')
  await expect(page.getByTestId('workflow-node-split')).toContainText('Build in parts')
  await expect(page.getByTestId('workflow-node-split')).toContainText('Up to 4 parts, then a merge')
  await expect(page.getByTestId('workflow-warnings')).toHaveCount(0)

  // ---- its Split settings, read-only ----
  await selectNode(page, 'split')
  for (const id of ['planner', 'builder', 'merger', 'parts', 'concurrency', 'checks', 'conflict', 'cost'])
    await expect(page.getByTestId(`inspector-split-${id}`)).toBeVisible()
  await expect(page.getByTestId('inspector-split-planner')).toContainText('Planner')
  await expect(page.getByTestId('inspector-split-builder')).toContainText('Builder')
  await expect(page.getByTestId('inspector-split-parts')).toHaveValue('4')

  // ---- Duplicate to edit: Most parts 3, saved ----
  await page.getByTestId('workflow-duplicate-to-edit').click()
  await expect(page).toHaveURL(/#\/workflows\/split-builder-copy$/)
  await expect(page.getByTestId('workflow-canvas')).not.toHaveAttribute('data-readonly', 'true')
  await selectNode(page, 'split')
  const parts = page.getByTestId('inspector-split-parts')
  await parts.fill('3')
  await parts.press('Enter')
  await expect(page.getByTestId('workflow-save-status')).toHaveText('Unsaved changes')
  await saveWorkflow(page)
  const saved = readWorkflow(e2e.home, 'split-builder-copy')
  expect(saved.basedOn).toBe('split-builder')
  expect(saved.nodes.find((n) => n.id === 'split')).toMatchObject({ kind: 'split', maxParts: 3 })
  await expect(page.getByTestId('workflow-issues')).toContainText('No problems')
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
})

test('a Split workflow divides the task, builds both parts in copies, merges them and completes', async ({
  e2e,
}) => {
  test.setTimeout(300_000)
  writeAgent(e2e.home, { id: 'divider', name: 'Divider', role: 'review' }, 'MARK-DIVIDER\n\n{{task}}\n')
  writeAgent(
    e2e.home,
    { id: 'part-builder', name: 'Part builder', role: 'implement' },
    'MARK-PART\n\n{{task}}\n',
  )
  writeWorkflowFile(e2e.home, {
    ...workflowOf(
      SPLIT.id,
      [
        { id: 'start', kind: 'start' },
        {
          id: 'parts',
          kind: 'split',
          planner: 'divider',
          builder: 'part-builder',
          maxParts: 4,
          partChecks: 'off',
          onConflict: 'merge-agent',
        },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'parts'],
        ['parts', 'end'],
      ],
    ),
    name: SPLIT.name,
  })
  const page = await e2e.start({
    editScenario: await flowScenario({
      read: [{ when: 'Divide this task into parts', text: '```json\n' + JSON.stringify(PARTS) + '\n```' }],
      edit: [
        {
          when: 'You build part 1 of',
          sleepMs: 3_000,
          write: { path: 'src/page.ts', content: 'export const page = 1\n' },
          text: 'PAGE',
        },
        {
          when: 'You build part 2 of',
          write: { path: 'src/api.ts', content: 'export const api = 2\n' },
          text: 'API',
        },
      ],
    }),
  })

  const run = await runWithWorkflow(e2e, page, 'add a settings page and its API', SPLIT)
  await expect(page.getByTestId('run-workflow')).toHaveText(`Workflow: ${SPLIT.name} (Flow)`)
  const tab = page.getByTestId('run-tab-flow')
  await tab.click()
  await expect(page.getByTestId('flow-graph-tab')).toBeVisible()
  const node = page.getByTestId('flow-node-parts')
  await expect(node).toHaveAttribute('data-status', 'running', { timeout: 90_000 })
  await expect(node).toHaveAttribute('data-status', 'done', { timeout: 180_000 })

  // ---- the parts on the Graph tab: by title, both merged ----
  await page.getByTestId('flow-step-parts').click()
  const table = page.getByTestId('flow-sides-parts#1')
  await expect(table).toBeVisible()
  await expect(table).toContainText('Part')
  await expect(table).toContainText('Page')
  await expect(table).toContainText('API')
  await expect(table.locator('tr[data-merged="true"]')).toHaveCount(2)

  const ended = await e2e.waitForEnd(run.runId)
  expect(ended.status, e2e.describeRun(ended)).toBe('completed')
  const snap = await e2e.snapshot(run.runId)
  expect(snap.flow?.insts['parts#1']?.status).toBe('done')
  expect(readFileSync(join(e2e.sandbox, 'src', 'page.ts'), 'utf8')).toBe('export const page = 1\n')
  expect(readFileSync(join(e2e.sandbox, 'src', 'api.ts'), 'utf8')).toBe('export const api = 2\n')
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
})

test('order warnings: a Plan after the build is flagged on its node and under the problems, and never blocks a save', async ({
  e2e,
}) => {
  writeWorkflowFile(e2e.home, {
    ...workflowOf(
      'late-plan',
      [
        { id: 'start', kind: 'start' },
        { id: 'build', kind: 'agent', agent: 'builder', state: 'auto', output: 'none' },
        { id: 'late', kind: 'agent', agent: 'planner', state: 'auto', output: 'plan' },
        { id: 'end', kind: 'end' },
      ],
      [
        ['start', 'build'],
        ['build', 'late'],
        ['late', 'end'],
      ],
    ),
    name: 'Late plan',
  })
  const page = await e2e.start()
  await enterWorkflows(page)
  await openFromLibrary(page, 'late-plan')
  const late = page.getByTestId('workflow-node-late')
  await expect(late).toHaveAttribute('data-warnings', '1')
  await expect(late.getByRole('img', { name: '1 warning' })).toBeVisible()
  await expect(page.getByTestId('workflow-issues')).toContainText('No problems')
  const warnings = page.getByTestId('workflow-warnings')
  await expect(warnings).toContainText('1 warning')
  await expect(warnings).toContainText('Plan usually comes before the build')
  // The warning opens its node; the inspector says it too.
  await page.getByTestId('workflow-warning-0').click()
  await expect(page.getByTestId('node-warnings')).toContainText('Plan usually comes before the build')
  // A change still saves.
  const name = page.getByTestId('inspector-label')
  await name.fill('Plan again')
  await name.press('Enter')
  await saveWorkflow(page)
  expect(readWorkflow(e2e.home, 'late-plan').nodes.find((n) => n.id === 'late')?.label).toBe('Plan again')
  await expect(page.getByTestId('workflow-warnings')).toContainText('Plan again')
})
