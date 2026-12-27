// A Split node's prompts: the planner's (divide the task into parts that can be built at the same time, answered as
// one JSON block), the part a builder is given (added after its own Implement prompt: its part, and the other parts it
// must leave alone), and the merge agent's (settle the files two parts both changed, and change nothing else). Pure.
import type { SplitNode } from '../../shared/workflow.ts'
import type { FlowRunState, NodeInst, SplitPart } from './types.ts'

const list = (xs: readonly string[]): string => (xs.length > 0 ? xs.join(', ') : 'not named')

/** The planner's prompt: the task, the brief and plan when there are any, the rules, and the answer's shape. */
export function dividePrompt(
  s: Pick<FlowRunState, 'task' | 'brief' | 'plan' | 'memory'>,
  node: SplitNode,
): string {
  return [
    'Divide this task into parts that separate builders can build at the same time, each in its own copy of the',
    'project. Their changes are merged afterwards, so parts that change the same lines of the same file will conflict.',
    'Read the project to see how it is laid out. Do not change any file.',
    '',
    '## Task',
    s.task,
    ...(s.brief !== undefined && s.brief.trim() !== '' ? ['', '## Brief', s.brief] : []),
    ...(s.plan !== undefined && s.plan.text.trim() !== '' ? ['', '## Plan', s.plan.text] : []),
    ...(s.memory !== undefined && s.memory.trim() !== '' ? ['', '## Project notes', s.memory] : []),
    '',
    '## Rules',
    `- Make 2 to ${node.maxParts} parts. A small task, or one where every change touches the same file, is one part:`,
    '  then answer with a single part.',
    '- Each part can be built and makes sense without the others being built yet.',
    '- No two parts change the same file where it can be avoided. A file several parts need (a router, a list of',
    '  dependencies, a shared type) belongs to one part; the others list it under "keep".',
    "- A part's goal says what to build in plain words, with enough detail for someone who has not seen the task.",
    '',
    '## Answer',
    'Answer with exactly one ```json fenced block and nothing else after it:',
    '```json',
    '{ "parts": [ { "title": "short name", "goal": "what to build", "files": ["path/it/changes"], "keep": ["path/it/must/not/change"] } ] }',
    '```',
  ].join('\n')
}

/** Added after a part's builder prompt: its own part, and what the other parts change. */
export function partBlock(parts: readonly SplitPart[], i: number): string {
  const own = parts[i]
  if (own === undefined) return ''
  if (parts.length === 1) return ''
  const others = parts.map((p, n) => ({ p, n })).filter(({ n }) => n !== i)
  return [
    '',
    '## Your part',
    `You build part ${i + 1} of ${parts.length}: ${own.title}.`,
    own.goal,
    `Files you are expected to change: ${list(own.files)}.`,
    ...(own.keep.length > 0 ? [`Do not change: ${list(own.keep)}.`] : []),
    '',
    'Other builders are building the other parts at the same time, in their own copies; the parts are merged',
    'afterwards. Build only your part. Do not change the files the other parts change unless your part cannot work',
    'without it, and then change as little as you can. Do not start servers on fixed ports.',
    ...others.map(({ p, n }) => `- Part ${n + 1}, ${p.title}: ${p.goal} (files: ${list(p.files)})`),
  ].join('\n')
}

/** The merge agent's prompt: the conflicted files, each part's goal, and the one rule. */
export function mergePrompt(s: Pick<FlowRunState, 'task'>, inst: Pick<NodeInst, 'split'>): string {
  const sp = inst.split
  const conflicts = sp?.merge?.conflicts ?? []
  const parts = sp?.parts ?? []
  const paths = [...new Set(conflicts.flatMap((c) => c.paths))]
  return [
    'Several builders built parts of one task at the same time, and their changes were merged. Some files were',
    'changed by more than one part, and git left conflict markers in them (lines starting with <<<<<<<, ======= and',
    '>>>>>>>). Settle each conflict so the file keeps what every part meant to do, and remove every marker.',
    'A listed file without markers was renamed, deleted or replaced by one part and changed by another (a file two',
    'parts renamed differently is there under both names): keep one version with the changes of every part.',
    '',
    '## Task',
    s.task,
    '',
    '## Parts',
    ...parts.map((p, n) => `- Part ${n + 1}, ${p.title}: ${p.goal}`),
    '',
    '## Files with conflicts',
    ...paths.map((p) => `- ${p}`),
    '',
    '## Rules',
    '- Change only the files listed above. A change to any other file fails the merge.',
    "- Keep both sides' intent; do not drop a part's work to make the conflict go away.",
    '- When you are done, no file above holds a conflict marker.',
  ].join('\n')
}
