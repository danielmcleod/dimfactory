// Workflows mode end to end, with the fake Claude (workflows-helpers.ts):
//  1. The sidebar's switch opens the editor on the Built-in, which is locked (read-only canvas, Duplicate to edit). Its
//     copy is editable: the Critic node selected (Details opens with its inspector), set Off, saved; the copy shows the
//     Classic engine. Picked in the Full composer, it runs a small task: the Run header says "Workflow: <name>
//     (Classic)" and Critic was skipped (never spawned).
//  2. Use by default (everywhere) writes the user file's `workflow` and the composer shows the copy as the default;
//     Switch back to Built-in takes it out again.
//  3. A gate added to a copy makes it a Flow workflow (the engine line says Flow, with its reasons); Discard puts the
//     saved workflow back (the gate gone, Classic again, the file untouched).
//  4. A node dragged, saved; then Arrange and Save; after a reload the canvas draws every node where it was saved.
//  5. The unsaved-changes guard: leaving a copy with an edit (a library link) asks first. Stay keeps the page; Keep
//     them for later leaves and the edit is still there on return; Discard changes leaves and drops it.
//  6. Export copies the open workflow's JSON to the clipboard; Import takes it back as a new copy (a free id), after
//     refusing text that is not JSON.
//  7. Agents: the Reviewer duplicated, its prompt given a variable chip ({{task}}), saved; then the copy's Review
//     node uses it, and the workflow saves without problems.
//  8. UI standards on #/workflows: no em dash, no sideways scroll, one scroll region (the Built-in through
//     git-helpers' audit at both window sizes; a selected node and a copy, whose text boxes carry inner-region names
//     the audit's whitelist does not list, through the scrollers check), and the mode switch's options and the
//     library's buttons keep their size through switching modes, sides and workflows.
// Copies are seeded into the isolated home before launch where clicking would only repeat spec 1.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { builtinWorkflow } from '../../src/shared/workflow.ts'
import type { Workflow } from '../../src/shared/workflow.ts'
import { fakeProcs } from './attention-helpers.ts'
import { clipboardText, keepingClipboard } from './dashboard-helpers.ts'
import { auditBothSizes, expectSteadyWidth, trackWidth } from './git-helpers.ts'
import { expect, test } from './harness.ts'
import {
  EM_DASH,
  VERSION_FILE,
  canvasPlaces,
  enterWorkflows,
  nodeOf,
  openFromLibrary,
  readUserConfig,
  readWorkflow,
  runWithWorkflow,
  saveWorkflow,
  scrollersBesidesMain,
  seedCopy,
  selectNode,
  showLibrary,
  toastSaying,
  workflowFile,
} from './workflows-helpers.ts'

const COPY = { id: 'my-copy', name: 'My copy' } as const

