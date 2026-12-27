// The Flow engine's state, effects and events. A Flow run's state is keyed by node instance (`<node>#<n>`: the n-th
// time the node runs; a node outside a loop runs once), and an agent node's instance keeps a StepState so the
// supervisor's timers, step views and cost bookkeeping work unchanged. reduceFlow (machine.ts) is pure over these.
import type {
  AgentTemplateKind,
  AgentOutput,
  AgentRole,
  NodeKind,
  RunWorkflow,
  Workflow,
} from '../../shared/workflow.ts'
import type { AllowRule, AskDecision, AdapterSignal, NormalizedEvent, Usage } from '../../shared/events.ts'
import type { Failure, FailureCategory } from '../../shared/failure.ts'
import type { Finding } from '../../shared/findings.ts'
import type { ExtensionLevel } from '../../shared/extensions.ts'
import type { ResearchResult, ResearchRunConfig } from '../../shared/research.ts'
import type {
  AgentStep,
  CardChoiceValue,
  CardView,
  Mode,
  PassStatus,
  RunEventBody,
  RunOutcome,
  RunStatus,
  StepCost,
} from '../../shared/run.ts'
import type { ResultCode } from '../../shared/ipc.ts'
import type { LabRef } from '../../shared/lab.ts'
import type { AnswerVia } from '../../shared/run.ts'
import type {
  AskCancelReason,
  FindingInput,
  LaunchPlan,
  SessionState,
  StepState,
  VerifyResultInput,
} from '../supervisor/types.ts'
import type { NotifyKind } from '../supervisor/types.ts'

/** `<node>#<n>`. */
export type InstId = string

/** A snapshot a Flow run took (a commit in the folder's shadow, or a Best of copy's own). */
export interface FlowSnap {
  label: string
  commit: string
  tree: string
  at: number
}

/** An agent (or Best of) node's settings, resolved when the run is made. */
export interface FlowAgentConfig {
  agent: string
  agentName: string
  role: AgentRole
  /** The step its pass runs as (its role; the Quick build's is Implement). */
  step: AgentStep
  /** The prompt template's kind (its placeholders). */
  templateKind: AgentTemplateKind
  /** The resolved prompt template file. */
  template: string
  vendor: string
  model: string | null
  effort?: string
  mode: Mode
  extensions?: ExtensionLevel
  output: AgentOutput
  /** Which session it starts from: fresh, or another node's (continued; a fork starts fresh in this version). */
  session: { continue: string } | 'fresh'
}

/** A Best of node's side, resolved when the run is made. */
export interface FlowSideConfig {
  vendor: string
  model: string | null
  effort?: string
}

/** What a Flow run took from its resolved config when it was made. */
export interface FlowRunConfig {
  auto: boolean
  /** ms: an ask's answer window, the hard kill after silence, its extra time while a tool runs. */
  timeouts: { askMs: number; hardKillMs: number; toolStallMs: number }
  /** Agent and Best of nodes. */
  agents: Record<string, FlowAgentConfig>
  /** Best of nodes' sides. */
  sides: Record<string, FlowSideConfig[]>
  /** Each node with a state: on or off for this run (`auto` resolved from the settings, profile and recipe). */
  enabled: Record<string, boolean>
  /** Each loop's most rounds (a loop that names none takes the settings' Fix rounds). */
  loopMax: Record<string, number>
  /** The depth branch's way (`auto` decided when the run was made). */
  depth: 'direct' | 'full'
  /** Clarify's most questions. */
  clarifyQuestions: number
  /** Research: its lenses and whether it may search the web (absent: no research node). */
  research?: ResearchRunConfig
}

/** A Best of node's side at run time. */
export interface SideState {
  vendor: string
  model: string | null
  /** The copy's run id (`<runId>.<node>.<i>`) and folder, once made. */
  copyId: string
  copyPath?: string
  /** The copy's own snapshots: before the side ran, and after. */
  base?: FlowSnap
  end?: FlowSnap
  status: PassStatus
  step: StepState
  failure?: Failure
  /** Pick by checks: its checks passed, and how many commands failed. */
  passed?: boolean
  failed?: number
  results?: VerifyResultInput[]
  /** The files the side changed (relative paths). */
  files?: string[]
  /** A Split part: its one automatic retry is spent. */
  retried?: boolean
  /** Its copy was handed back for removal. */
  dropped?: boolean
}

