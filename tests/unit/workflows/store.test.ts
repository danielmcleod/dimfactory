// The workflow and agent stores: the Built-in and built-in agents in code, user and project files layered like
// recipes (a project file replaces the user file of its id; a broken file is an issue), duplicate (a workflow records
// basedOn; an agent copies its prompt as it resolves into `agent-<id>.md` in the same layer), rename, save (validated
// first), delete (copies only), and the choice of a run's workflow (the run, its overrides, the files, the Built-in).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BUILTIN_AGENTS, WORKFLOW_FILE_MAX_BYTES, builtinWorkflow } from '@shared/workflow.ts'
import type { Agent, Workflow, WorkflowNode } from '@shared/workflow.ts'
import { DimFactoryError } from '@core/errors.ts'
import { readBuiltinTemplate } from '@core/prompts/resolve.ts'
import { deleteAgent, duplicateAgent, getAgent, loadAgents, saveAgent } from '@core/workflows/agents.ts'
import { chooseWorkflow, runWorkflowId, workflowRecord, workflowSetting } from '@core/workflows/choice.ts'
import {
  checkWorkflow,
  deleteWorkflow,
  duplicateWorkflow,
  getWorkflow,
  loadWorkflows,
  renameWorkflow,
  saveWorkflow,
} from '@core/workflows/workflows.ts'

let home: string
let folder: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dimf-wf-home-'))
  folder = mkdtempSync(join(tmpdir(), 'dimf-wf-folder-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(folder, { recursive: true, force: true })
})

const userWf = (): string => join(home, 'workflows')
const projectWf = (): string => join(folder, '.dimfactory', 'workflows')
function write(dir: string, name: string, value: unknown): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  return file
}
const copyOf = (id: string, name: string, fn: (w: Workflow) => void = () => undefined): Workflow => {
  const w = { ...builtinWorkflow(), id, name, basedOn: 'builtin' }
  fn(w)
  return w
}
async function rejects(p: Promise<unknown>, code: string, text?: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(DimFactoryError)
  expect((err as DimFactoryError).code).toBe(code)
  if (text !== undefined) expect((err as DimFactoryError).message).toContain(text)
}