test('the Built-in is locked; a copy with Critic off runs on the Classic engine and skips Critic', async ({
  e2e,
}) => {
  test.setTimeout(300_000)
  const page = await e2e.start({
    scenario: {
      plan: { recording: 'C06-plan-native-host' },
      implement: [{ recording: 'C08a-session-id-implement', write: VERSION_FILE }],
    },
  })
  await enterWorkflows(page)

  // ---- the Built-in: locked ----
  await expect(page.getByTestId('workflow-item-builtin')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByTestId('workflow-item-builtin').locator('[aria-label="Locked"]')).toHaveCount(1)
  await expect(page.getByTestId('workflow-canvas')).toHaveAttribute('data-readonly', 'true')
  await expect(page.getByTestId('workflow-engine')).toHaveAttribute('data-engine', 'classic')
  await expect(page.getByTestId('workflow-palette')).toHaveCount(0)
  await expect(page.getByTestId('workflow-save')).toHaveCount(0)
  await expect(page.getByTestId('workflow-editor')).toContainText(
    'The Built-in workflow is locked: duplicate it to make your own.',
  )
  // Its nodes can still be read: selecting one shows its fields, disabled.
  await selectNode(page, 'critic')
  await expect(page.getByTestId('inspector-state-off')).toBeDisabled()

  // ---- Duplicate to edit: the copy opens, editable ----
  await page.getByTestId('workflow-duplicate-to-edit').click()
  await expect(page).toHaveURL(/#\/workflows\/my-workflow$/)
  const editor = page.getByTestId('workflow-editor')
  await expect(editor).toHaveAttribute('data-workflow', 'my-workflow')
  await expect(page.getByTestId('workflow-canvas')).not.toHaveAttribute('data-readonly', 'true')
  await expect(page.getByTestId('workflow-palette')).toBeVisible()
  await expect(page.getByTestId('workflow-save-status')).toHaveText('Saved')

  // ---- Critic Off, saved ----
  await selectNode(page, 'critic')
  await expect(page.getByTestId('workflow-node-critic')).toHaveAttribute('data-selected', 'true')
  await page.getByTestId('inspector-state-off').click()
  await expect(page.getByTestId('inspector-state-off')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('workflow-node-critic')).toContainText('Off')
  await expect(page.getByTestId('workflow-save-status')).toHaveText('Unsaved changes')
  await saveWorkflow(page)
  expect(nodeOf(readWorkflow(e2e.home, 'my-workflow'), 'critic')['state']).toBe('off')
  await expect(page.getByTestId('workflow-engine')).toHaveAttribute('data-engine', 'classic')
  await expect(page.getByTestId('workflow-engine')).toContainText('Classic')
  await expect(page.getByTestId('workflow-issues')).toContainText('No problems')
  await showLibrary(page)
  await expect(page.getByTestId('workflow-engine-my-workflow')).toHaveText('Classic')
  await expect(page.getByTestId('workflow-item-my-workflow')).toContainText('Built-in copy')

  // ---- the copy picked in the Full composer, a small task ----
  await page.getByTestId('experience-full').click()
  await expect(page.getByTestId('experience-full')).toHaveAttribute('aria-checked', 'true')
  const run = await runWithWorkflow(e2e, page, 'add a --version flag', {
    id: 'my-workflow',
    name: 'Built-in copy',
  })
  await expect(page.getByTestId('run-workflow')).toHaveText('Workflow: Built-in copy (Classic)')
  await expect(page.getByTestId('run-workflow')).toHaveAttribute('data-engine', 'classic')
  await e2e.approvePlan()
  const ended = await e2e.waitForEnd(run.runId)
  expect(ended.status, e2e.describeRun(ended)).toBe('completed')
  expect(ended.workflow).toMatchObject({ id: 'my-workflow', engine: 'classic' })
  await expect(page.getByTestId('timeline-node-critic')).toHaveAttribute('data-status', 'skipped')
  await expect(page.getByTestId('timeline-node-review')).toHaveAttribute('data-status', 'done')
  const snap = await e2e.snapshot(run.runId)
  expect(snap.steps.critic.status).toBe('skipped')
  // Critic never started: no read-only spawn on its model (opus in the claude-only profile).
  const critics = fakeProcs(e2e).filter((p) => p.argv.includes('dontAsk') && p.argv.includes('opus'))
  expect(critics).toEqual([])
})

test('Use by default (everywhere), then Switch back to Built-in', async ({ e2e }) => {
  seedCopy(e2e.home, COPY.id, COPY.name)
  const page = await e2e.start()
  await enterWorkflows(page)
  const line = page.getByTestId('workflow-default')
  await expect(line).toHaveText('Runs use Built-in.')
  await expect(page.getByTestId('workflow-switch-back')).toBeDisabled()

  await openFromLibrary(page, COPY.id)
  await page.getByTestId('workflow-use-default').click()
  await page.getByTestId('workflow-use-default-user').click()
  await expect(toastSaying(page, 'Runs everywhere now use My copy.')).toBeVisible()
  await expect(line).toHaveText('Runs use My copy everywhere.')
  await expect(
    page.getByTestId(`workflow-item-${COPY.id}`).locator('[aria-label="Runs use this one"]'),
  ).toHaveCount(1)
  await expect(
    page.getByTestId('workflow-item-builtin').locator('[aria-label="Runs use this one"]'),
  ).toHaveCount(0)
  expect(readUserConfig(e2e.home)['workflow']).toBe(COPY.id)
  expect((await e2e.call('workflows.list', {})).default).toEqual({ id: COPY.id, source: 'user' })

  // The composer's Workflow row shows it as the default.
  await page.getByTestId('experience-full').click()
  await expect(page.getByTestId('composer')).toBeVisible()
  await expect(page.getByTestId('composer-workflow')).toContainText('My copy (default)')

  // ---- back to the Built-in in one click ----
  await enterWorkflows(page)
  const back = page.getByTestId('workflow-switch-back')
  await expect(back).toBeEnabled()
  await back.click()
  await expect(toastSaying(page, 'Runs use the Built-in workflow again.')).toBeVisible()
  await expect(line).toHaveText('Runs use Built-in.')
  await expect(back).toBeDisabled()
  expect('workflow' in readUserConfig(e2e.home)).toBe(false)
  expect((await e2e.call('workflows.list', {})).default.id).toBe('builtin')
})

test('a gate makes the copy a Flow workflow; Discard puts the saved workflow back', async ({ e2e }) => {
  seedCopy(e2e.home, COPY.id, COPY.name)
  const before = readFileSync(workflowFile(e2e.home, COPY.id), 'utf8')
  const page = await e2e.start()
  await enterWorkflows(page)
  await openFromLibrary(page, COPY.id)
  const engine = page.getByTestId('workflow-engine')
  await expect(engine).toHaveAttribute('data-engine', 'classic')
  await expect(page.getByTestId('workflow-engine-reasons')).toHaveCount(0)

  // ---- Add: Gate ----
  await page.getByTestId('workflow-add-gate').click()
  await expect(page.getByTestId('workflow-node-gate')).toBeVisible()
  // The new node is selected: Details shows it.
  await expect(page.getByTestId('workflows-side-details')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('workflow-node-gate')).toHaveAttribute('data-selected', 'true')
  await expect(engine).toHaveAttribute('data-engine', 'flow')
  await expect(engine).toContainText('Flow')
  await expect(engine).toContainText('Flow engine: this workflow changes the shape of the pipeline')
  const reasons = page.getByTestId('workflow-engine-reasons').locator('li')
  await expect(reasons.first()).toBeVisible()
  expect((await reasons.first().innerText()).trim()).not.toBe('')
  await expect(page.getByTestId('workflow-save-status')).toContainText('Unsaved changes')
  await expect(page.getByTestId('workflow-discard')).toBeEnabled()

  // ---- Discard ----
  await page.getByTestId('workflow-discard').click()
  await expect(page.getByTestId('workflow-node-gate')).toHaveCount(0)
  await expect(engine).toHaveAttribute('data-engine', 'classic')
  await expect(page.getByTestId('workflow-engine-reasons')).toHaveCount(0)
  await expect(page.getByTestId('workflow-save-status')).toHaveText('Saved')
  await expect(page.getByTestId('workflow-discard')).toBeDisabled()
  await expect(page.getByTestId('workflow-save')).toBeDisabled()
  expect(readFileSync(workflowFile(e2e.home, COPY.id), 'utf8')).toBe(before)
  await showLibrary(page)
  await expect(page.getByTestId(`workflow-engine-${COPY.id}`)).toHaveText('Classic')
})

test('a dragged node and Arrange are saved, and the canvas draws them there after a reload', async ({
  e2e,
}) => {
  const seeded = seedCopy(e2e.home, COPY.id, COPY.name)
  const page = await e2e.start()
  await enterWorkflows(page)
  await openFromLibrary(page, COPY.id)
  const status = page.getByTestId('workflow-save-status')

  // ---- drag End down and to the right ----
  const end = page.getByTestId('workflow-node-end')
  await expect(end).toBeVisible()
  const box = await end.boundingBox()
  if (box === null) throw new Error('the End node has no box')
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 60, y + 40, { steps: 8 })
  await page.mouse.move(x + 120, y + 80, { steps: 8 })
  await page.mouse.up()
  await expect(status).toHaveText('Unsaved changes')
  await saveWorkflow(page)
  const dragged = readWorkflow(e2e.home, COPY.id)
  const was = seeded.nodes.find((n) => n.id === 'end')?.position
  const now = dragged.nodes.find((n) => n.id === 'end')?.position
  expect(now).toBeDefined()
  expect(now).not.toEqual(was)
  // Only End moved.
  for (const n of dragged.nodes.filter((m) => m.id !== 'end'))
    expect(n.position, n.id).toEqual(seeded.nodes.find((m) => m.id === n.id)?.position)

  // ---- Arrange, Save ----
  await page.getByTestId('workflow-arrange').click()
  await expect(status).toHaveText('Unsaved changes')
  await saveWorkflow(page)
  const arranged = readWorkflow(e2e.home, COPY.id)
  const placesOf = (wf: Workflow): string =>
    JSON.stringify(Object.fromEntries(wf.nodes.map((n) => [n.id, n.position])))
  expect(placesOf(arranged)).not.toBe(placesOf(dragged))
  // Arrange moves nodes only: the graph is the same.
  expect(arranged.edges).toEqual(dragged.edges)
  expect(arranged.nodes.map((n) => n.id)).toEqual(dragged.nodes.map((n) => n.id))
  const drawn = await canvasPlaces(page)
  expect(Object.keys(drawn).sort()).toEqual(arranged.nodes.map((n) => n.id).sort())

  // ---- reload: the same places, from the file ----
  // The reload as main would do it; a mark left on the old page tells the new one apart.
  const app = e2e.app
  if (app === null) throw new Error('the app is not running')
  await page.evaluate(() => {
    ;(window as unknown as Record<string, unknown>)['__beforeReload'] = true
  })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.reload())
  await page.waitForFunction(() => !('__beforeReload' in window) && '__dimFactoryE2E' in window, null, {
    timeout: 60_000,
  })
  await expect(page.getByTestId('workflow-editor')).toHaveAttribute('data-workflow', COPY.id)
  await expect(page.getByTestId('workflow-node-end')).toBeVisible()
  await expect(status).toHaveText('Saved')
  await expect.poll(() => canvasPlaces(page)).toEqual(drawn)
  expect(placesOf(readWorkflow(e2e.home, COPY.id))).toBe(placesOf(arranged))
})

