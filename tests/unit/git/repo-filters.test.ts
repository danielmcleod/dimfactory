// The options that turn a repository's own filters off (repo-filters.ts): no git is asked when no config file names a
// filter or an include, one answer serves a config that did not change, and a changed config is asked about again.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isLook, repoFilterArgs, withoutSubmoduleLooks } from '../../../src/core/git/repo-filters.ts'

let dir = ''
let asked: string[] = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dim-factory-repo-filters-'))
  mkdirSync(join(dir, '.git'))
  asked = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const config = (text: string, file = 'config'): void => writeFileSync(join(dir, '.git', file), text)

/** A git whose repository defines `lfs` (as the user does, but another clean) and `evil`. */
const read = (args: readonly string[]): Promise<string> => {
  asked.push(args[0] ?? '')
  const user = 'filter.lfs.clean\ngit-lfs clean\0filter.lfs.required\ntrue\0'
  if (args[0] === '--system') return Promise.reject(new Error('no system config'))
  if (args[0] === '--global') return Promise.resolve(user)
  return Promise.resolve(
    `${user}filter.lfs.clean\nevil\0filter.evil.process\nevil\0filter.evil.required\ntrue\0`,
  )
}
const OFF = [
  ...['-c', 'filter.lfs.clean=git-lfs clean'],
  ...['-c', 'filter.evil.process='],
  ...['-c', 'filter.evil.required=false'],
]

describe('repoFilterArgs', () => {
  it('asks git nothing for a repository that names no filter and no include', async () => {
    config('[core]\n\tbare = false\n[remote "origin"]\n\turl = x\n')
    expect(await repoFilterArgs(dir, 'git', read)).toEqual([])
    expect(asked).toEqual([])
  })

  it("gives the user's values back and blanks the rest; the answer is kept until the config changes", async () => {
    config('[filter "evil"]\n')
    expect(await repoFilterArgs(dir, 'git', read)).toEqual(OFF)
    expect(await repoFilterArgs(dir, 'git', read)).toEqual(OFF)
    expect(asked).toHaveLength(3)
    config('[FILTER "evil"]\n')
    expect(await repoFilterArgs(dir, 'git', read)).toEqual(OFF)
    expect(asked).toHaveLength(6)
  })

  it('asks each time when a file is included, and finds config.worktree and a linked .git', async () => {
    config('[include]\n\tpath = x\n')
    await repoFilterArgs(dir, 'git', read)
    await repoFilterArgs(dir, 'git', read)
    expect(asked).toHaveLength(6)
    config('')
    config('[filter "evil"]\n', 'config.worktree')
    expect(await repoFilterArgs(join(dir, '.git', '..'), 'git', read)).toEqual(OFF)
    config('', 'config.worktree')
    config('[filter "evil"]\n')
    const linked = join(dir, 'linked')
    mkdirSync(join(dir, '.git', 'worktrees', 'w'), { recursive: true })
    writeFileSync(join(dir, '.git', 'worktrees', 'w', 'commondir'), '../..\n')
    mkdirSync(linked)
    writeFileSync(join(linked, '.git'), `gitdir: ${join(dir, '.git', 'worktrees', 'w')}\n`)
    expect(await repoFilterArgs(linked, 'git', read)).toEqual(OFF)
  })

  it('a git that cannot answer is an error, asked again the next time', async () => {
    config('[filter "evil"]\n')
    await expect(repoFilterArgs(dir, 'git', () => Promise.reject(new Error('no')))).rejects.toThrow('no')
    expect(await repoFilterArgs(dir, 'git', read)).toEqual(OFF)
  })
})

it('finds the subcommand after the global options', () => {
  expect(isLook(['-c', 'core.hooksPath=status', 'commit'])).toBe(false)
  expect(isLook(['--no-pager', '-C', 'x', 'ls-files', '-z'])).toBe(true)
  expect(isLook(['--version'])).toBe(false)
  expect(withoutSubmoduleLooks(['-c', 'a=b', 'diff', '--', 'x'])).toEqual([
    ...['-c', 'a=b', 'diff', '--ignore-submodules=dirty', '--', 'x'],
  ])
  expect(withoutSubmoduleLooks(['ls-files'])).toEqual(['ls-files'])
})
