// Workflows through a real core and the CLI (the fake Claude):
//   - runs.start with a classic copy: its settings resolve as the run's workflow layer (provenance `workflow`), the run
//     records the workflow (state, summary, resolved.json), and a default set with workflows.setDefault is used when
//     the run names none
//   - a workflow only the Flow engine can run starts a Flow run (and can be the default); an unknown id and a broken
//     workflow are VALIDATION
//   - the editor's commands: workflows.* and agents.* round trips
//   - CLI: `dimf workflows` lists them with their engine and problems; `dimf run --workflow <id>` runs one and names it
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { builtinWorkflow } from '../../../src/shared/workflow.ts'
import type { Workflow, WorkflowNode } from '../../../src/shared/workflow.ts'
import { CLI_ENTRY, cleanup, hermeticEnv, makeHome, makeSandbox, makeScenario } from '../run/scenario.ts'
import type { PassScript, ScenarioSpec } from '../run/scenario.ts'
import { VerifyWorld, openCard, value } from '../verify/helpers.ts'

const world = new VerifyWorld()
const dirs: string[] = []
afterEach(async () => {
  await world.dispose()
  cleanup(...dirs.splice(0))
})

const spec = (research?: PassScript[]): ScenarioSpec => ({
  ...(research !== undefined ? { research } : {}),
  plan: { recording: 'C06-plan-native-host' },
  implement: [
    {
      recording: 'C08a-session-id-implement',
      write: { path: 'src/version.ts', content: 'export const version = "1.0.0"\n' },
    },
  ],
})
const RESEARCH: PassScript = {
  recording: 'C02-review-shape',
  text: `\`\`\`json\n${JSON.stringify({
    summary: ['Version flags are table stakes for command line tools.'],
    features: [
      { feature: 'Print the version with --version', priority: 'must', sources: ['https://clig.dev/#help'] },
    ],
    standards: [],
    options: [],
    risks: [],
    questions: [],
    sources: [{ url: 'https://clig.dev/#help', title: 'Command Line Interface Guidelines' }],
  })}\n\`\`\``,
}