/** What a running instance waits for. */
export type InstWait =
  | 'start-snap'
  | 'spawn'
  | 'retry'
  | 'end-snap'
  | 'verify'
  | 'scan'
  | 'card'
  | 'copies'
  | 'sides'
  | 'side-snaps'
  | 'side-checks'
  | 'adopt'
  | 'final-snap'
  | 'divide'
  | 'merge'
  | 'fill'
  | 'markers'

export interface NodeInst {
  id: InstId
  node: string
  /** The n-th time the node runs (1 outside a loop). */
  n: number
  /** The round of the loop it repeats in (1 outside a loop). */
  round: number
  /** The loop entry it belongs to (`<loop>@<entry>`), absent outside a loop. */
  ctx?: string
  kind: NodeKind
  status: PassStatus
  reason?: string
  pause?: 'interrupted' | 'interrupted-by-quit'
  startedAt?: number
  endedAt?: number
  /** The one automatic retry is spent. */
  retried: boolean
  /** You skipped it: the folder is being recorded as it left it, then the run goes on. */
  skipping?: boolean
  /** Best of and Split: how often it began again (its copies' names carry it, so no two attempts share one). */
  again?: number
  wait?: InstWait
  /** The request it waits on. */
  req?: string
  /** The card it waits on. */
  card?: string
  /** Agent nodes: the pass. */
  step?: StepState
  startSnap?: FlowSnap
  endSnap?: FlowSnap
  /** An agent's final answer. */
  result?: string
  failure?: Failure
  /** Done: the handles it leaves by (absent: `out`). A path not taken leaves by none (`dead`). */
  via?: string[]
  /** Skipped on a path not taken: everything after it is not taken either. */
  dead?: boolean
  /** A check's verdict and results. */
  check?: { passed: boolean; results: VerifyResultInput[] }
  /** Live results while a check runs. */
  running?: string
  /** Fix: the findings it was given (the re-check after it is asked about these). */
  given?: Finding[]
  /** Best of (its sides), and Split (its parts, then the merge copy last). */
  sides?: SideState[]
  picked?: number
  /** Split. */
  split?: SplitState
  /** A branch or loop: the way it went, and why a loop stopped. */
  took?: string
}

/** One part of a Split node, as its planner wrote it. */
export interface SplitPart {
  title: string
  goal: string
  /** The files it expects to change (a hint for the other parts, not a limit). */
  files: string[]
  /** What it must leave alone (another part's files). */
  keep: string[]
}

/** A Split node at run time: its parts (built in `sides[0..parts-1]`) and the merge. */
export interface SplitState {
  parts: SplitPart[]
  /** The planner made fewer than two parts: the whole task is one part. */
  whole?: boolean
  /** The merge copy's index in `sides` (made once the parts are merged). */
  mergeSide?: number
  /** The three-way merge: its tree (in the run's shadow), the parts merged and left out, and what conflicted. */
  merge?: {
    tree: string
    merged: number[]
    skipped: number[]
    conflicts: { part: number; paths: string[] }[]
  }
  /** The merge copy's snapshot once the merged files are in it (the merge agent starts from it). */
  mergedSnap?: FlowSnap
  /** Files that still hold conflict markers after the merge agent, or that it changed beyond the conflicts. */
  unsettled?: string[]
  /** The merge was asked again leaving the conflicting parts out. */
  skipping?: boolean
  /** Parts left out before the merge (they failed, their checks failed, or git could not merge them). */
  leftOut?: number[]
  /** Parts whose own checks failed are merged too. */
  anyway?: boolean
  /** The parts the open card is about (Keep leaves them out). */
  asking?: number[]
}

