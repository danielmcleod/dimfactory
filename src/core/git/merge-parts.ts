// A Split node's merge: several parts built in their own copies from one base tree, merged three-way into one tree
// without touching any folder. Part 1 is merged with part 2 against the base, the result with part 3, and so on.
//
// Where things are. Each part's end tree is in its own copy's shadow, so the parts are in different object stores.
// The merges run in a scratch repository made for this call (a temporary folder; its refs only label the sides of
// a conflict) whose object store is the run's shadow (`GIT_OBJECT_DIRECTORY`), with every part's store as an
// alternate (`GIT_ALTERNATE_OBJECT_DIRECTORIES`, as match/compare.ts reads two stores). What a merge writes (merged
// blobs, trees, the commits wrapping each tree) lands in the run's shadow. A file a part added and nobody else
// touched is still only in that part's store, so at the end the objects of the merged tree the run's shadow lacks are
// packed into it (`pack-objects`, one pack). Alternates are used only while merging, never written to a config: the
// parts' copies are deleted afterwards, and the merged tree must be readable from the run's shadow alone (a copy is
// then made at it with createSnapshotCopy).
//
// Nothing refers to the merged tree in the run's shadow: the caller uses it while its run holds the folder, as shadow
// collection (`gc --prune=now`, shadow.ts gcIfIdle) runs only when no run has used the folder for a while.
//
// Conflicts. A text conflict is kept in the tree as ordinary text with conflict markers (diff3 style, sides labelled
// with the part ids and the base as `base`), in the file's own line endings. Binary, mode, modify/delete, rename and
// file/directory conflicts keep the result git writes for them (for a binary file, the version merged so far; for
// modify/delete, the modified file; for a file two parts renamed differently, both new names) and are reported with `markers: false`. With onConflict 'skip', a part that
// conflicts is left out whole. Needs git 2.40 or later (`merge-tree --write-tree --merge-base`).
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compareGitVersion, gitVersion, runGit, splitNul } from './exec.ts'
import type { GitResult, GitRunOptions } from './exec.ts'
import { SHADOW_IDENTITY } from './shadow.ts'

/** Oldest git that can merge parts: `merge-tree --write-tree` with `--merge-base` (2.40). */
export const MERGE_PARTS_MIN_GIT = { major: 2, minor: 40, patch: 0 } as const

const BIG_OUTPUT = 256 * 1024 * 1024
const MERGE_TIMEOUT_MS = 5 * 60_000
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
/** A fixed date for the commits that wrap each tree: the same merge writes the same objects. */
const FIXED_DATE = '1700000000 +0000'

export interface MergePart {
  id: string
  /** The part's copy's shadow repository (its objects are read as an alternate store). */
  gitDir: string
  /** The part's end tree. */
  tree: string
}

/** One conflicted path of one part. */
export interface MergeConflictDetail {
  path: string
  /** `text`: a content conflict with markers; `binary`: a file git cannot merge as text; `other`: the rest. */
  kind: 'text' | 'binary' | 'other'
  /** git's conflict types for the path, as merge-tree names them (`contents`, `binary`, `modify/delete`, ...). */
  types: string[]
  /** The file in the merged tree carries conflict markers a later agent can edit. */
  markers: boolean
}

export interface MergePartConflict {
  part: string
  /** The paths that conflicted when this part was merged in, sorted. */
  paths: string[]
  details: MergeConflictDetail[]
  /** The part was left out because of these conflicts (it is in `skipped`, not `merged`). */
  skipped: boolean
}

export interface MergePartsResult {
  /** The merged tree; it and all its objects are in `into`'s object store. */
  tree: string
  /** Part ids merged, in the order used. */
  merged: string[]
  /** Per part that conflicted, in merge order: the paths that conflicted when it was merged in. */
  conflicts: MergePartConflict[]
  /** Parts left out (onConflict 'skip', or a conflict git wrote no result for), in merge order. */
  skipped: string[]
  /** The order the parts were taken in (merged and skipped). */
  order: string[]
  /** Changed files per part against the base (what fewest-first sorts by). */
  changedFiles: Record<string, number>
}