describe('loading workflows', () => {
  it('lists the Built-in first, then the Split builder example, both locked, then the copies; a project file replaces the user file of its id', async () => {
    write(userWf(), 'b-copy.json', copyOf('b-copy', 'B from user'))
    write(userWf(), 'a-copy.json', copyOf('a-copy', 'A from user'))
    const proj = write(projectWf(), 'b-copy.json', copyOf('b-copy', 'B from project'))
    const list = await loadWorkflows({ home, folder })
    expect(list.workflows.map((v) => [v.workflow.id, v.layer])).toEqual([
      ['builtin', 'builtin'],
      ['split-builder', 'builtin'],
      ['a-copy', 'user'],
      ['b-copy', 'project'],
    ])
    expect(list.workflows[1]).toMatchObject({ locked: true })
    const builtin = list.workflows[0]
    expect(builtin).toMatchObject({
      locked: true,
      path: null,
      engine: 'classic',
      issues: [],
      compiled: { layer: {} },
    })
    expect(builtin?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(list.workflows[3]).toMatchObject({
      path: proj,
      locked: false,
      workflow: { name: 'B from project' },
    })
    expect(list.dirs).toEqual({ user: userWf(), project: projectWf() })
    // Without a folder there is no project layer.
    const userOnly = await loadWorkflows({ home })
    expect(userOnly.workflows.find((v) => v.workflow.id === 'b-copy')?.layer).toBe('user')
    expect(userOnly.dirs.project).toBeNull()
  })

  it('reports a broken file as an issue and goes on', async () => {
    write(userWf(), 'broken.json', '{')
    write(userWf(), 'wrong-name.json', copyOf('other', 'Other'))
    write(userWf(), 'builtin.json', copyOf('builtin', 'Mine'))
    write(userWf(), 'big.json', 'x'.repeat(WORKFLOW_FILE_MAX_BYTES + 1))
    write(userWf(), 'not-one.json', { id: 'not-one', version: 1 })
    write(userWf(), 'good.json', copyOf('good', 'Good'))
    const list = await loadWorkflows({ home })
    expect(list.workflows.map((v) => v.workflow.id)).toEqual(['builtin', 'split-builder', 'good'])
    const byFile: Record<string, string> = Object.fromEntries(
      list.issues.map((i): [string, string] => [i.file.split(/[\\/]/).pop() ?? '', i.message]),
    )
    expect(byFile['broken.json']).toMatch(/^Not valid JSON/)
    expect(byFile['wrong-name.json']).toBe('The file name must match the workflow id ("other.json")')
    expect(byFile['builtin.json']).toContain("is the Built-in workflow's id")
    expect(byFile['big.json']).toContain('Too large')
    expect(byFile['not-one.json']).toMatch(/^Not a valid workflow/)
  })

  it('lists a workflow with problems (its issues) and one for the Flow engine (its reasons)', async () => {
    write(
      userWf(),
      'broken-graph.json',
      copyOf('broken-graph', 'Broken graph', (w) => {
        w.edges = w.edges.filter((e) => e.id !== 'e-explain-end')
      }),
    )
    write(
      userWf(),
      'flowing.json',
      copyOf('flowing', 'Flowing', (w) => {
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
      }),
    )
    const list = await loadWorkflows({ home })
    const broken = list.workflows.find((v) => v.workflow.id === 'broken-graph')
    expect(broken?.issues.map((i) => i.message)).toContain('Explain it to me never reaches an End')
    const flowing = list.workflows.find((v) => v.workflow.id === 'flowing')
    expect(flowing).toMatchObject({ engine: 'flow', issues: [], reasons: ["Custom agent node 'tone check'"] })
    expect(flowing?.compiled).toBeUndefined()
  })
})

describe('writing workflows', () => {
  it('duplicates the Built-in (basedOn, an unchanged copy is classic with an empty layer) and makes ids unique', async () => {
    const one = await duplicateWorkflow({ home, scope: 'user', id: 'builtin' })
    expect(one).toMatchObject({
      layer: 'user',
      engine: 'classic',
      compiled: { layer: {} },
      workflow: { id: 'my-workflow', name: 'Built-in copy', basedOn: 'builtin' },
    })
    expect(existsSync(join(userWf(), 'my-workflow.json'))).toBe(true)
    const two = await duplicateWorkflow({ home, scope: 'user', id: 'builtin' })
    expect(two.workflow.id).toBe('my-workflow-2')
    const copyOfCopy = await duplicateWorkflow({
      home,
      scope: 'project',
      folder,
      id: 'my-workflow',
      name: 'Team',
    })
    expect(copyOfCopy).toMatchObject({
      layer: 'project',
      workflow: { id: 'my-workflow-copy', name: 'Team', basedOn: 'my-workflow' },
    })
    await rejects(duplicateWorkflow({ home, scope: 'user', id: 'builtin', newId: 'my-workflow' }), 'CONFLICT')
    await rejects(
      duplicateWorkflow({ home, scope: 'user', id: 'builtn' }),
      'VALIDATION',
      '(did you mean "builtin"?)',
    )
    await rejects(
      duplicateWorkflow({ home, scope: 'project', id: 'builtin' }),
      'VALIDATION',
      'needs a folder',
    )
  })

  it('saves a copy only when it validates, and never the Built-in', async () => {
    const ok = copyOf('mine', 'Mine', (w) => {
      ;(w.nodes.find((n) => n.id === 'security') as { state: string }).state = 'on'
    })
    const saved = await saveWorkflow({ home, scope: 'user', workflow: ok })
    expect(saved.compiled).toEqual({ layer: { passes: { security: { enabled: true } } } })
    const bad = copyOf('mine', 'Mine', (w) => {
      w.edges = w.edges.filter((e) => e.id !== 'e-start-depth')
    })
    const err = await saveWorkflow({ home, scope: 'user', workflow: bad }).then(
      () => undefined,
      (e: unknown) => e as DimFactoryError,
    )
    expect(err?.code).toBe('VALIDATION')
    expect(err?.message).toContain('The workflow "Mine" has')
    expect((err?.details as { issues: unknown[] }).issues.length).toBeGreaterThan(0)
    await rejects(
      saveWorkflow({ home, scope: 'user', workflow: builtinWorkflow() }),
      'VALIDATION',
      'cannot be changed',
    )
    // The file still holds the valid version.
    expect(JSON.parse(readFileSync(join(userWf(), 'mine.json'), 'utf8'))).toMatchObject({ id: 'mine' })
  })

  it('renames a copy (the id stays) and deletes copies only', async () => {
    await duplicateWorkflow({ home, scope: 'user', id: 'builtin', newId: 'mine' })
    const renamed = await renameWorkflow({ home, scope: 'user', id: 'mine', name: 'Careful' })
    expect(renamed.workflow).toMatchObject({ id: 'mine', name: 'Careful' })
    await rejects(renameWorkflow({ home, scope: 'user', id: 'builtin', name: 'X' }), 'VALIDATION')
    await rejects(renameWorkflow({ home, scope: 'project', folder, id: 'mine', name: 'X' }), 'NOT_FOUND')
    await rejects(deleteWorkflow({ home, scope: 'user', id: 'builtin' }), 'VALIDATION', 'cannot be deleted')
    await deleteWorkflow({ home, scope: 'user', id: 'mine' })
    expect(existsSync(join(userWf(), 'mine.json'))).toBe(false)
    await rejects(deleteWorkflow({ home, scope: 'user', id: 'mine' }), 'NOT_FOUND')
    await rejects(getWorkflow({ home, id: 'mine' }), 'VALIDATION', 'Unknown workflow "mine"')
  })

  it("checks the editor's workflow as it is: schema problems, rule problems, the engine", async () => {
    expect(await checkWorkflow({ id: 'x' }, { home })).toMatchObject({ engine: null })
    expect((await checkWorkflow({ id: 'x' }, { home })).issues.length).toBeGreaterThan(0)
    expect(await checkWorkflow(copyOf('mine', 'Mine'), { home })).toEqual({
      issues: [],
      engine: 'classic',
      reasons: [],
    })
    const pass = copyOf('mine', 'Mine', (w) => {
      ;(w.nodes.find((n) => n.id === 'review') as { extensions?: string }).extensions = 'passthrough'
    })
    expect((await checkWorkflow(pass, { home, scope: 'project' })).issues).toHaveLength(1)
  })
})

describe('agents', () => {
  it('lists the sixteen built-in agents, locked (the re-check internal), then the copies', async () => {
    const list = await loadAgents({ home })
    expect(list.agents.map((v) => v.agent.id)).toEqual(BUILTIN_AGENTS.map((a) => a.id))
    expect(list.agents.every((v) => v.locked && v.layer === 'builtin')).toBe(true)
    expect(list.agents.filter((v) => v.internal).map((v) => v.agent.id)).toEqual(['rechecker'])
  })

  it("duplicates an agent with its prompt's text as it resolves, into the same layer", async () => {
    const copy = await duplicateAgent({ home, scope: 'user', id: 'reviewer' })
    expect(copy).toMatchObject({
      layer: 'user',
      locked: false,
      agent: {
        id: 'reviewer-copy',
        name: 'Reviewer copy',
        role: 'review',
        basedOn: 'reviewer',
        promptTemplate: 'agent-reviewer-copy',
      },
      prompt: {
        name: 'agent-reviewer-copy',
        layer: 'user',
        path: join(home, 'prompts', 'agent-reviewer-copy.md'),
      },
    })
    expect(readFileSync(join(home, 'prompts', 'agent-reviewer-copy.md'), 'utf8')).toBe(
      readBuiltinTemplate('review'),
    )
    expect(JSON.parse(readFileSync(join(home, 'agents', 'reviewer-copy.json'), 'utf8'))).toMatchObject({
      id: 'reviewer-copy',
    })
    // A project override of the source's prompt is what the copy starts from.
    mkdirSync(join(folder, '.dimfactory', 'prompts'), { recursive: true })
    writeFileSync(join(folder, '.dimfactory', 'prompts', 'critic.md'), 'Be blunt about {{diff}}\n')
    const team = await duplicateAgent({ home, scope: 'project', folder, id: 'critic', newId: 'blunt' })
    expect(team.prompt.path).toBe(join(folder, '.dimfactory', 'prompts', 'agent-blunt.md'))
    expect(team.prompt.text).toBe('Be blunt about {{diff}}\n')
    expect(existsSync(join(folder, '.dimfactory', 'agents', 'blunt.json'))).toBe(true)
    await rejects(
      duplicateAgent({ home, scope: 'user', id: 'rechecker' }),
      'VALIDATION',
      'cannot be duplicated',
    )
    await rejects(duplicateAgent({ home, scope: 'user', id: 'reviewer', newId: 'planner' }), 'VALIDATION')
    await rejects(duplicateAgent({ home, scope: 'user', id: 'reviewer', newId: 'reviewer-copy' }), 'CONFLICT')
  })

  it('saves a copy and its prompt, refusing template errors and built-in ids', async () => {
    const agent: Agent = {
      id: 'kind',
      version: 1,
      name: 'Kind reviewer',
      role: 'review',
      promptTemplate: 'whatever',
    }
    const saved = await saveAgent({ home, scope: 'user', agent, prompt: 'Review kindly: {{diff}}' })
    expect(saved.agent.promptTemplate).toBe('agent-kind')
    expect(saved.prompt.text).toBe('Review kindly: {{diff}}')
    expect(saved.prompt.allowed).toContain('diff')
    expect(readFileSync(join(home, 'prompts', 'agent-kind.md'), 'utf8')).toBe('Review kindly: {{diff}}')
    await rejects(
      saveAgent({ home, scope: 'user', agent, prompt: 'Review {{difff}}' }),
      'VALIDATION',
      'did you mean {{diff}}',
    )
    await rejects(
      saveAgent({ home, scope: 'user', agent: { ...agent, id: 'reviewer' }, prompt: 'x' }),
      'VALIDATION',
      'Built-in agents cannot be changed',
    )
    await rejects(
      saveAgent({ home, scope: 'user', agent: { ...agent, defaults: { mode: 'autoedit' } }, prompt: 'x' }),
      'VALIDATION',
      'only reads',
    )
    const got = await getAgent({ home, id: 'kind' })
    expect(got.prompt.layer).toBe('user')
  })

  it('deletes a copy and its prompt together, never a built-in agent', async () => {
    await duplicateAgent({ home, scope: 'user', id: 'fixer', newId: 'gentle-fixer' })
    await deleteAgent({ home, scope: 'user', id: 'gentle-fixer' })
    expect(existsSync(join(home, 'agents', 'gentle-fixer.json'))).toBe(false)
    expect(existsSync(join(home, 'prompts', 'agent-gentle-fixer.md'))).toBe(false)
    await rejects(deleteAgent({ home, scope: 'user', id: 'fixer' }), 'VALIDATION', 'cannot be deleted')
    await rejects(deleteAgent({ home, scope: 'user', id: 'gentle-fixer' }), 'NOT_FOUND')
  })

  it('reports agent files that cannot be used, and a copy that claims the re-check', async () => {
    write(join(home, 'agents'), 'reviewer.json', {
      id: 'reviewer',
      version: 1,
      name: 'R',
      role: 'review',
      promptTemplate: 'review',
    })
    write(join(home, 'agents'), 'checky.json', {
      id: 'checky',
      version: 1,
      name: 'Checky',
      role: 'recheck',
      promptTemplate: 'recheck',
    })
    const list = await loadAgents({ home })
    expect(list.issues.map((i) => i.message)).toEqual([
      '"reviewer" is a built-in agent\'s id; a copy needs an id of its own',
    ])
    expect(list.agents.find((v) => v.agent.id === 'checky')?.issues).toEqual([
      'The re-check is internal: only the built-in Re-checker can do it',
    ])
  })

  it('a workflow can use a copy agent of the folder (the validator knows it)', async () => {
    await duplicateAgent({ home, scope: 'project', folder, id: 'planner', newId: 'team-planner' })
    const w = copyOf('team', 'Team', (wf) => {
      ;(wf.nodes.find((n) => n.id === 'plan') as { agent: string }).agent = 'team-planner'
    })
    write(projectWf(), 'team.json', w)
    const view = (await loadWorkflows({ home, folder })).workflows.find((v) => v.workflow.id === 'team')
    expect(view).toMatchObject({
      issues: [],
      engine: 'classic',
      compiled: { layer: { passes: { plan: { promptTemplate: 'agent-team-planner' } } } },
    })
    // Without the folder the agent is unknown.
    write(userWf(), 'team.json', w)
    expect(
      (await loadWorkflows({ home })).workflows.find((v) => v.workflow.id === 'team')?.issues,
    ).toHaveLength(1)
  })
})

describe("a run's workflow", () => {
  it('the settings files say it: project beats user, null is the Built-in', () => {
    expect(workflowSetting({})).toEqual({ id: 'builtin', source: 'none' })
    expect(workflowSetting({ user: { value: { workflow: 'mine' } } })).toEqual({ id: 'mine', source: 'user' })
    expect(
      workflowSetting({ user: { value: { workflow: 'mine' } }, project: { value: { workflow: 'team' } } }),
    ).toEqual({ id: 'team', source: 'project' })
    expect(
      workflowSetting({ user: { value: { workflow: 'mine' } }, project: { value: { workflow: null } } }),
    ).toEqual({
      id: 'builtin',
      source: 'project',
    })
  })

  it("the run's choice, then its overrides' key, then the files", () => {
    const files = { id: 'team', source: 'project' } as const
    expect(runWorkflowId('mine', { workflow: 'other' }, files)).toEqual({ id: 'mine', chosen: true })
    expect(runWorkflowId(undefined, { workflow: 'other' }, files)).toEqual({ id: 'other', chosen: true })
    expect(runWorkflowId(undefined, { workflow: null }, files)).toEqual({ id: 'builtin', chosen: true })
    expect(runWorkflowId(undefined, undefined, files)).toEqual({ id: 'team', chosen: true })
    expect(runWorkflowId(undefined, undefined, { id: 'builtin', source: 'none' })).toEqual({
      id: 'builtin',
      chosen: false,
    })
  })

  it('a classic copy gives its layer and Test-first; unknown, broken and Flow workflows are refused', async () => {
    write(
      userWf(),
      'tests-first.json',
      copyOf('tests-first', 'Tests first', (w) => {
        ;(w.nodes.find((n) => n.id === 'tests') as { state: string }).state = 'on'
        ;(w.nodes.find((n) => n.id === 'critic') as { state: string }).state = 'off'
      }),
    )
    const c = await chooseWorkflow({ home, id: 'tests-first', chosen: true })
    expect(c).toMatchObject({
      chosen: true,
      testFirst: true,
      layer: { passes: { critic: { enabled: false } } },
    })
    expect(workflowRecord(c)).toMatchObject({
      id: 'tests-first',
      name: 'Tests first',
      layer: 'user',
      engine: 'classic',
      path: join(userWf(), 'tests-first.json'),
      testFirst: true,
    })
    const builtin = await chooseWorkflow({ home, id: 'builtin', chosen: false })
    expect(builtin).toMatchObject({ chosen: false, layer: {} })
    await rejects(
      chooseWorkflow({ home, id: 'tests-frist', chosen: true }),
      'VALIDATION',
      '(did you mean "tests-first"?)',
    )
    write(
      userWf(),
      'flowing.json',
      copyOf('flowing', 'Flowing', (w) => {
        ;(w.nodes.find((n) => n.id === 'reviewers') as { rule: string }).rule = 'first'
      }),
    )
    // A workflow only the Flow engine can run is chosen for the Flow engine (no classic layer).
    expect(await chooseWorkflow({ home, id: 'flowing', chosen: true })).toMatchObject({
      engine: 'flow',
      layer: {},
    })
    write(
      userWf(),
      'broken.json',
      copyOf('broken', 'Broken', (w) => {
        w.edges = w.edges.filter((e) => e.id !== 'e-start-depth')
      }),
    )
    await rejects(
      chooseWorkflow({ home, id: 'broken', chosen: true }),
      'VALIDATION',
      'The workflow "Broken" has problems',
    )
  })
})

describe('the Split builder example', () => {
  it('a user copy with its id takes its place', async () => {
    write(userWf(), 'split-builder.json', copyOf('split-builder', 'Mine'))
    const list = await loadWorkflows({ home })
    const hits = list.workflows.filter((v) => v.workflow.id === 'split-builder')
    expect(hits.map((v) => [v.layer, v.workflow.name])).toEqual([['user', 'Mine']])
  })
})
