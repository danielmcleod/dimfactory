// Fixtures for the Workflows mode tests: core's views of the Built-in and a few copies (classic, Flow, broken), the
// agents list, and a page wrapper that follows the hash like App does.
import { BUILTIN_AGENTS, builtinWorkflow } from '@shared/workflow.ts'
import type {
  AgentDetail,
  AgentView,
  AgentsList,
  Workflow,
  WorkflowIssue,
  WorkflowView,
  WorkflowsList,
} from '@shared/workflow.ts'
import { useRoute } from '@renderer/lib/router.ts'
import { WorkflowsPage } from '@renderer/pages/workflows/WorkflowsPage.tsx'

export const FOLDER = 'C:\\work\\repo'
export const SHA = 'a'.repeat(64)

export function copyOf(id: string, name: string, change?: (w: Workflow) => void): Workflow {
  const w: Workflow = { ...builtinWorkflow(), id, name, basedOn: 'builtin' }
  change?.(w)
  return w
}

export function view(workflow: Workflow, over: Partial<Omit<WorkflowView, 'workflow'>> = {}): WorkflowView {
  const builtin = workflow.id === 'builtin'
  return {
    workflow,
    layer: builtin ? 'builtin' : 'user',
    path: builtin ? null : `C:\\home\\workflows\\${workflow.id}.json`,
    sha256: SHA,
    locked: builtin,
    issues: [],
    engine: 'classic',
    reasons: [],
    ...over,
  }
}

export const BUILTIN = view(builtinWorkflow())
export const CAREFUL = view(copyOf('careful', 'Careful'))
export const FLOWING = view(
  copyOf('flowing', 'Flowing', (w) => {
    w.nodes.push({
      id: 'tone',
      kind: 'agent',
      agent: 'reviewer',
      state: 'auto',
      output: 'findings',
      label: 'tone check',
      position: { x: 0, y: 400 },
    })
    w.edges.push({ id: 'a', from: 'explain', to: 'tone' }, { id: 'b', from: 'tone', to: 'end' })
  }),
  { engine: 'flow', reasons: ["Custom agent node 'tone check'"] },
)
export const BROKEN_ISSUE: WorkflowIssue = { nodeId: 'plan', message: 'Plan never reaches an End' }
export const BROKEN = view(copyOf('broken', 'Broken'), {
  layer: 'project',
  path: `${FOLDER}\\.dimfactory\\workflows\\broken.json`,
  issues: [BROKEN_ISSUE],
})

export function workflowsList(
  copies: WorkflowView[] = [CAREFUL, FLOWING, BROKEN],
  over: Partial<WorkflowsList> = {},
): WorkflowsList {
  return {
    workflows: [BUILTIN, ...copies],
    issues: [],
    dirs: { user: 'C:\\home\\workflows', project: `${FOLDER}\\.dimfactory\\workflows` },
    default: { id: 'builtin', source: 'none' },
    ...over,
  }
}

export function agentView(a: AgentView['agent'], over: Partial<Omit<AgentView, 'agent'>> = {}): AgentView {
  const builtin = BUILTIN_AGENTS.some((b) => b.id === a.id)
  return {
    agent: a,
    layer: builtin ? 'builtin' : 'user',
    path: builtin ? null : `C:\\home\\agents\\${a.id}.json`,
    locked: builtin,
    internal: a.id === 'rechecker',
    issues: [],
    ...over,
  }
}

export const TEAM_REVIEWER = agentView({
  id: 'team-reviewer',
  version: 1,
  name: 'Team reviewer',
  description: 'Reviews like the team does',
  role: 'review',
  basedOn: 'reviewer',
  promptTemplate: 'agent-team-reviewer',
})

export function agentsList(copies: AgentView[] = [TEAM_REVIEWER]): AgentsList {
  return {
    agents: [...BUILTIN_AGENTS.map((a) => agentView(a)), ...copies],
    issues: [],
    dirs: { user: 'C:\\home\\agents', project: null },
  }
}

export function agentDetail(v: AgentView, text = 'Review {{task}} carefully.\n'): AgentDetail {
  return {
    ...v,
    prompt: {
      name: v.agent.promptTemplate,
      text,
      layer: v.layer,
      path: v.path ?? `builtin/${v.agent.promptTemplate}.md`,
      issues: [],
      allowed: ['task', 'plan', 'diff'],
    },
  }
}

/** The page as App routes it. */
export function Routed(): React.JSX.Element {
  const r = useRoute()
  if (r.name !== 'workflows') return <p data-testid={`page-${r.name}`}>{r.name}</p>
  return (
    <WorkflowsPage
      id={r.id ?? null}
      tab={r.query['tab'] === 'agents' ? 'agents' : 'workflows'}
      agent={r.query['agent'] ?? null}
    />
  )
}