export interface MergePartsOptions {
  /** The run's shadow gitDir: the merged tree's objects go here. */
  into: string
  /** The base tree every part started from (in `into`). */
  base: string
  parts: readonly MergePart[]
  /** markers: keep a text conflict (with markers) in the tree and report it; skip: leave that part out. */
  onConflict: 'markers' | 'skip'
  /** Default fewest-first: parts with fewer changed files merged first (ties keep the given order). */
  order?: 'fewest-first' | 'given'
  timeoutMs?: number
}

export type MergePartsErrorKind = 'git-too-old' | 'invalid' | 'missing' | 'git'

export class MergePartsError extends Error {
  readonly kind: MergePartsErrorKind
  constructor(kind: MergePartsErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'MergePartsError'
    this.kind = kind
  }
}

export function isMergePartsError(err: unknown): err is MergePartsError {
  return err instanceof MergePartsError
}

/** Whether the configured git can merge parts (2.40 or later). */
export async function canMergeParts(): Promise<boolean> {
  const v = await gitVersion().catch(() => null)
  return v !== null && compareGitVersion(v, MERGE_PARTS_MIN_GIT) >= 0
}

/** The merge order: `given`, or fewest changed files first (a stable sort, so ties keep the given order). */
export function orderParts<T extends { id: string }>(
  parts: readonly T[],
  changed: Readonly<Record<string, number>>,
  order: 'fewest-first' | 'given' = 'fewest-first',
): T[] {
  if (order === 'given') return [...parts]
  return parts
    .map((p, i) => ({ p, i, n: changed[p.id] ?? 0 }))
    .sort((a, b) => a.n - b.n || a.i - b.i)
    .map((x) => x.p)
}

/**
 * Conflict-marker labels for the parts: the id when it can name a ref (letters, digits, `_`, `-`, `.` between
 * them), otherwise `part-<n>`; never `base`, never a hex string git could read as an object id, never twice.
 */
export function partLabels(ids: readonly string[]): string[] {
  const used = new Set(['base'])
  return ids.map((id, i) => {
    let clean = id
      .replace(/[^A-Za-z0-9_.-]+/g, '-')
      .replace(/\.{2,}/g, '.')
      .slice(0, 48)
    for (let prev = ''; prev !== clean;) {
      prev = clean
      clean = clean.replace(/^[-.]+|[-.]+$/g, '').replace(/\.lock$/i, '')
    }
    // A hex string could name an object, and HEAD-like names are git's own.
    const unusable = clean === '' || /^[0-9a-f]{4,}$/i.test(clean) || /^[A-Z_]*HEAD$/i.test(clean)
    let label = unusable ? `part-${i + 1}` : clean
    if (used.has(label.toLowerCase())) {
      let n = 2
      while (used.has(`${label}-${n}`.toLowerCase())) n += 1
      label = `${label}-${n}`
    }
    used.add(label.toLowerCase())
    return label
  })
}

interface ParsedMerge {
  tree: string
  /** Paths with a stage entry (conflicted file info). */
  staged: Map<string, Set<number>>
  /** Conflict types per path, from the messages (`CONFLICT (<type>)`). */
  types: Map<string, Set<string>>
}

/** `merge-tree --write-tree -z` output: the tree, the conflicted stage entries, then the messages. */
export function parseMergeTree(stdout: string): ParsedMerge {
  const fields = splitNul(stdout)
  const tree = fields[0]?.trim() ?? ''
  const staged = new Map<string, Set<number>>()
  const types = new Map<string, Set<string>>()
  let i = 1
  for (; i < fields.length; i += 1) {
    const f = fields[i] as string
    const m = /^\d{6} [0-9a-f]+ ([123])\t([\s\S]*)$/.exec(f)
    if (m === null) break
    const p = m[2] as string
    let s = staged.get(p)
    if (s === undefined) staged.set(p, (s = new Set()))
    s.add(Number(m[1]))
  }
  if (fields[i] === '') i += 1
  // Messages: <count> NUL <path>... NUL <type> NUL <message> NUL.
  while (i < fields.length) {
    const count = Number(fields[i])
    if (!Number.isInteger(count) || count < 0) break
    const paths = fields.slice(i + 1, i + 1 + count)
    const type = fields[i + 1 + count] ?? ''
    i += count + 3
    const m = /^CONFLICT \((.+)\)$/.exec(type)
    if (m === null) continue
    for (const p of paths) {
      let s = types.get(p)
      if (s === undefined) types.set(p, (s = new Set()))
      s.add(m[1] as string)
    }
  }
  return { tree, staged, types }
}

