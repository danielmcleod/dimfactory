// Programs a repository's own git config names. A folder the user opens may come from anywhere, and git runs what its
// config says (`filter.<name>.clean`, `.smudge`, `.process`) for a plain look such as `git status`. For such a look
// the filters only the repository's config defines (its includes and config.worktree too) are turned off with `-c`;
// the user's own (system and global config: git-lfs, usually) keep their values. Nothing is spawned unless a config
// file of the repository has the word filter or include in it: every section git could read them from is named so.
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

/** `git config <args>` in the folder: its stdout ('' when nothing matched). Throws when git could not answer. */
export type ReadGitConfig = (args: readonly string[]) => Promise<string>

/** Subcommands that only look at the files or the index, and may run a filter (or a submodule's `git status`) to. */
const LOOKS: ReadonlySet<string> = new Set(['status', 'diff', 'diff-files', 'diff-index', 'ls-files'])
/** Of those, the ones that start `git status` inside each submodule, whose own config is then in charge. */
const LOOKS_IN_SUBMODULES: ReadonlySet<string> = new Set(['status', 'diff', 'diff-files', 'diff-index'])

/** Where the subcommand is in a git argv (after `-c x=y`, `-C dir` and other global options); -1 for none. */
function subcommandAt(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a === '-c' || a === '-C') i++
    else if (!a.startsWith('-')) return i
  }
  return -1
}

/** Whether this git call only looks at the folder (its filters can be turned off without changing what it writes). */
export const isLook = (args: readonly string[]): boolean => LOOKS.has(args[subcommandAt(args)] ?? '')

/**
 * The argv with submodules compared by their commit only: git would otherwise run `git status` inside each one, with
 * the filters of the submodule's own config.
 */
export function withoutSubmoduleLooks(args: readonly string[]): string[] {
  const at = subcommandAt(args)
  if (!LOOKS_IN_SUBMODULES.has(args[at] ?? '')) return [...args]
  return [...args.slice(0, at + 1), '--ignore-submodules=dirty', ...args.slice(at + 1)]
}

const readOrNull = (p: string): Promise<string | null> => readFile(p, 'utf8').catch(() => null)

/** A config file's text; one that is there and cannot be read counts as naming a filter (git is asked). */
async function configText(p: string): Promise<string> {
  try {
    return await readFile(p, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? '' : 'filter include'
  }
}

/**
 * The path a one-line git file holds (`commondir`, `.git`), from `base`. Joined as text, as git does: with a link in
 * `base`, a `..` worked out by name would be another folder.
 */
function pathIn(base: string, line: string): string {
  const to = line.replace(/[\r\n]+$/, '')
  return path.isAbsolute(to) ? to : `${base}/${to}`
}

/** The git folders a call in `dir` itself could use: its `.git` (a folder, or a file naming one), or `dir` (bare). */
async function gitDirsAt(dir: string): Promise<string[]> {
  const dot = path.join(dir, '.git')
  const out: string[] = []
  const st = await lstat(dot).catch(() => null)
  if (st !== null) {
    out.push(dot)
    const text = (await readOrNull(dot)) ?? ''
    if (text.startsWith('gitdir: ')) out.push(pathIn(dir, text.slice('gitdir: '.length)))
  }
  if ((await lstat(path.join(dir, 'HEAD')).catch(() => null)) !== null) out.push(dir)
  return out
}

/**
 * The text of every config file of every repository `cwd` could belong to (each folder up to the root: git skips a
 * `.git` that is no repository). More than git reads, never less.
 */
async function repoConfigText(cwd: string): Promise<string> {
  const dirs = new Set<string>()
  for (const start of [path.resolve(cwd), await realpath(cwd).catch(() => path.resolve(cwd))]) {
    for (let d = start; !dirs.has(d); d = path.dirname(d)) dirs.add(d)
  }
  const texts = await Promise.all(
    [...dirs].map(async (d) => {
      const parts: string[] = []
      for (const gitDir of await gitDirsAt(d)) {
        const common = await readOrNull(`${gitDir}/commondir`)
        parts.push(await configText(`${gitDir}/config`), await configText(`${gitDir}/config.worktree`))
        if (common !== null) parts.push(await configText(`${pathIn(gitDir, common)}/config`))
      }
      return parts.join('\0')
    }),
  )
  return texts.join('\0')
}

/** `git config -z --get-regexp` output as key → last value (the one git uses). */
export function parseConfigZ(out: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rec of out.split('\0')) {
    if (rec === '') continue
    const nl = rec.indexOf('\n')
    map.set(nl === -1 ? rec : rec.slice(0, nl), nl === -1 ? '' : rec.slice(nl + 1))
  }
  return map
}

/** The user's own values for `pattern`: system then global config, as `git config` reads them in this folder. */
export async function userConfig(read: ReadGitConfig, pattern: string): Promise<Map<string, string>> {
  const scope = (flag: string): Promise<string> =>
    read([flag, '--includes', '-z', '--get-regexp', pattern]).catch(() => '')
  const [system, global] = await Promise.all([scope('--system'), scope('--global')])
  return parseConfigZ(`${system}\0${global}`)
}

const FILTER_KEY = /^filter\.(.*)\.(clean|smudge|process|required)$/s

/** `-c` options that give every filter key the repository changed the user's own value back, or none. */
async function overrides(read: ReadGitConfig): Promise<string[]> {
  const all = parseConfigZ(await read(['-z', '--get-regexp', '^filter\\.']))
  if (all.size === 0) return []
  const own = await userConfig(read, '^filter\\.')
  const out: string[] = []
  for (const [key, value] of all) {
    const m = FILTER_KEY.exec(key)
    if (m === null) continue
    const mine = own.get(key) ?? (m[2] === 'required' ? 'false' : '')
    if (value === mine) continue
    // `-c` ends the name at its first `=` (git 2.17): this one could not be turned off.
    if (key.includes('=')) {
      throw new Error(`This repository's git config has a filter Dim Factory cannot turn off (${key})`)
    }
    out.push('-c', `${key}=${mine}`)
  }
  return out
}

interface Entry {
  text: string
  at: number
  args: Promise<string[]>
}
const cache = new Map<string, Entry>()
const CACHE_MAX = 200
/** How long an answer is kept while the repository's config stays the same (the user's own config may change). */
const CACHE_MS = 60_000

/**
 * The `-c` options for a look at `cwd`: [] for a repository that defines no filter of its own. `id` names the git that
 * answers. The answer is kept by the config's text; a config with an include is asked each time (the included file may
 * have changed), and calls at the same moment share one answer. Throws when the filters cannot be read or turned off.
 */
export async function repoFilterArgs(cwd: string, id: string, read: ReadGitConfig): Promise<string[]> {
  const text = await repoConfigText(cwd)
  if (!/filter|include/i.test(text)) return []
  const key = `${id}\0${cwd}`
  const known = cache.get(key)
  if (known?.text === text && Date.now() - known.at < CACHE_MS) return known.args
  const entry: Entry = { text, at: Date.now(), args: overrides(read) }
  if (cache.size >= CACHE_MAX) cache.clear()
  cache.set(key, entry)
  const drop = (): void => {
    if (cache.get(key) === entry) cache.delete(key)
  }
  if (/include/i.test(text)) entry.args.then(drop, drop)
  else entry.args.catch(drop)
  return entry.args
}
