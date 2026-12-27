// A folder's own git config names programs, and looking at the folder runs none of them: core.fsmonitor, a filter only
// the repository defines (in its config, an included file, or a submodule's config), and the transport a partial clone
// would fetch a missing object with. The user's own global filter still runs, also when the repository gives the same
// name another command. "Save them first" signs with the user's signing program, never one the repository names.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { saveFirst, uncommittedCount } from '../../../src/core/easy/save-first.ts'
import { readRepoState } from '../../../src/core/git/branch.ts'
import { configureGit, tryGit } from '../../../src/core/git/exec.ts'
import { detectRepo } from '../../../src/core/git/repo.ts'
import { gitConfigPath } from '../../../src/core/git/shadow.ts'
import { uncommittedPaths } from '../../../src/core/git/worktree.ts'
import { gitFactsFor } from '../../../src/core/supervisor/effects.ts'
import { cleanupTemps, git, initRepo, tempDir, testGitVersion, write } from './helpers.ts'

const version = await testGitVersion()

/** A program that leaves `<name>.log` in its own folder each time it runs. */
class Program {
  readonly log: string
  readonly file: string
  constructor(name: string, output = '') {
    const dir = tempDir(`program-${name}`)
    this.log = join(dir, 'ran.log')
    this.file = write(dir, `${name}.sh`, `#!/bin/sh\necho ran >> '${gitConfigPath(this.log)}'\n${output}`)
    chmodSync(this.file, 0o755)
  }
  get path(): string {
    return gitConfigPath(this.file)
  }
  /** As a filter command: a shell line. */
  get line(): string {
    return `sh '${this.path}'`
  }
  get ran(): boolean {
    return existsSync(this.log)
  }
}

/** A repository whose `f.t` has the filter `x` and differs from the last commit in its content only. */
function filtered(): string {
  const dir = tempDir('repo-programs')
  initRepo(dir)
  write(dir, '.gitattributes', '*.t filter=x\n')
  write(dir, 'f.t', 'one\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'files'])
  write(dir, 'f.t', 'two\n')
  return dir
}

/** The user's own git config (HOME) for the calls under test. */
function userGitConfig(text: string): void {
  const home = tempDir('user-home')
  writeFileSync(join(home, '.gitconfig'), text)
  configureGit({
    baseEnv: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'xdg') },
  })
}

afterEach(() => {
  configureGit({ baseEnv: undefined })
  cleanupTemps()
})