test('leaving a copy with unsaved edits asks first: Stay, Keep them for later, Discard changes', async ({
  e2e,
}) => {
  seedCopy(e2e.home, COPY.id, COPY.name)
  const before = readFileSync(workflowFile(e2e.home, COPY.id), 'utf8')
  const page = await e2e.start()
  await enterWorkflows(page)
  await openFromLibrary(page, COPY.id)
  const status = page.getByTestId('workflow-save-status')
  const dialog = page.getByTestId('workflow-leave')
  const critic = page.getByTestId('workflow-node-critic')

  // ---- an edit: Critic Off ----
  await selectNode(page, 'critic')
  await page.getByTestId('inspector-state-off').click()
  await expect(status).toHaveText('Unsaved changes')

  // ---- Stay ----
  await showLibrary(page)
  await page.getByTestId('workflow-item-builtin').click()
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('This has unsaved changes')
  await expect(dialog).toContainText(`${COPY.name}: Keep them for later and they stay here`)
  await page.getByTestId('workflow-leave-stay').click()
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`#/workflows/${COPY.id}$`))
  await expect(status).toHaveText('Unsaved changes')
  await expect(critic).toContainText('Off')

  // ---- Keep them for later: the edit is there on return, still unsaved ----
  await page.getByTestId('workflow-item-builtin').click()
  await expect(dialog).toBeVisible()
  await page.getByTestId('workflow-leave-keep').click()
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(/#\/workflows\/builtin$/)
  await expect(page.getByTestId('workflow-editor')).toHaveAttribute('data-workflow', 'builtin')
  await openFromLibrary(page, COPY.id)
  await expect(status).toHaveText('Unsaved changes')
  await expect(critic).toContainText('Off')
  expect(readFileSync(workflowFile(e2e.home, COPY.id), 'utf8')).toBe(before)

  // ---- Discard changes: the copy is as saved ----
  await showLibrary(page)
  await page.getByTestId('workflow-item-builtin').click()
  await expect(dialog).toBeVisible()
  await page.getByTestId('workflow-leave-discard').click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('workflow-editor')).toHaveAttribute('data-workflow', 'builtin')
  await openFromLibrary(page, COPY.id)
  await expect(status).toHaveText('Saved')
  await expect(critic).toContainText('Auto')
  expect(readFileSync(workflowFile(e2e.home, COPY.id), 'utf8')).toBe(before)
})

