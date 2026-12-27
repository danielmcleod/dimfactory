// Workflows and agents for the editor: `workflows.*` (list, get, save, duplicate, rename, delete, the default in the
// user or project file, the live check) and `agents.*` (list, get with the prompt, save, duplicate, delete), served
// from the stores in core/workflows/. Requests reach here already through their zod schemas; the writes are refused
// in a read-only core.
import { isAbsolute, resolve } from 'node:path'
import type { ConfigScope } from '../shared/config-schema.ts'
import type { WorkflowDefault } from '../shared/workflow.ts'
import { DimFactoryError } from './errors.ts'
import type { HandlerContext, HandlerMap } from './handlers.ts'
import { deleteAgent, duplicateAgent, getAgent, loadAgents, saveAgent } from './workflows/agents.ts'
import { chooseWorkflow, workflowSetting } from './workflows/choice.ts'
import {
  checkWorkflow,
  deleteWorkflow,
  duplicateWorkflow,
  getWorkflow,
  loadWorkflows,
  renameWorkflow,
  saveWorkflow,
} from './workflows/workflows.ts'

const absFolder = (f: string): string => (isAbsolute(f) ? f : resolve(f))

export function workflowHandlers(ctx: HandlerContext): HandlerMap {
  const place = (folder: string | undefined): { home: string; folder?: string } => ({
    home: ctx.paths.home,
    ...(folder !== undefined ? { folder: absFolder(folder) } : {}),
  })
  const writable = (): void => {
    if (ctx.readOnly) throw new DimFactoryError('FORBIDDEN', 'This Dim Factory process is read-only.')
  }
  const target = (scope: ConfigScope, folder: string | undefined): { home: string; folder?: string } => {
    writable()
    if (scope === 'project' && folder === undefined) {
      throw new DimFactoryError('VALIDATION', 'A project file needs a folder')
    }
    return place(folder)
  }
  /** The folder's default as its settings files say it now. */
  const defaultFor = async (folder: string | undefined): Promise<WorkflowDefault> => {
    const snap = await ctx.config.snapshot(folder !== undefined ? { folder: absFolder(folder) } : {})
    return workflowSetting(snap.loaded)
  }
  return {
    'workflows.list': async (req) => {
      const list = await loadWorkflows(place(req.folder))
      return { ...list, default: await defaultFor(req.folder) }
    },
    'workflows.get': (req) => getWorkflow({ ...place(req.folder), id: req.id }),
    'workflows.save': (req) =>
      saveWorkflow({ ...target(req.scope, req.folder), scope: req.scope, workflow: req.workflow }),
    'workflows.duplicate': (req) =>
      duplicateWorkflow({
        ...target(req.scope, req.folder),
        scope: req.scope,
        id: req.id,
        ...(req.newId !== undefined ? { newId: req.newId } : {}),
        ...(req.name !== undefined ? { name: req.name } : {}),
      }),
    'workflows.rename': (req) =>
      renameWorkflow({ ...target(req.scope, req.folder), scope: req.scope, id: req.id, name: req.name }),
    'workflows.delete': (req) =>
      deleteWorkflow({ ...target(req.scope, req.folder), scope: req.scope, id: req.id }),
    'workflows.setDefault': async (req) => {
      const at = target(req.scope, req.folder)
      if (req.id !== null) {
        // Only a workflow a run could use now: it exists and has no problems.
        await chooseWorkflow({ ...at, id: req.id, chosen: true })
      }
      const snap = await ctx.config.snapshot(at.folder !== undefined ? { folder: at.folder } : {})
      const file = req.scope === 'user' ? snap.loaded.user : snap.loaded.project
      const current = file?.value?.workflow
      if (req.id === null) {
        if (current !== undefined) {
          await ctx.config.patch({
            scope: req.scope,
            ...(at.folder !== undefined ? { folder: at.folder } : {}),
            ops: [{ op: 'remove', path: '/workflow' }],
          })
        }
      } else if (current !== req.id) {
        await ctx.config.patch({
          scope: req.scope,
          ...(at.folder !== undefined ? { folder: at.folder } : {}),
          ops: [{ op: 'add', path: '/workflow', value: req.id }],
        })
      }
      return defaultFor(at.folder)
    },
    'workflows.validate': (req) =>
      checkWorkflow(req.workflow, {
        ...place(req.folder),
        ...(req.scope !== undefined ? { scope: req.scope } : {}),
      }),
    'agents.list': (req) => loadAgents(place(req.folder)),
    'agents.get': (req) => getAgent({ ...place(req.folder), id: req.id }),
    'agents.save': (req) =>
      saveAgent({ ...target(req.scope, req.folder), scope: req.scope, agent: req.agent, prompt: req.prompt }),
    'agents.duplicate': (req) =>
      duplicateAgent({
        ...target(req.scope, req.folder),
        scope: req.scope,
        id: req.id,
        ...(req.newId !== undefined ? { newId: req.newId } : {}),
        ...(req.name !== undefined ? { name: req.name } : {}),
      }),
    'agents.delete': (req) => deleteAgent({ ...target(req.scope, req.folder), scope: req.scope, id: req.id }),
  }
}