export interface LoopState {
  inst: InstId
  /** Entries so far (a loop inside another is entered again each outer round). */
  entry: number
  round: number
  max: number
  phase: 'body' | 'done'
  startedAt: number
  /** The run's spend when the loop began (its cost cap). */
  costAtStart: number
  /** Open findings when the round began (no progress: they did not drop). */
  openAtRound: number
  stop?: 'green' | 'cap' | 'budget' | 'time' | 'no-progress'
}

export interface FlowCard {
  view: CardView
  inst?: InstId
  openedAt: number
  /** What resolving it does. */
  purpose:
    'gate' | 'node-failed' | 'paused' | 'plan' | 'fix' | 'clarify' | 'research' | 'pick' | 'split-conflict'
}

export type FlowRequest =
  | {
      kind: 'snapshot'
      inst?: InstId
      edge: 'base' | 'start' | 'end' | 'side-start' | 'side-end'
      side?: number
    }
  | { kind: 'verify'; inst: InstId; side?: number }
  | { kind: 'scan'; inst: InstId }
  | { kind: 'copy'; inst: InstId; side: number }
  | { kind: 'adopt'; inst: InstId; side: number }
  | { kind: 'merge'; inst: InstId }
  | { kind: 'fill'; inst: InstId; side: number }
  | { kind: 'markers'; inst: InstId; side: number }

export interface FlowFindings {
  /** Parsed findings per producing node (its latest instance), and the checks' and the scan's. */
  bySource: Record<string, Finding[]>
  /** Ids resolved by a re-check. */
  resolved: string[]
  /**
   * The Fix gate's choice: the findings it was shown (`seen`) and those it kept (`chosen`). A finding found after it
   * is open. Absent: every open finding.
   */
  selectedIds?: { seen: string[]; chosen: string[] }
  /** The open findings, merged and numbered (F1...). */
  list: Finding[]
}

export interface FlowRunState {
  engine: 'flow'
  schemaVersion: 1
  runId: string
  displayNo: number
  folder: string
  folderKey: string
  title: string
  task: string
  brief?: string
  memory?: string
  profile: string
  createdAt: number
  workflow: RunWorkflow & { graph: Pick<Workflow, 'nodes' | 'edges'> }
  config: FlowRunConfig
  started: boolean
  lock: 'none' | 'requested' | 'held'
  status: RunStatus
  outcome?: RunOutcome
  failure?: { node: string; category: FailureCategory }
  insts: Record<InstId, NodeInst>
  /** Instances in the order they began. */
  order: InstId[]
  loops: Record<string, LoopState>
  /** Each agent node's latest output (`{{output.<node>}}`). */
  outputs: Record<string, { inst: InstId; text: string; json?: unknown }>
  /** Research's answer, and what the research card kept for Plan (`{{research}}`). */
  research?: { result?: ResearchResult; kept?: string }
  /** The plan as the plan gate left it (`{{plan}}`). */
  plan?: { text: string; original: string; edited: boolean }
  findings: FlowFindings
  /** Each check node's latest verdict. */
  checks: Record<string, { inst: InstId; passed: boolean; results: VerifyResultInput[] }>
  /** The last verify round's verdict and the folder it checked (the latest end snapshot's commit then). */
  verified?: { commit: string; passed: boolean; results: VerifyResultInput[] }
  /** The run's base (before any node changed files) and the latest editing node's end. */
  snaps: { base?: FlowSnap; latest?: FlowSnap }
  sessions: Record<string, SessionState>
  allowRules: AllowRule[]
  cards: FlowCard[]
  requests: Record<string, FlowRequest>
  /** `stream`: the last stream number per step key (an agent's events carry it as their attempt). */
  counters: { req: number; card: number; spawn: number; stream: Partial<Record<string, number>> }
  timers: Record<string, number>
  /** What every pass spent (USD; null while none was priced). */
  spentUsd: number | null
  tokens: number
  filesChanged: number
  notes: string[]
  stop?: { at: number; by: 'stop' | 'close' | 'failed' }
  quitting?: boolean
  /** The machine sleeps since then: no hard, ask or retry timer is armed until it wakes. */
  suspendedAt?: number
  endedAt?: number
  /** A Workflow Lab trial's attempt: the trial and the attempt (never applied, only compared). */
  labOf?: LabRef
  /**
   * Where the run works when it is not the folder itself: a copy of the folder's scope root written from a snapshot
   * (`<home>/worktrees/<runId>`, a Lab attempt's). Spawns, checks, snapshots and a Best of's apply all happen there;
   * the folder is never written to.
   */
  copy?: { path: string; tree: string }
}