test('Export copies the JSON; Import takes it back as a new copy', async ({ e2e }) => {
  seedCopy(e2e.home, COPY.id, COPY.name)
  const page = await e2e.start()
  await enterWorkflows(page)
  await openFromLibrary(page, COPY.id)
  await keepingClipboard(e2e, async () => {
    // navigator.clipboard needs the window in front.
    await e2e.app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.focus())
    await page.getByTestId('workflow-export').click()
    await expect(toastSaying(page, `Copied ${COPY.name} to the clipboard as JSON.`)).toBeVisible()
    const text = await clipboardText(e2e)
    const exported = JSON.parse(text) as Workflow
    expect(exported).toMatchObject({ id: COPY.id, name: COPY.name, basedOn: 'builtin' })
    expect(exported.nodes.map((n) => n.id)).toEqual(builtinWorkflow().nodes.map((n) => n.id))
    expect(text).not.toContain(EM_DASH)

    // ---- Import: text that is not JSON is refused, then the export comes back as a new copy ----
    await page.getByTestId('workflow-import-open').click()
    const box = page.getByTestId('workflow-import-text')
    await expect(box).toBeVisible()
    await box.fill('not a workflow')
    await page.getByTestId('workflow-import-save').click()
    await expect(page.getByTestId('workflow-import-error')).toHaveText(
      'This is not JSON: paste a workflow as Export copies it.',
    )
    await box.fill(text)
    await expect(page.getByTestId('workflow-import-error')).toHaveCount(0)
    await page.getByTestId('workflow-import-save').click()
    await expect(toastSaying(page, `Imported ${COPY.name}.`)).toBeVisible()
  })
  // Its id was taken: the copy gets a free one.
  await expect(page).toHaveURL(/#\/workflows\/my-copy-2$/)
  await expect(page.getByTestId('workflow-editor')).toHaveAttribute('data-workflow', 'my-copy-2')
  await expect(page.getByTestId('workflow-import')).toHaveCount(0)
  await expect(page.getByTestId('workflow-item-my-copy-2')).toBeVisible()
  await expect(page.getByTestId(`workflow-item-${COPY.id}`)).toBeVisible()
  const imported = readWorkflow(e2e.home, 'my-copy-2')
  expect(imported.name).toBe(COPY.name)
  expect(imported.nodes).toEqual(readWorkflow(e2e.home, COPY.id).nodes)
  expect(imported.edges).toEqual(readWorkflow(e2e.home, COPY.id).edges)
})