function copyOf(id: string, name: string, states: Record<string, string> = {}): Workflow {
  const w = { ...builtinWorkflow(), id, name, basedOn: 'builtin' }
  for (const [node, state] of Object.entries(states)) {
    ;(w.nodes.find((n) => n.id === node) as { state: string }).state = state
  }
  return w
}
function writeWorkflow(dir: string, w: unknown): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${(w as { id: string }).id}.json`)
  writeFileSync(file, JSON.stringify(w, null, 2))
  return file
}
const flowing = (): Workflow => {
  const w = copyOf('flowing', 'Flowing')
  w.nodes.push({
    id: 'tone',
    kind: 'agent',
    agent: 'reviewer',
    state: 'auto',
    output: 'findings',
    label: 'tone check',
    position: { x: 0, y: 0 },
  } satisfies WorkflowNode)
  w.edges.push({ id: 'a', from: 'explain', to: 'tone' }, { id: 'b', from: 'tone', to: 'end' })
  return w
}
const OVERRIDES = { profile: 'claude-only', gates: { afterPlan: true, beforeFix: false } }

describe('runs.start with a workflow (core + fake Claude)', () => {
  it("a classic copy resolves as the run's workflow layer and the run records it; a default is used too", async () => {
    const w = await world.setup(spec())
    const file = writeWorkflow(
      join(w.home, 'workflows'),
      copyOf('careful', 'Careful', { critic: 'off', security: 'on' }),
    )
    const { core } = await world.boot(w.home)
    const { runId } = value(
      await core.invoke('runs.start', {
        folder: w.folder,
        task: 'add a --version flag',
        overrides: OVERRIDES,
        workflow: 'careful',
      }),
    )
    const c = core.controller(runId)
    if (c === undefined) throw new Error('no controller')
    expect(c.state.workflow).toEqual({
      id: 'careful',
      name: 'Careful',
      layer: 'user',
      engine: 'classic',
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    })
    const resolved = JSON.parse(readFileSync(core.paths.run(runId).resolvedJson, 'utf8')) as {
      config: { passes: Record<string, { enabled: boolean }> }
      provenance: Record<string, unknown>
      workflow?: Record<string, unknown>
    }
    expect(resolved.config.passes['critic']?.enabled).toBe(false)
    expect(resolved.config.passes['security']?.enabled).toBe(true)
    expect(resolved.config.passes['review']?.enabled).toBe(true)
    expect(resolved.provenance['/passes/critic/enabled']).toEqual({
      source: 'workflow',
      file,
      via: 'workflow:careful',
    })
    expect(resolved.workflow).toMatchObject({ id: 'careful', engine: 'classic', layer: 'user', path: file })
    expect(value(await core.invoke('runs.get', { runId })).summary.workflow?.name).toBe('Careful')
    await c.waitFor(
      (s) => openCard(s, 'gate:afterPlan') !== undefined || s.steps.plan.status === 'running',
      120_000,
    )
    value(await core.invoke('runs.stop', { runId }))
    await c.waitFor((s) => s.status === 'cancelled' || s.status === 'failed', 60_000)

    // The default (the user file's `workflow` key) is the run's workflow when it names none.
    const set = value(await core.invoke('workflows.setDefault', { scope: 'user', id: 'careful' }))
    expect(set).toEqual({ id: 'careful', source: 'user' })
    const listed = value(await core.invoke('workflows.list', { folder: w.folder }))
    expect(listed.default).toEqual({ id: 'careful', source: 'user' })
    const second = value(
      await core.invoke('runs.start', {
        folder: w.folder,
        task: 'add a --version flag',
        overrides: OVERRIDES,
      }),
    )
    const c2 = core.controller(second.runId)
    if (c2 === undefined) throw new Error('no controller')
    expect(c2.state.workflow?.id).toBe('careful')
    value(await core.invoke('runs.stop', { runId: second.runId }))
    await c2.waitFor((s) => s.status === 'cancelled' || s.status === 'failed', 60_000)
    // Back to the Built-in: the key is taken out, and a run records no workflow.
    expect(value(await core.invoke('workflows.setDefault', { scope: 'user', id: null }))).toEqual({
      id: 'builtin',
      source: 'none',
    })
  }, 300_000)

  it('starts a Flow workflow on the Flow engine; refuses an unknown id and a workflow with problems (VALIDATION)', async () => {
    const w = await world.setup(spec())
    writeWorkflow(join(w.home, 'workflows'), flowing())
    const broken = copyOf('broken', 'Broken')
    broken.edges = broken.edges.filter((e) => e.id !== 'e-start-depth')
    writeWorkflow(join(w.folder, '.dimfactory', 'workflows'), broken)
    const { core } = await world.boot(w.home)
    const start = (workflow: string): ReturnType<typeof core.invoke<'runs.start'>> =>
      core.invoke('runs.start', { folder: w.folder, task: 'x', overrides: OVERRIDES, workflow })
    const flow = await start('flowing')
    expect(flow.ok, flow.ok ? '' : flow.error.message).toBe(true)
    if (flow.ok) {
      expect(core.flowController(flow.value.runId)?.state.workflow).toMatchObject({
        id: 'flowing',
        engine: 'flow',
      })
      value(await core.invoke('runs.stop', { runId: flow.value.runId }))
      await core.flowController(flow.value.runId)?.waitFor((s) => s.status === 'cancelled', 60_000)
    }
    const unknown = await start('flowng')
    expect(unknown.ok === false && unknown.error.code).toBe('VALIDATION')
    expect(unknown.ok === false && unknown.error.message).toContain(
      'Unknown workflow "flowng" (did you mean "flowing"?)',
    )
    const bad = await start('broken')
    expect(bad.ok === false && bad.error.message).toContain('The workflow "Broken" has problems')
    // A Flow workflow can be the default too.
    const def = await core.invoke('workflows.setDefault', {
      scope: 'project',
      folder: w.folder,
      id: 'flowing',
    })
    expect(def.ok, def.ok ? '' : def.error.message).toBe(true)
  }, 120_000)

  it("the editor's commands: workflows and agents round trip through core", async () => {
    const w = await world.setup(spec())
    const { core } = await world.boot(w.home)
    const list = value(await core.invoke('workflows.list', { folder: w.folder }))
    expect(list.workflows.map((v) => v.workflow.id)).toEqual(['builtin', 'split-builder'])
    expect(list.default).toEqual({ id: 'builtin', source: 'none' })
    const dup = value(
      await core.invoke('workflows.duplicate', {
        scope: 'project',
        folder: w.folder,
        id: 'builtin',
        newId: 'team',
      }),
    )
    expect(dup).toMatchObject({ layer: 'project', engine: 'classic', workflow: { basedOn: 'builtin' } })
    const agent = value(
      await core.invoke('agents.duplicate', {
        scope: 'project',
        folder: w.folder,
        id: 'reviewer',
        newId: 'team-reviewer',
      }),
    )
    expect(agent.prompt.path).toBe(join(w.folder, '.dimfactory', 'prompts', 'agent-team-reviewer.md'))
    const edited = structuredClone(dup.workflow)
    ;(edited.nodes.find((n) => n.id === 'review') as { agent: string }).agent = 'team-reviewer'
    const check = value(await core.invoke('workflows.validate', { workflow: edited, folder: w.folder }))
    expect(check).toEqual({ issues: [], engine: 'classic', reasons: [] })
    const saved = value(
      await core.invoke('workflows.save', { scope: 'project', folder: w.folder, workflow: edited }),
    )
    expect(saved.compiled?.layer).toEqual({ passes: { review: { promptTemplate: 'agent-team-reviewer' } } })
    const renamed = value(
      await core.invoke('workflows.rename', {
        scope: 'project',
        folder: w.folder,
        id: 'team',
        name: 'Team way',
      }),
    )
    expect(renamed.workflow.name).toBe('Team way')
    expect(value(await core.invoke('workflows.get', { id: 'team', folder: w.folder })).workflow.name).toBe(
      'Team way',
    )
    const agents = value(await core.invoke('agents.list', { folder: w.folder }))
    expect(agents.agents.at(-1)?.agent.id).toBe('team-reviewer')
    const got = value(await core.invoke('agents.get', { id: 'team-reviewer', folder: w.folder }))
    const resaved = value(
      await core.invoke('agents.save', {
        scope: 'project',
        folder: w.folder,
        agent: { ...got.agent, name: 'Team reviewer' },
        prompt: 'Review for the team: {{diff}}',
      }),
    )
    expect(resaved.prompt.text).toBe('Review for the team: {{diff}}')
    value(await core.invoke('workflows.delete', { scope: 'project', folder: w.folder, id: 'team' }))
    value(await core.invoke('agents.delete', { scope: 'project', folder: w.folder, id: 'team-reviewer' }))
    expect(value(await core.invoke('workflows.list', { folder: w.folder })).workflows).toHaveLength(2)
    const builtinDelete = await core.invoke('workflows.delete', { scope: 'user', id: 'builtin' })
    expect(builtinDelete.ok === false && builtinDelete.error.code).toBe('VALIDATION')
  }, 120_000)
})

interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

function cli(args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env: hermeticEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`dimf timed out\n${stdout}\n${stderr}`))
    }, 120_000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.end('')
  })
}

async function cliSetup(s: ScenarioSpec): Promise<{ home: string; folder: string }> {
  const sc = await makeScenario(s)
  const { home } = await makeHome(sc)
  const folder = makeSandbox()
  dirs.push(home, sc.dir, folder)
  return { home, folder }
}

describe('dimf workflows, dimf run --workflow', () => {
  it('runs the workflow: its Research step stops at the card without a terminal (exit 5), and names it', async () => {
    const { home, folder } = await cliSetup(spec([RESEARCH]))
    writeWorkflow(
      join(home, 'workflows'),
      copyOf('research-first', 'Research first', { research: 'on', clarify: 'off' }),
    )
    const r = await cli([
      'run',
      folder,
      'add a --version flag',
      '--workflow',
      'research-first',
      '--gates',
      'approve',
      '--home',
      home,
    ])
    expect(r.code, r.stdout + r.stderr).toBe(5)
    expect(r.stdout).toContain('Workflow: Research first')
    expect(r.stdout).toContain('? Review the research')
    expect(r.stdout).not.toContain(String.fromCharCode(0x2014))
  }, 150_000)

  it('a malformed id never reaches core; an unknown workflow is a usage error; a Flow one runs on the Flow engine', async () => {
    const { home, folder } = await cliSetup(spec())
    writeWorkflow(join(home, 'workflows'), flowing())
    const bad = await cli(['run', folder, 'x', '--workflow', 'Flow_ing', '--home', home])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--workflow: "Flow_ing" is not a workflow id')
    const unknown = await cli(['run', folder, 'x', '--workflow', 'flowng', '--home', home])
    expect(unknown.code, unknown.stdout + unknown.stderr).toBe(2)
    expect(unknown.stderr).toContain('(did you mean "flowing"?)')
    const flow = await cli(['run', folder, 'x', '--workflow', 'flowing', '--home', home])
    expect(flow.code, flow.stdout + flow.stderr).not.toBe(2)
    expect(flow.stdout).toContain('Workflow: Flowing (Flow engine)')
  }, 150_000)

  it('dimf workflows lists the layers with their engine, problems and the default', async () => {
    const { home, folder } = await cliSetup(spec())
    writeWorkflow(join(home, 'workflows'), flowing())
    writeWorkflow(join(folder, '.dimfactory', 'workflows'), copyOf('team', 'Team', { security: 'on' }))
    writeFileSync(join(home, 'workflows', 'broken.json'), '{')
    const list = await cli(['workflows', '--folder', folder, '--home', home])
    expect(list.code, list.stdout + list.stderr).toBe(0)
    expect(list.stdout).toContain('Built-in (Built in): Classic  (default)')
    expect(list.stdout).toContain('Flowing (User): Flow')
    expect(list.stdout).toContain("Flow: Custom agent node 'tone check'")
    expect(list.stdout).toContain('Team (Project): Classic')
    expect(list.stdout).toContain('Runs use: builtin (nothing sets one)')
    expect(list.stdout).toContain('broken.json: Not valid JSON')
    expect(list.stdout).not.toContain(String.fromCharCode(0x2014))
    const json = await cli(['workflows', '--json', '--home', home])
    expect(json.code).toBe(0)
    expect((JSON.parse(json.stdout) as { workflows: unknown[] }).workflows).toHaveLength(3)
  }, 150_000)
})
