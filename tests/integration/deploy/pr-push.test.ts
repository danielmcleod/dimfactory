// Create PR pushes only where the confirmation says: the address shown is the one git pushes to (`pushurl` included),
// a remote that pushes to several places names no repository, and createPr refuses, with nothing pushed and gh not
// asked, when the push goes anywhere but the GitHub repository the remote fetches from. Real git, a fake gh.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPr, githubRepoOf, remoteUrl } from '../../../src/core/deploy/pr.ts'
import { cleanupTemps, git, initRepo, tempDir } from '../git/helpers.ts'

const FAKE_GH = fileURLToPath(new URL('../../fixtures/fake-gh/gh.mjs', import.meta.url))
const SHOP = 'https://github.com/acme/shop.git'

let folder = ''
let other = ''
let ghLog = ''
beforeEach(() => {
  folder = tempDir('pr-push')
  initRepo(folder)
  git(folder, ['branch', 'dim/x'])
  git(folder, ['remote', 'add', 'origin', SHOP])
  other = tempDir('pr-other')
  git(other, ['init', '-q', '--bare'])
  ghLog = join(tempDir('pr-gh'), 'gh.log')
})
afterEach(() => cleanupTemps())

const create = (): Promise<unknown> => {
  const bodyFile = join(tempDir('pr-body'), 'body.md')
  writeFileSync(bodyFile, 'body\n')
  return createPr({
    root: folder,
    remote: 'origin',
    branch: 'dim/x',
    base: 'main',
    title: 'x',
    bodyFile,
    gh: { file: process.execPath, args: [FAKE_GH] },
    env: { ...process.env, FAKE_GH_LOG: ghLog },
  })
}
const pushed = (): string => git(other, ['for-each-ref', '--format=%(refname)']).trim()

describe('where Create PR pushes', () => {
  it('one address: shown without credentials; no such remote is null', async () => {
    expect(await remoteUrl(folder, 'origin')).toBe(SHOP)
    git(folder, ['remote', 'set-url', 'origin', 'https://me:token@github.com/acme/shop.git'])
    expect(await remoteUrl(folder, 'origin')).toBe(SHOP)
    expect(await remoteUrl(folder, 'nope')).toBeNull()
  })

  it('a push address of its own is the one shown, and nothing is pushed to it', async () => {
    git(folder, ['config', 'remote.origin.pushurl', other])
    const url = await remoteUrl(folder, 'origin')
    expect(url).toBe(other)
    expect(githubRepoOf(url ?? '')).toBeNull()
    await expect(create()).rejects.toThrow(/fetches from .*acme\/shop.*Nothing was pushed/)
    expect(pushed()).toBe('')
    expect(existsSync(ghLog)).toBe(false)
  })

  it('a push address rewritten by the git config counts too', async () => {
    git(folder, ['config', `url.${other}.pushInsteadOf`, SHOP])
    expect(githubRepoOf((await remoteUrl(folder, 'origin')) ?? '')).toBeNull()
    await expect(create()).rejects.toThrow(/Nothing was pushed/)
    expect(pushed()).toBe('')
  })

  it('a remote on another host is said to be elsewhere, not to push somewhere else', async () => {
    git(folder, ['remote', 'set-url', 'origin', other])
    await expect(create()).rejects.toThrow(/is not on GitHub/)
    expect(pushed()).toBe('')
  })

  it('several push addresses name no repository, and nothing is pushed', async () => {
    git(folder, ['config', '--add', 'remote.origin.pushurl', SHOP])
    git(folder, ['config', '--add', 'remote.origin.pushurl', other])
    const url = await remoteUrl(folder, 'origin')
    expect(url).toBe(`${SHOP}, ${other}`)
    expect(githubRepoOf(url ?? '')).toBeNull()
    await expect(create()).rejects.toThrow(/more than one place/)
    expect(pushed()).toBe('')
    expect(existsSync(ghLog)).toBe(false)
  })
})