/** The conflicted paths of one merge, with their kind (a path only in a stage entry counts as `other`). */
export function conflictDetails(parsed: ParsedMerge): MergeConflictDetail[] {
  const paths = new Set([...parsed.staged.keys(), ...parsed.types.keys()])
  return [...paths]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((p) => {
      const types = [...(parsed.types.get(p) ?? [])].sort()
      const binary = types.includes('binary')
      const textOnly = types.length > 0 && types.every((t) => t === 'contents')
      const kind = binary ? 'binary' : textOnly ? 'text' : 'other'
      return { path: p, kind, types, markers: kind === 'text' }
    })
}

/** The parts' object stores, for `GIT_ALTERNATE_OBJECT_DIRECTORIES` (`;` on Windows, `:` elsewhere). */
function alternates(parts: readonly MergePart[]): string {
  const dirs = [...new Set(parts.map((p) => path.resolve(p.gitDir, 'objects')))]
  return dirs.join(path.delimiter)
}

/** Merge the parts' trees into one, in `into`'s object store. See the file header for how. */
export async function mergeParts(o: MergePartsOptions): Promise<MergePartsResult> {
  const into = path.resolve(o.into)
  const base = o.base.trim()
  if (!SHA.test(base)) throw new MergePartsError('invalid', `The base is not a tree id: ${o.base}`)
  const ids = new Set<string>()
  for (const p of o.parts) {
    if (p.id === '' || ids.has(p.id))
      throw new MergePartsError('invalid', `Part ids must be unique: "${p.id}"`)
    ids.add(p.id)
    if (!SHA.test(p.tree))
      throw new MergePartsError('invalid', `Part ${p.id}'s result is not a tree id: ${p.tree}`)
  }
  const v = await gitVersion().catch((err: unknown) => {
    throw new MergePartsError(
      'git',
      `git could not be run: ${err instanceof Error ? err.message : String(err)}`,
      {
        cause: err,
      },
    )
  })
  if (compareGitVersion(v, MERGE_PARTS_MIN_GIT) < 0) {
    throw new MergePartsError(
      'git-too-old',
      `Merging the parts needs git 2.40 or later; this is ${v.raw}. Update git, then run it again.`,
    )
  }
  for (const dir of [into, ...o.parts.map((p) => path.resolve(p.gitDir))]) {
    const objects = await stat(path.join(dir, 'objects')).catch(() => null)
    if (objects?.isDirectory() !== true) {
      throw new MergePartsError('missing', `The repository ${dir} is not there any more.`)
    }
  }

  const scratch = await mkdtemp(path.join(tmpdir(), 'dimf-merge-'))
  const timeoutMs = o.timeoutMs ?? MERGE_TIMEOUT_MS
  const mergeEnv: Record<string, string> = {
    GIT_DIR: scratch,
    GIT_OBJECT_DIRECTORY: path.join(into, 'objects'),
    ...(o.parts.length > 0 ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates(o.parts) } : {}),
    GIT_AUTHOR_NAME: SHADOW_IDENTITY.name,
    GIT_AUTHOR_EMAIL: SHADOW_IDENTITY.email,
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_NAME: SHADOW_IDENTITY.name,
    GIT_COMMITTER_EMAIL: SHADOW_IDENTITY.email,
    GIT_COMMITTER_DATE: FIXED_DATE,
  }
  const git = (args: readonly string[], extra: Omit<GitRunOptions, 'cwd'> = {}): Promise<GitResult> =>
    runGit(args, {
      timeoutMs,
      category: 'snapshot_failed',
      ...extra,
      cwd: scratch,
      env: { ...mergeEnv, ...extra.env },
    })
  const wrap = (err: unknown, what: string): MergePartsError =>
    err instanceof MergePartsError
      ? err
      : new MergePartsError('git', `${what}: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        })

  try {
    // The scratch repository takes the run shadow's object format.
    const format = await runGit(['rev-parse', '--show-object-format'], {
      cwd: scratch,
      env: { GIT_DIR: into },
      category: 'snapshot_failed',
    }).then(
      (r) => r.stdout.trim() || 'sha1',
      () => 'sha1',
    )
    await runGit(['init', '--bare', '-q', `--object-format=${format}`, scratch], {
      cwd: scratch,
      category: 'snapshot_failed',
    }).catch((err: unknown) => {
      throw wrap(err, 'The merge could not start')
    })

    // Every tree is there before anything is merged.
    const wanted = [base, ...o.parts.map((p) => p.tree)]
    const check = await git(['cat-file', '--batch-check'], { stdin: `${wanted.join('\n')}\n` }).catch(
      (err: unknown) => {
        throw wrap(err, 'The parts could not be read')
      },
    )
    const lines = check.stdout.split(/\r?\n/).filter((l) => l !== '')
    wanted.forEach((id, k) => {
      const line = lines[k] ?? ''
      if (!line.startsWith(`${id} tree `)) {
        const who = k === 0 ? 'The base' : `Part ${o.parts[k - 1]?.id ?? ''}'s result`
        throw new MergePartsError('missing', `${who} (${id}) is not a tree in its repository any more.`)
      }
    })

    const changedFiles: Record<string, number> = {}
    for (const p of o.parts) {
      const r = await git(['diff-tree', '-r', '-z', '--no-renames', '--name-only', base, p.tree], {
        maxBytes: BIG_OUTPUT,
      }).catch((err: unknown) => {
        throw wrap(err, `Part ${p.id}'s changes could not be listed`)
      })
      changedFiles[p.id] = splitNul(r.stdout).length
    }
    const ordered = orderParts(o.parts, changedFiles, o.order ?? 'fewest-first')
    const labels = partLabels(ordered.map((p) => p.id))

    // A branch per side (a commit wrapping the tree): merge-tree labels a conflict's sides with the names it is given.
    const branch = async (name: string, tree: string): Promise<void> => {
      const c = await git(['commit-tree', '-m', name, tree])
      await git(['update-ref', `refs/heads/${name}`, c.stdout.trim()])
    }
    await branch('base', base).catch((err: unknown) => {
      throw wrap(err, 'The merge could not start')
    })

    const merged: string[] = []
    const mergedLabels: string[] = []
    const skipped: string[] = []
    const conflicts: MergePartConflict[] = []
    let current = base
    let currentLabel = 'base'
    // The result so far takes the part: its branch is named after every part in it (`p1+p2`), the label a later
    // conflict shows for this side.
    const keep = async (part: MergePart, label: string, tree: string): Promise<void> => {
      merged.push(part.id)
      mergedLabels.push(label)
      current = tree
      currentLabel = mergedLabels.join('+')
      await branch(currentLabel, current).catch((err: unknown) => {
        throw wrap(err, 'The merged result could not be kept')
      })
    }
    for (const [k, part] of ordered.entries()) {
      const label = labels[k] as string
      if (merged.length === 0) {
        // The first part is the result so far: nothing to merge it with.
        await keep(part, label, part.tree)
        continue
      }
      await branch(label, part.tree).catch((err: unknown) => {
        throw wrap(err, `Part ${part.id} could not be read`)
      })
      const r = await git(
        [
          '-c',
          'merge.conflictStyle=diff3',
          '-c',
          'merge.renormalize=false',
          '-c',
          'core.autocrlf=false',
          'merge-tree',
          '--write-tree',
          '-z',
          '--merge-base=base',
          currentLabel,
          label,
        ],
        { okCodes: [0, 1], maxBytes: BIG_OUTPUT },
      ).catch((err: unknown) => {
        throw wrap(err, `Part ${part.id} could not be merged`)
      })
      const parsed = parseMergeTree(r.stdout)
      if (!SHA.test(parsed.tree)) {
        throw new MergePartsError('git', `Part ${part.id} could not be merged: git gave no tree.`)
      }
      const found = r.code === 1 ? conflictDetails(parsed) : []
      if (found.length === 0) {
        await keep(part, label, parsed.tree)
        continue
      }
      // A conflicted path git wrote nothing for cannot be edited later: the part is left out even with markers.
      const present = await presentPaths(git, parsed.tree, found)
      const unwritten = found.some((d) => !present.has(d.path) && !renamedAway(d, found, present))
      const skip = o.onConflict === 'skip' || unwritten
      conflicts.push({ part: part.id, paths: found.map((d) => d.path), details: found, skipped: skip })
      if (skip) {
        skipped.push(part.id)
        continue
      }
      await keep(part, label, parsed.tree)
    }

    await copyMissingObjects(git, into, current, timeoutMs).catch((err: unknown) => {
      throw wrap(err, 'The merged result could not be written to the run')
    })
    return { tree: current, merged, conflicts, skipped, order: ordered.map((p) => p.id), changedFiles }
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The old name of a file two parts renamed differently: nothing is written there, but both new names are, so no work is
 * lost and whoever settles the conflict keeps one.
 */
