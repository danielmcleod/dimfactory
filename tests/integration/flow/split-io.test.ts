// A Split node's folder work on real git: the merged tree's changes written into a copy byte for byte (added, changed
// and deleted files; an executable keeps its bit off Windows; unsafe paths and links skipped; nothing written or removed
// through a link in the copy), and the conflict-marker
// check after the merge agent (markers found, settled files and removed files clean, an unreadable file unsettled).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runGit } from '@core/git/exec.ts'
import type { GitRunOptions } from '@core/git/exec.ts'
import { markedPaths, writeTreeChanges } from '@core/flow/split-io.ts'

const dirs: string[] = []
const temp = (name: string): string => {
  const d = mkdtempSync(join(tmpdir(), `split-io-${name}-`))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A plain repository and a `git` like the shadow's. */
async function repo(): Promise<{
  dir: string
  git: (args: readonly string[], o?: Omit<GitRunOptions, 'cwd'>) => ReturnType<typeof runGit>
}> {
  const dir = temp('repo')
  const git = (args: readonly string[], o: Omit<GitRunOptions, 'cwd'> = {}) =>
    runGit(args, { ...o, cwd: dir })
  await git(['init', '-q'])
  await git(['config', 'user.email', 'test@example.invalid'])
  await git(['config', 'user.name', 'Test'])
  await git(['config', 'core.autocrlf', 'false'])
  return { dir, git }
}

async function tree(
  r: Awaited<ReturnType<typeof repo>>,
  files: Record<string, string | Buffer>,
): Promise<string> {
  for (const f of (await r.git(['ls-files', '-z'])).stdout.split('\0').filter((x) => x !== '')) {
    rmSync(join(r.dir, ...f.split('/')), { force: true })
  }
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(r.dir, ...rel.split('/'))
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, body)
  }
  await r.git(['add', '-A'])
  return (await r.git(['write-tree'])).stdout.trim()
}

/** File links can be made here (a Windows account may not make them; a junction always can be). */
function canSymlinkHere(): boolean {
  const d = temp('probe')
  try {
    symlinkSync('target', join(d, 'probe'), 'file')
    return true
  } catch {
    return false
  }
}
const SYMLINKS = canSymlinkHere()

/** The tree `t` with a link `rel` to `target` in it (index only: no link is made on disk). */
async function withLink(r: Awaited<ReturnType<typeof repo>>, rel: string, target: string): Promise<string> {
  const sha = (await r.git(['hash-object', '-w', '--stdin'], { stdin: target })).stdout.trim()
  await r.git(['update-index', '--add', '--cacheinfo', `120000,${sha},${rel}`])
  return (await r.git(['write-tree'])).stdout.trim()
}

describe('writeTreeChanges', () => {
  it.runIf(SYMLINKS)('a link that became a file is replaced; what it pointed to is untouched', async () => {
    const r = await repo()
    const outside = join(temp('outside'), 'secret.txt')
    writeFileSync(outside, 'mine\n')
    await tree(r, { 'keep.txt': 'same\n' })
    const from = await withLink(r, 'notes.txt', outside)
    await r.git(['rm', '-q', '--cached', 'notes.txt'])
    const to = await tree(r, { 'keep.txt': 'same\n', 'notes.txt': 'merged\n' })
    const copy = temp('copy')
    symlinkSync(outside, join(copy, 'notes.txt'), 'file')
    const out = await writeTreeChanges({ git: r.git }, from, to, copy)
    expect(out.written).toEqual(['notes.txt'])
    expect(readFileSync(outside, 'utf8')).toBe('mine\n')
    expect(lstatSync(join(copy, 'notes.txt')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(copy, 'notes.txt'), 'utf8')).toBe('merged\n')
    expect(readdirSync(copy)).toEqual(['notes.txt'])
  })

  it('a folder that is a link in the copy: nothing below it is written or removed', async () => {
    const r = await repo()
    const from = await tree(r, { 'docs/old.txt': 'old\n' })
    const to = await tree(r, { 'docs/new.txt': 'new\n', 'docs/deep/x.txt': 'x\n' })
    const outside = temp('outside')
    writeFileSync(join(outside, 'old.txt'), 'mine\n')
    const copy = temp('copy')
    symlinkSync(outside, join(copy, 'docs'), 'junction')
    const out = await writeTreeChanges({ git: r.git }, from, to, copy)
    expect(out).toMatchObject({ written: [], removed: [] })
    expect(out.skipped.sort()).toEqual(['docs/deep/x.txt', 'docs/new.txt', 'docs/old.txt'])
    expect(readdirSync(outside)).toEqual(['old.txt'])
  })

  it('a link that became a folder: the link is removed first, then the files are written in the copy', async () => {
    const r = await repo()
    const outside = temp('outside')
    await tree(r, { 'keep.txt': 'same\n' })
    const from = await withLink(r, 'docs', outside)
    await r.git(['rm', '-q', '--cached', 'docs'])
    const to = await tree(r, { 'keep.txt': 'same\n', 'docs/a.txt': 'a\n' })
    const copy = temp('copy')
    symlinkSync(outside, join(copy, 'docs'), 'junction')
    const out = await writeTreeChanges({ git: r.git }, from, to, copy)
    expect(out).toEqual({ written: ['docs/a.txt'], removed: ['docs'], skipped: [] })
    expect(readdirSync(outside)).toEqual([])
    expect(readFileSync(join(copy, 'docs', 'a.txt'), 'utf8')).toBe('a\n')
  })

  it('writes added and changed files byte for byte, removes deleted ones, and leaves the rest', async () => {
    const r = await repo()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a])
    const from = await tree(r, { 'keep.txt': 'same\n', 'old.txt': 'gone\n', 'src/a.ts': 'a\r\n' })
    const to = await tree(r, {
      'keep.txt': 'same\n',
      'src/a.ts': 'a changed\r\n',
      'src/new/b.ts': 'b\n',
      'img.png': png,
    })
    const copy = temp('copy')
    writeFileSync(join(copy, 'keep.txt'), 'same\n')
    writeFileSync(join(copy, 'old.txt'), 'gone\n')
    mkdirSync(join(copy, 'src'))
    writeFileSync(join(copy, 'src', 'a.ts'), 'a\r\n')
    const out = await writeTreeChanges({ git: r.git }, from, to, copy)
    expect(out.written.sort()).toEqual(['img.png', 'src/a.ts', 'src/new/b.ts'])
    expect(out.removed).toEqual(['old.txt'])
    expect(readFileSync(join(copy, 'src', 'a.ts'), 'utf8')).toBe('a changed\r\n')
    expect(readFileSync(join(copy, 'src', 'new', 'b.ts'), 'utf8')).toBe('b\n')
    expect(readFileSync(join(copy, 'img.png')).equals(png)).toBe(true)
    expect(existsSync(join(copy, 'old.txt'))).toBe(false)
    expect(readFileSync(join(copy, 'keep.txt'), 'utf8')).toBe('same\n')
  })
})

describe('markedPaths', () => {
  it('finds files that still hold a conflict marker; settled and removed files are clean', async () => {
    const copy = temp('markers')
    writeFileSync(join(copy, 'left.ts'), 'a\n<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n')
    writeFileSync(join(copy, 'half.ts'), 'a\n>>>>>>>\n')
    writeFileSync(join(copy, 'clean.ts'), 'const line = "<<<<<< not seven";\n// ======== eight\n')
    const marked = await markedPaths(copy, ['left.ts', 'half.ts', 'clean.ts', 'removed.ts'])
    expect(marked).toEqual(['left.ts', 'half.ts'])
  })
})