test('a duplicated Reviewer with a variable chip in its prompt, used on the Review node of a copy', async ({
  e2e,
}) => {
  seedCopy(e2e.home, COPY.id, COPY.name)
  const page = await e2e.start()
  await enterWorkflows(page)

  // ---- Agents: the Reviewer is locked; Duplicate makes Reviewer copy ----
  await page.getByTestId('workflows-tab-agents').click()
  await expect(page.getByTestId('agent-library')).toBeVisible()
  await page.getByTestId('agent-item-reviewer').click()
  const editor = page.getByTestId('agent-editor')
  await expect(editor).toHaveAttribute('data-agent', 'reviewer')
  await expect(editor).toContainText('Built-in agents are locked: duplicate one to change its prompt.')
  await expect(page.getByTestId('agent-save')).toHaveCount(0)
  await page.getByTestId('agent-duplicate').click()
  await page.getByTestId('agent-duplicate-user').click()
  await expect(editor).toHaveAttribute('data-agent', 'reviewer-copy')
  await expect(toastSaying(page, 'Made Reviewer copy: edit its prompt here.')).toBeVisible()
  await expect(page.getByTestId('agent-item-reviewer-copy')).toBeVisible()

  // ---- the prompt gets {{task}} from its chip, saved ----
  const prompt = page.getByTestId('agent-prompt')
  const was = await prompt.inputValue()
  expect(was).toContain('{{diff}}')
  expect(was.trimEnd().endsWith('{{task}}')).toBe(false)
  await page.getByTestId('prompt-chip-task').click()
  await expect(prompt).toHaveValue(/\{\{task\}\}\s*$/)
  await expect(page.getByTestId('agent-save-status')).toHaveText('Unsaved changes')
  await page.getByTestId('agent-save').click()
  await expect(page.getByTestId('agent-save-status')).toHaveText('Saved')
  await expect(page.getByTestId('agent-prompt-issues').locator('.text-destructive')).toHaveCount(0)
  const file = readFileSync(join(e2e.home, 'prompts', 'agent-reviewer-copy.md'), 'utf8')
  expect(file.trimEnd().endsWith('{{task}}')).toBe(true)
  const agent = JSON.parse(readFileSync(join(e2e.home, 'agents', 'reviewer-copy.json'), 'utf8')) as Record<
    string,
    unknown
  >
  expect(agent).toMatchObject({ id: 'reviewer-copy', role: 'review', basedOn: 'reviewer' })

  // ---- the copy's Review node uses it ----
  await page.getByTestId('workflows-tab-workflows').click()
  await expect(page.getByTestId('workflow-library')).toBeVisible()
  await openFromLibrary(page, COPY.id)
  await selectNode(page, 'review')
  const choice = page.getByTestId('inspector-agent')
  await expect(choice).toContainText('Reviewer')
  await choice.click()
  // Only agents of the Review role are offered on the Built-in's Review step.
  await expect(page.getByTestId('inspector-agent-option-critic')).toHaveCount(0)
  await page.getByTestId('inspector-agent-option-reviewer-copy').click()
  await expect(choice).toContainText('Reviewer copy (yours)')
  await expect(page.getByTestId('workflow-node-review')).toContainText('Agent: reviewer-copy')
  await saveWorkflow(page)
  await expect(page.getByTestId('workflow-issues')).toContainText('No problems')
  expect(nodeOf(readWorkflow(e2e.home, COPY.id), 'review')['agent']).toBe('reviewer-copy')
})