function renamedAway(
  d: MergeConflictDetail,
  found: readonly MergeConflictDetail[],
  present: ReadonlySet<string>,
): boolean {
  const renamed = (x: MergeConflictDetail): boolean => x.types.includes('rename/rename')
  return (
    d.types.length === 1 &&
    renamed(d) &&
    found.filter((x) => x !== d && renamed(x) && present.has(x.path)).length >= 2
  )
}

type Git = (args: readonly string[], extra?: Omit<GitRunOptions, 'cwd'>) => Promise<GitResult>

/** Which of the conflicted paths have an entry in the merged tree. */
async function presentPaths(
  git: Git,
  tree: string,
  found: readonly MergeConflictDetail[],
): Promise<Set<string>> {
  // `-t`: a folder left at a conflicted path (file/directory) is listed too, not only the files in it.
  const r = await git(['ls-tree', '-r', '-t', '-z', '--name-only', tree, '--', ...found.map((d) => d.path)], {
    literalPathspecs: true,
    maxBytes: BIG_OUTPUT,
  })
  return new Set(splitNul(r.stdout))
}

/**
 * Pack into `into` every object of `tree` that `into` cannot read on its own (no alternates): files and folders a
 * part added that no merge rewrote. One `pack-objects` writes the pack and its index straight into `into`'s pack
 * folder.
 */
async function copyMissingObjects(git: Git, into: string, tree: string, timeoutMs: number): Promise<number> {
  const all = await git(['rev-list', '--objects', '--no-object-names', tree], { maxBytes: BIG_OUTPUT })
  const ids = all.stdout.split(/\r?\n/).filter((l) => SHA.test(l))
  if (ids.length === 0) return 0
  // `into` alone: no scratch repository, no alternates.
  const alone = await runGit(['cat-file', '--batch-check'], {
    cwd: into,
    env: { GIT_DIR: into },
    stdin: `${ids.join('\n')}\n`,
    maxBytes: BIG_OUTPUT,
    timeoutMs,
    category: 'snapshot_failed',
  })
  const missing = alone.stdout
    .split(/\r?\n/)
    .filter((l) => / missing$/.test(l))
    .map((l) => l.split(' ')[0] as string)
  if (missing.length === 0) return 0
  await git(['pack-objects', '-q', path.join(into, 'objects', 'pack', 'pack')], {
    stdin: `${missing.join('\n')}\n`,
    maxBytes: BIG_OUTPUT,
  })
  return missing.length
}
