// Workflows mode (#/workflows[/<id>], `?tab=agents` for the agents): the pipeline as a graph you can copy and edit.
// Workflows tab: on the left the library or, a click away, the details (the selected node's inspector, else the
// workflow's summary; selecting a node shows them), and the open workflow's canvas across the rest of the page.
// Agents tab: the agents on the left, the open agent's editor beside them. The project folder (the composer's, else
// the last one used) decides which project copies are listed and where project copies go.
// One scroll region per screen: the page scrolls in the shell's main area; the canvas pans and zooms inside its own
// fixed box, and only the agent's prompt box scrolls inside itself.
import { useCallback, useEffect, useState } from 'react'
import type { Platform } from '@shared/ipc.ts'
import type { Workflow } from '@shared/workflow.ts'
import { getDimFactory } from '../../ipc/client.ts'
import { cn } from '../../lib/cn.ts'
import { href, navigate } from '../../lib/router.ts'
import { useAppInfo, useConfigEpoch, useProbes } from '../../state/selectors.ts'
import { composerFolderNow } from '../../state/trust.ts'
import { publishWorkflows } from '../../state/workflows.ts'
import { isAbsoluteFolder, loadLastFolder } from '../dashboard/composer-model.ts'
import { useRecentFolders } from '../dashboard/composer/FolderPicker.tsx'
import { AgentEditor, AgentLibrary } from './AgentsTab.tsx'
import { useAgentsList, useWorkflowsList } from './data.ts'
import { Library } from './Library.tsx'
import { viewById } from './model.ts'
import { WorkflowEditor } from './WorkflowEditor.tsx'

export type WorkflowsTab = 'workflows' | 'agents'

/** The left column of the Workflows tab: the library, or the details of what is selected. */
type SidePanel = 'library' | 'details'
const SIDE_LABEL: Readonly<Record<SidePanel, string>> = { library: 'Library', details: 'Details' }

function usePlatform(): Platform {
  const info = useAppInfo()
  return info?.platform ?? getDimFactory()?.platform ?? 'linux'
}

function firstFolder(): string | null {
  const f = composerFolderNow() ?? loadLastFolder()
  return f !== '' && isAbsoluteFolder(f) ? f : null
}

export function WorkflowsPage({
  id,
  tab,
  agent,
}: {
  id: string | null
  tab: WorkflowsTab
  /** The Agents tab's open agent. */
  agent?: string | null
}): React.JSX.Element {
  const epoch = useConfigEpoch()
  const [folder, setFolder] = useState<string | null>(firstFolder)
  const folders = useRecentFolders(usePlatform())
  const [writes, setWrites] = useState(0)
  const workflows = useWorkflowsList(folder, epoch + writes)
  const agents = useAgentsList(folder, epoch + writes)
  const probes = useProbes()
  const [draft, setDraft] = useState<Workflow | null>(null)
  const [side, setSide] = useState<SidePanel>('library')
  const [detailsSlot, setDetailsSlot] = useState<HTMLElement | null>(null)
  const view = viewById(workflows.value, id)

  useEffect(() => publishWorkflows(workflows.value), [workflows.value])

  const changed = useCallback((open?: string) => {
    setWrites((n) => n + 1)
    if (open !== undefined) navigate({ name: 'workflows', id: open })
  }, [])

  const tabLink = (t: WorkflowsTab, label: string): React.JSX.Element => (
    <a
      href={href({
        name: 'workflows',
        ...(id !== null ? { id } : {}),
        ...(t === 'agents' ? { query: { tab: 'agents' } } : {}),
      })}
      role="tab"
      aria-selected={tab === t}
      data-testid={`workflows-tab-${t}`}
      className={cn(
        '-mb-px inline-flex h-9 items-center border-b-2 px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring',
        tab === t
          ? 'border-primary text-foreground'
          : 'border-transparent text-muted-foreground hover:text-foreground',
      )}
    >
      {label}
    </a>
  )

  const agentList = agents.value?.agents ?? []
  const openAgent = agent ?? agentList.find((v) => !v.locked)?.agent.id ?? agentList[0]?.agent.id ?? null

  return (
    <div data-testid="workflows-page" className="flex min-w-0 flex-col gap-4 px-6 py-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold">Workflows</h1>
        <p className="text-sm text-muted-foreground">
          How a run goes, step by step. The Built-in is how Dim Factory runs a task today: duplicate it to
          change steps, agents and settings, then use your copy by default or pick it for one run.
        </p>
      </header>
      <div role="tablist" aria-label="Workflows and agents" className="flex border-b">
        {tabLink('workflows', 'Workflows')}
        {tabLink('agents', 'Agents')}
      </div>
      {tab === 'workflows' ? (
        <div className="grid min-w-0 grid-cols-[18rem_minmax(0,1fr)] gap-4 max-md:grid-cols-1">
          <div className="flex min-w-0 flex-col gap-3">
            <div
              role="tablist"
              aria-label="Library and details"
              data-testid="workflows-side-tabs"
              className="grid grid-cols-2 gap-0.5 rounded-md bg-muted p-0.5"
            >
              {(['library', 'details'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  id={`workflows-side-${p}-tab`}
                  aria-selected={side === p}
                  aria-controls={`workflows-side-${p}`}
                  data-testid={`workflows-side-${p}`}
                  onClick={() => setSide(p)}
                  className={cn(
                    'flex h-7 items-center justify-center rounded-[5px] text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    side === p
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {SIDE_LABEL[p]}
                </button>
              ))}
            </div>
            <div
              role="tabpanel"
              id="workflows-side-library"
              aria-labelledby="workflows-side-library-tab"
              hidden={side !== 'library'}
            >
              <Library
                list={workflows.value}
                error={workflows.error}
                current={view}
                draft={draft}
                folder={folder}
                folders={folders}
                onFolder={setFolder}
                onChanged={changed}
              />
            </div>
            <div
              ref={setDetailsSlot}
              role="tabpanel"
              id="workflows-side-details"
              aria-labelledby="workflows-side-details-tab"
              data-testid="workflow-details"
              hidden={side !== 'details'}
            />
          </div>
          {view !== undefined ? (
            <WorkflowEditor
              key={`${view.layer}:${view.workflow.id}:${view.sha256}`}
              view={view}
              folder={folder}
              agents={agentList}
              agentsEpoch={epoch + writes}
              probes={probes}
              onDraft={setDraft}
              onSaved={changed}
              detailsSlot={detailsSlot}
              onSelectNode={() => setSide('details')}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {workflows.error === null ? 'Loading the workflows…' : 'The workflows could not be listed.'}
            </p>
          )}
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-[15rem_minmax(0,1fr)] gap-4 max-md:grid-cols-1">
          <AgentLibrary list={agents.value} error={agents.error} selected={openAgent} />
          {openAgent !== null ? (
            <AgentEditor
              key={`${openAgent}|${folder ?? ''}`}
              id={openAgent}
              folder={folder}
              probes={probes}
              onChanged={() => setWrites((n) => n + 1)}
            />
          ) : (
            <p className="text-sm text-muted-foreground">Loading the agents…</p>
          )}
        </div>
      )}
    </div>
  )
}
