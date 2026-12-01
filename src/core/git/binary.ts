// Which file a git call spawns. On Windows, Git for Windows' `cmd\git.exe` (and `bin\git.exe`) is a launcher: it
// sets up the environment and starts `<root>\mingw64\bin\git.exe` as a second process, which costs about 15 ms on
// every call. When the configured git is that launcher and the real binary is beside it, the binary is spawned
// directly. The launcher's environment is kept: the binary's own folder and `usr\bin` (sh for hooks, gpg for signed
// commits, ssh for pushes) go first on the child's PATH, as the launcher puts them; MSYSTEM, PLINK_PROTOCOL and
// HOME are set by git.exe itself when they are missing. Anything else (a shim, another install layout, POSIX) is
// spawned as configured.
import { statSync } from 'node:fs'
import { win32 } from 'node:path'
import { getEnv } from '../proc/env.ts'
import type { EnvInput } from '../proc/env.ts'
import { splitPathList } from '../proc/path-env.ts'

export interface GitBinary {
  /** The file to spawn. */
  executable: string
  /** Folders to put first on the child's PATH (empty when the configured git is spawned as it is). */
  pathPrepend: string[]
}

/** The folders under a Git for Windows root that hold the real git.exe (x64, ARM64, 32-bit). */
const BINARY_DIRS = ['mingw64', 'clangarm64', 'mingw32'] as const

const isFileSync = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** `<root>\<mingw64>\bin\git.exe` for the launcher `<root>\cmd\git.exe` or `<root>\bin\git.exe`, when it exists. */
export function directGitBinary(
  launcher: string,
  isFile: (p: string) => boolean = isFileSync,
): GitBinary | null {
  const dir = win32.dirname(launcher)
  const folder = win32.basename(dir).toLowerCase()
  if (win32.basename(launcher).toLowerCase() !== 'git.exe' || (folder !== 'cmd' && folder !== 'bin'))
    return null
  const root = win32.dirname(dir)
  for (const name of BINARY_DIRS) {
    const bin = win32.join(root, name, 'bin')
    const exe = win32.join(bin, 'git.exe')
    if (isFile(exe)) return { executable: exe, pathPrepend: [bin, win32.join(root, 'usr', 'bin')] }
  }
  return null
}

/**
 * The git a bare name finds as the spawn does on win32 (libuv: each PATH folder in order, `.com` then `.exe`;
 * never `.cmd` or `.bat`).
 */
function firstOnPath(name: string, pathValue: string, isFile: (p: string) => boolean): string | undefined {
  const exts = /\.(?:exe|com)$/i.test(name) ? [''] : ['.com', '.exe']
  for (const dir of splitPathList(pathValue, 'win32')) {
    if (!win32.isAbsolute(dir)) continue
    for (const ext of exts) {
      const candidate = win32.join(dir, name + ext)
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

export interface ResolveGitBinaryOptions {
  platform?: NodeJS.Platform
  /** The PATH the child gets (the bare name is looked up on it). */
  pathValue?: string | undefined
  isFile?: (p: string) => boolean
}

/** The file to spawn for the configured git `executable` (an absolute path or a bare name). */
export function resolveGitBinary(executable: string, o: ResolveGitBinaryOptions = {}): GitBinary {
  const plain: GitBinary = { executable, pathPrepend: [] }
  if ((o.platform ?? process.platform) !== 'win32') return plain
  const isFile = o.isFile ?? isFileSync
  const launcher = win32.isAbsolute(executable)
    ? executable
    : /^git(?:\.exe)?$/i.test(executable)
      ? firstOnPath(executable, o.pathValue ?? '', isFile)
      : undefined
  if (launcher === undefined) return plain
  return directGitBinary(launcher, isFile) ?? plain
}

const cache = new Map<string, GitBinary>()

/** resolveGitBinary for the current settings, cached per executable and PATH; `fallback` forgets a binary that failed. */
export function gitBinaryFor(
  executable: string,
  pathValue: string | undefined,
  o: { fallback?: boolean } = {},
): GitBinary {
  const key = `${executable}\0${pathValue ?? ''}`
  if (o.fallback === true) {
    const plain: GitBinary = { executable, pathPrepend: [] }
    cache.set(key, plain)
    return plain
  }
  let hit = cache.get(key)
  if (hit === undefined) {
    hit = resolveGitBinary(executable, { pathValue })
    cache.set(key, hit)
  }
  return hit
}

/** The PATH a git child gets before any prepend: the resolved PATH, else the base env's. */
export function gitPathValue(path: string | undefined, baseEnv: EnvInput): string | undefined {
  return path ?? getEnv(baseEnv, 'PATH')
}