describe(`looking at a folder runs nothing its git config names (${version.raw})`, () => {
  it('core.fsmonitor: preflight facts, the branch check, the change count and the copied-file list', async () => {
    const dir = tempDir('fsmonitor')
    initRepo(dir)
    write(dir, 'README.md', '# more\n')
    const p = new Program('fsmonitor')
    git(dir, ['config', 'core.fsmonitor', p.path])
    git(dir, ['ls-files', '-u'], { allowFail: true })
    expect(p.ran, 'git itself runs it').toBe(true)
    rmSync(p.log)

    expect(await gitFactsFor(dir)).toMatchObject({ isRepo: true, unbornHead: false, unmergedPaths: false })
    await readRepoState(await detectRepo(dir))
    expect(await uncommittedCount(dir)).toBe(1)
    expect(await uncommittedPaths(dir)).toEqual(['README.md'])
    expect(p.ran).toBe(false)
  })

  it('a filter only the repository defines, in its config or a file that includes', async () => {
    for (const how of ['config', 'include'] as const) {
      const dir = filtered()
      const p = new Program('clean')
      if (how === 'config') {
        git(dir, ['config', 'filter.x.clean', p.line])
        git(dir, ['config', 'filter.x.required', 'true'])
      } else {
        write(dir, 'extra.cfg', `[filter "x"]\n\tclean = "${p.line}"\n\tprocess = "${p.line}"\n`)
        git(dir, ['config', 'include.path', '../extra.cfg'])
      }
      expect(await uncommittedCount(dir), how).toBe(how === 'config' ? 1 : 2)
      expect(await uncommittedPaths(dir), how).toContain('f.t')
      for (const args of [
        ['diff', '--name-only'],
        ['diff-files', '--name-only'],
      ]) {
        expect((await tryGit(args, { cwd: dir, noOptionalLocks: true })).ok, how).toBe(true)
      }
      expect(p.ran, how).toBe(false)
    }
  })

  it('an included file that changes later is read again', async () => {
    const dir = filtered()
    git(dir, ['config', 'include.path', '../extra.cfg'])
    write(dir, 'extra.cfg', '')
    await uncommittedCount(dir)
    const p = new Program('later')
    write(dir, 'extra.cfg', `[filter "x"]\n\tclean = "${p.line}"\n`)
    await uncommittedCount(dir)
    expect(p.ran).toBe(false)
  })

  it("the filter of a submodule's own config", async () => {
    const dir = tempDir('submodule')
    initRepo(dir)
    const sub = join(dir, 'sub')
    mkdirSync(sub)
    initRepo(sub)
    write(sub, '.gitattributes', '*.t filter=x\n')
    write(sub, 'f.t', 'one\n')
    git(sub, ['add', '-A'])
    git(sub, ['commit', '-q', '-m', 'files'])
    git(dir, ['add', 'sub'])
    git(dir, ['commit', '-q', '-m', 'sub'])
    const p = new Program('sub')
    git(sub, ['config', 'filter.x.clean', p.line])
    write(sub, 'f.t', 'two\n')
    expect(await uncommittedCount(dir)).toBe(0)
    expect(p.ran).toBe(false)
    // A submodule moved to another commit is still a change.
    git(sub, ['-c', 'filter.x.clean=', 'commit', '-q', '-a', '-m', 'two'])
    rmSync(p.log, { force: true })
    expect(await uncommittedCount(dir)).toBe(1)
    expect(p.ran).toBe(false)
  })

  it('the transport of a partial clone whose last commit is missing', async () => {
    const dir = tempDir('partial')
    initRepo(dir)
    const head = git(dir, ['rev-parse', 'HEAD']).trim()
    const p = new Program('ssh', 'exit 1\n')
    for (const [k, v] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', 'ssh://host.invalid/x'],
      ['remote.origin.promisor', 'true'],
      ['core.sshCommand', p.line],
      ['ssh.variant', 'simple'],
    ] as const) {
      git(dir, ['config', k, v])
    }
    rmSync(join(dir, '.git', 'objects', head.slice(0, 2), head.slice(2)), { force: true })
    await readRepoState(await detectRepo(dir)).catch(() => undefined)
    await uncommittedCount(dir).catch(() => undefined)
    expect(p.ran).toBe(false)
  })

  it("the user's own global filter runs, and wins over the repository's of the same name", async () => {
    const dir = filtered()
    const mine = new Program('mine', 'echo one\n')
    const theirs = new Program('theirs', 'echo one\n')
    userGitConfig(`[filter "x"]\n\tclean = "${mine.line}"\n\trequired = true\n`)
    // The repository names no filter: the user's cleans `f.t` back to what the commit holds.
    expect(await uncommittedCount(dir)).toBe(0)
    expect(mine.ran).toBe(true)
    rmSync(mine.log)

    git(dir, ['config', 'filter.x.clean', theirs.line])
    expect(await uncommittedCount(dir)).toBe(0)
    expect(mine.ran).toBe(true)
    expect(theirs.ran).toBe(false)
  })

  it('a filter whose name cannot be turned off stops the look', async () => {
    const dir = filtered()
    const p = new Program('named')
    write(dir, '.gitattributes', '*.t filter=a=b\n')
    appendFileSync(join(dir, '.git', 'config'), `[filter "a=b"]\n\tclean = "${p.line}"\n`)
    await expect(uncommittedCount(dir)).rejects.toThrow(/cannot turn off/)
    expect(p.ran).toBe(false)
  })
})

describe('Save them first: the signing program', () => {
  const hooks = (): string => tempDir('empty-hooks')

  it('one only the repository names never runs: the commit is saved unsigned', async () => {
    for (const key of ['gpg.program', 'gpg.openpgp.program']) {
      const dir = tempDir('sign')
      initRepo(dir)
      write(dir, 'new.txt', 'new\n')
      const p = new Program('gpg', 'exit 1\n')
      git(dir, ['config', 'commit.gpgsign', 'true'])
      git(dir, ['config', key, p.path])
      git(dir, ['config', 'user.name', 'Me'])
      git(dir, ['config', 'user.email', 'me@example.invalid'])
      await saveFirst(dir, { emptyHooksDir: hooks() })
      expect(p.ran, key).toBe(false)
      expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).trim(), key).toBe('new.txt')
    }
  })

  it("the user's own signs the commit", async () => {
    const dir = tempDir('sign-own')
    initRepo(dir)
    write(dir, 'new.txt', 'new\n')
    const p = new Program(
      'gpg',
      // A status line before SIG_CREATED, as gpg writes: git 2.17 does not look at the first one.
      "cat > /dev/null\necho '[GNUPG:] BEGIN_SIGNING H8' >&2\necho '[GNUPG:] SIG_CREATED D 1 8 00 1 X' >&2\necho '-----BEGIN PGP SIGNATURE-----'\necho '-----END PGP SIGNATURE-----'\n",
    )
    userGitConfig(
      `[user]\n\tname = Me\n\temail = me@example.invalid\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = "${p.path}"\n`,
    )
    await saveFirst(dir, { emptyHooksDir: hooks() })
    expect(p.ran).toBe(true)
    expect(git(dir, ['cat-file', 'commit', 'HEAD'])).toContain('BEGIN PGP SIGNATURE')
    expect(readFileSync(join(dir, 'new.txt'), 'utf8')).toBe('new\n')
  })
})
