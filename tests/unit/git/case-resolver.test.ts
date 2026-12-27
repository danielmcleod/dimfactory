// The on-disk spelling of index paths (shadow.ts CaseResolver) over a made-up disk, so every case runs on every system:
// case-only renames of files and folders, folders that cannot be read, macOS NFC names, names that could be either of
// two. Each answer is compared with the rule as first written, which listed one folder after another.
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CaseResolver } from '../../../src/core/git/shadow.ts'

const ROOT = path.resolve('/work/repo')

/** A case-insensitive disk of `files`; `locked` folders cannot be listed. */
function disk(files: readonly string[], locked: readonly string[] = []) {
  const fold = (p: string): string => p.normalize('NFC').toLowerCase()
  const dirs = new Map<string, Set<string>>([[fold(ROOT), new Set()]])
  for (const f of files) {
    let dir = ROOT
    for (const part of f.split('/')) {
      const names = dirs.get(fold(dir)) ?? new Set<string>()
      names.add(part)
      dirs.set(fold(dir), names)
      dir = path.join(dir, part)
    }
  }
  for (const l of locked) dirs.delete(fold(path.join(ROOT, l)))
  const reads: string[] = []
  let open = 0
  let most = 0
  const read = async (dir: string): Promise<string[]> => {
    reads.push(dir)
    most = Math.max(most, ++open)
    await new Promise((r) => setImmediate(r))
    open--
    const names = dirs.get(fold(dir))
    if (names === undefined) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    return [...names]
  }
  return { read, reads, most: () => most }
}

/** The rule as first written: every part of every path, one listing awaited after another. */
async function asBefore(
  read: (dir: string) => Promise<string[]>,
  nfc: boolean,
  rel: string,
): Promise<string | null> {
  const norm = (s: string): string => (nfc ? s.normalize('NFC') : s)
  let dir = ROOT
  const out: string[] = []
  for (const part of rel.split('/')) {
    const names = await read(dir).catch(() => null)
    if (names === null) return null
    const want = norm(part)
    const all = names.map(norm)
    const cands = all.filter((n) => n.toLowerCase() === want.toLowerCase())
    const name = all.includes(want) ? want : cands.length === 1 ? cands[0] : undefined
    if (name === undefined) return null
    out.push(name)
    dir = path.join(dir, name)
  }
  return out.join('/')
}

async function check(d: ReturnType<typeof disk>, paths: string[], nfc = false): Promise<(string | null)[]> {
  const got = await new CaseResolver(ROOT, nfc, d.read).actual(paths)
  expect(got).toEqual(await Promise.all(paths.map((p) => asBefore(d.read, nfc, p))))
  return got
}

describe('CaseResolver', () => {
  it('gives files and folders renamed only in case their new names, at any depth', async () => {
    const d = disk(['readme.txt', 'src/Lib/deep/a.ts', 'src/Lib/b.ts', 'same/c.ts'])
    expect(
      await check(d, ['Readme.TXT', 'SRC/lib/Deep/A.ts', 'src/Lib/b.ts', 'Src/lib/b.ts', 'same/c.ts']),
    ).toEqual(['readme.txt', 'src/Lib/deep/a.ts', 'src/Lib/b.ts', 'src/Lib/b.ts', 'same/c.ts'])
  })

  it('leaves alone what is gone, is under a folder it cannot read, or could be either of two names', async () => {
    const d = disk(['a/x.ts', 'locked/in/y.ts', 'two/N.ts', 'two/n.ts', 'file'], ['locked'])
    expect(
      await check(d, [
        'A/gone.ts',
        'locked/in/y.ts',
        'Locked/z.ts',
        'two/N.ts',
        'nowhere/q.ts',
        'file/z.ts',
        'a/X.ts',
      ]),
    ).toEqual([null, null, null, 'two/N.ts', null, null, 'a/x.ts'])
    const either = disk(['İ/K.ts', 'two/AB.ts', 'two/aB.ts'])
    expect(await check(either, ['two/ab.ts'])).toEqual([null])
    expect(await check(disk([], ['']), ['a.ts', 'b/c.ts'])).toEqual([null, null])
  })

  it('macOS: names compare and come back in NFC; elsewhere the bytes are kept', async () => {
    const nfd = 'cafe\u0301'
    const nfc = 'caf\u00e9'
    const d = disk([`${nfd}/${nfd}.txt`])
    expect(await check(d, [`${nfd}/${nfd}.txt`, `${nfc}/${nfc}.txt`], true)).toEqual([
      `${nfc}/${nfc}.txt`,
      `${nfc}/${nfc}.txt`,
    ])
    expect(await check(d, [`${nfd}/${nfd}.txt`, `${nfc}/${nfc}.txt`])).toEqual([`${nfd}/${nfd}.txt`, null])
  })

  it('lists each folder once, folders side by side, at most 32 at a time', async () => {
    const files = Array.from({ length: 2000 }, (_, i) => `src/m${i % 100}/s/f${i}.ts`)
    const d = disk(files)
    expect(await new CaseResolver(ROOT, false, d.read).actual(files)).toEqual(files)
    expect(d.reads).toHaveLength(1 + 1 + 100 + 100)
    expect(new Set(d.reads).size).toBe(d.reads.length)
    expect(d.most()).toBeGreaterThan(8)
    expect(d.most()).toBeLessThanOrEqual(32)
  })
})