test('UI standards on #/workflows: no em dash, one scroll region, controls that keep their size', async ({
  e2e,
}) => {
  test.setTimeout(240_000)
  seedCopy(e2e.home, COPY.id, COPY.name)
  const page = await e2e.start()
  const tracked = {
    easy: 'experience-easy',
    full: 'experience-full',
    workflows: 'experience-workflows',
    library: 'workflows-side-library',
    details: 'workflows-side-details',
    duplicate: 'workflow-duplicate',
    useDefault: 'workflow-use-default',
    exportButton: 'workflow-export',
    trial: 'workflow-trial',
    importButton: 'workflow-import-open',
    switchBack: 'workflow-switch-back',
  } as const
  for (const [name, id] of Object.entries(tracked)) await trackWidth(page, name, `[data-testid="${id}"]`)

  // ---- the Built-in ----
  await enterWorkflows(page)
  await auditBothSizes(e2e, page, 'Workflows: the Built-in')
  // The sides: Details (nothing selected: the workflow's summary), then a node's inspector, then the library again.
  await page.getByTestId('workflows-side-details').click()
  await expect(page.getByTestId('workflow-summary')).toBeVisible()
  // A node's inspector (its fields disabled): its Note box is an inner region the audit's whitelist does not name, so
  // this screen gets the scrollers check (nothing besides <main> scrolls) and the em dash check.
  await selectNode(page, 'plan')
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
  expect(await scrollersBesidesMain(page), 'the Built-in, a node selected: scrollers besides <main>').toEqual(
    [],
  )
  await showLibrary(page)

  // ---- a copy: Duplicate reads "Duplicate" now; its summary has a description box ----
  await openFromLibrary(page, COPY.id)
  await expect(page.getByTestId('workflow-duplicate')).toHaveText('Duplicate')
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
  expect(await scrollersBesidesMain(page), 'a copy: scrollers besides <main>').toEqual([])
  await page.getByTestId('workflows-side-details').click()
  await expect(page.getByTestId('workflow-summary')).toBeVisible()
  expect(await page.locator('body').innerText()).not.toContain(EM_DASH)
  expect(await scrollersBesidesMain(page), 'a copy, its details: scrollers besides <main>').toEqual([])
  await selectNode(page, 'critic')
  expect(await scrollersBesidesMain(page), 'a copy, a node selected: scrollers besides <main>').toEqual([])
  await showLibrary(page)

  // ---- modes: Full, then Workflows again (the options keep their widths, checked or not) ----
  await page.getByTestId('experience-full').click()
  await expect(page.getByTestId('experience-full')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('composer')).toBeVisible()
  await enterWorkflows(page)
  await openFromLibrary(page, COPY.id)

  for (const [name, id] of Object.entries(tracked)) await expectSteadyWidth(page, name, id)
})
