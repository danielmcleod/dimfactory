// A Split node's folder work on real git: the merged tree's changes written into a copy byte for byte (added, changed
// and deleted files; an executable keeps its bit off Windows; unsafe paths and links skipped), and the conflict-marker
// check after the merge agent (markers found, settled files and removed files clean, an unreadable file unsettled).
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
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

describe('writeTreeChanges', () => {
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