/** A spawn's key in the controller: the instance, or `<inst>/<side>` for a Best of side. */
export function procKey(inst: InstId, side?: number): string {
  return side === undefined ? inst : `${inst}/${side}`
}

// ---- effects ------------------------------------------------------------------------------------------------------

export type FlowEffect =
  | { t: 'persist'; force: boolean }
  | { t: 'emit'; body: RunEventBody }
  | { t: 'index' }
  | { t: 'lock' }
  | { t: 'unlock' }
  | { t: 'timer'; id: string; at: number }
  | { t: 'clearTimer'; id: string }
  | {
      t: 'spawn'
      inst: InstId
      side?: number
      spawnNo: number
      /** The stream number its events carry (unique per role step in the run). */
      attempt: number
      step: AgentStep
      vendor: string
      model: string | null
      effort?: string
      mode: Mode
      launch: LaunchPlan
      /** `{{diff}}`: the snapshot commits it reads, and what to call them when one is missing. */
      diff?: { from?: string; to?: string; label: string }
      /** A Best of side or a Split part: its copy's folder. */
      cwd?: string
      /** A Split node's spawn: its planner, a part's builder (`part`), or the merge agent. */
      split?: 'divide' | 'part' | 'merge'
      part?: number
    }
  | {
      t: 'answer'
      inst: InstId
      side?: number
      spawnNo: number
      requestId: string
      decision: AskDecision
      why?: AskCancelReason
    }
  | { t: 'interrupt'; inst: InstId; side?: number; spawnNo: number }
  | { t: 'kill'; inst: InstId; side?: number; spawnNo: number }
  /** `side`: in the side's copy (its own shadow). `changedFrom`: also report the paths changed since this commit. */
  | {
      t: 'snapshot'
      req: string
      label: `flow-${string}`
      side?: { inst: InstId; i: number }
      changedFrom?: string
    }
  /** A check: the run's verify commands (in a Best of side's copy for `side`). */
  | { t: 'verify'; req: string; inst: InstId; round: `flow:${string}`; side?: number }
  /** The secret scan of the run's changes between two snapshots. */
  | { t: 'scan'; req: string; inst: InstId; from: string; to: string }
  /** A Best of side's copy of the folder at `tree`. */
  | { t: 'copy'; req: string; inst: InstId; side: number; copyId: string; tree: string }
  /** The kept side's changes written into the folder (the finalize apply). */
  | {
      t: 'adopt'
      req: string
      inst: InstId
      side: number
      copyId: string
      copyPath: string
      tree: string
      from: string
      to: string
    }
  /** Remove copies with their snapshots. No `path`: a copy that was being made when Dim Factory closed. */
  | { t: 'dropCopies'; copies: { copyId: string; path?: string }[] }
  /** Split: merge the parts' end trees three-way onto `base` (no folder is touched; the tree goes to the run's shadow). */
  | {
      t: 'merge'
      req: string
      inst: InstId
      base: string
      parts: { part: number; copyId: string; copyPath: string; tree: string }[]
      onConflict: 'markers' | 'skip'
    }
  /** Split: write the merged tree into the merge copy (made at `from`) and snapshot it there. */
  | {
      t: 'fill'
      req: string
      inst: InstId
      side: number
      copyId: string
      copyPath: string
      from: string
      to: string
    }
  /** Split: which of `paths` in the merge copy still hold conflict markers. */
  | { t: 'markers'; req: string; inst: InstId; side: number; copyPath: string; paths: string[] }
  /** Stop: cancel a check, a scan or a copy in flight (its result still follows). */
  | { t: 'abort'; req: string }
  /** runs/<id>/flow/<inst>.md: an agent node's answer. */
  | { t: 'writeOutput'; inst: InstId; text: string }
  | { t: 'notify'; kind: NotifyKind; cardId?: string; requestId?: string }
  | { t: 'sweep' }
  | { t: 'result'; code: ResultCode; message: string }

export type FlowEffectOf<T extends FlowEffect['t']> = Extract<FlowEffect, { t: T }>

// ---- events -------------------------------------------------------------------------------------------------------

export type FlowCommand =
  /** `graceMs`: how long a Deny can be undone (default: the classic runs', 3 s in the app and none elsewhere). */
  | {
      kind: 'answer'
      requestId: string
      decision: Exclude<AskDecision, 'cancel'>
      via: AnswerVia
      graceMs?: number
    }
  | { kind: 'undo-deny'; requestId: string }
  | { kind: 'card'; cardId: string; choiceId: string; input?: CardChoiceValue }
  | { kind: 'stop' }
  | { kind: 'close' }
  | { kind: 'resume' }

export type FlowEventBody =
  | { t: 'created' }
  | { t: 'lock-acquired' }
  | {
      t: 'spawned'
      inst: InstId
      side?: number
      spawnNo: number
      pid?: number
      route?: string
      argv?: string[]
      sessionId?: string
      cwd?: string
    }
  | { t: 'session-assigned'; inst: InstId; side?: number; spawnNo: number; sessionId: string; cwd?: string }
  | { t: 'adapter'; inst: InstId; side?: number; spawnNo: number; ev: NormalizedEvent }
  | { t: 'signal'; inst: InstId; side?: number; spawnNo: number; signal: AdapterSignal }
  | {
      t: 'exit'
      inst: InstId
      side?: number
      spawnNo: number
      code: number | null
      signal: string | null
      ranMs: number
      failure?: Failure
      cumulative?: Usage
    }
  | { t: 'snapshot-result'; req: string; ref: FlowSnap; changed?: string[] }
  | { t: 'snapshot-failed'; req: string; failure: Failure }
  | { t: 'verify-progress'; req: string; running?: string }
  | {
      t: 'verify-result'
      req: string
      results: VerifyResultInput[]
      findings: FindingInput[]
      failure?: Failure
    }
  | { t: 'scan-result'; req: string; findings: FindingInput[]; notes: string[]; failure?: Failure }
  | { t: 'copy-result'; req: string; path?: string; base?: FlowSnap; failure?: Failure }
  | { t: 'adopt-result'; req: string; files?: string[]; failure?: Failure }
  | {
      t: 'merge-result'
      req: string
      tree?: string
      merged?: number[]
      skipped?: number[]
      conflicts?: { part: number; paths: string[] }[]
      /** Why each skipped part was left out: the paths git could not merge. */
      left?: { part: number; paths: string[] }[]
      failure?: Failure
    }
  | { t: 'fill-result'; req: string; ref?: FlowSnap; failure?: Failure }
  | { t: 'markers-result'; req: string; paths: string[]; failure?: Failure }
  | { t: 'timer'; id: string; due: number }
  | { t: 'user'; cmd: FlowCommand }
  | { t: 'power'; state: 'suspend' | 'resume' }
  | { t: 'relaunch' }
  | { t: 'quit' }

export type FlowEvent = FlowEventBody & { at: number }

/** What reduceFlow needs from outside (pure for a given input). */
export interface FlowContext {
  /** A pass's cost at its `done` (catalog/cost.ts); absent: the vendor's own figure, or none. */
  cost?: (i: {
    step: AgentStep
    vendor: string
    model: string | null
    usage: Usage
    usageApprox: boolean
    at: number
  }) => StepCost
}

export interface FlowReduction {
  state: FlowRunState
  effects: FlowEffect[]
  /** A transition: the controller makes events.jsonl and run.json durable before any effect runs. */
  transition: boolean
}
