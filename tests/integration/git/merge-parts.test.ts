// A Split node's merge against real git: parts built in their own copies (each with its own shadow) from one snapshot,
// merged three-way into the run's shadow. Clean merges by file and by line, text conflicts with markers (CRLF kept),
// 'skip', binary and modify/delete conflicts, fewest-first order over three parts, and the merged tree written out
// from the run's shadow alone after the parts' repositories are gone. Needs git 2.40; on older git (CI's 2.17.1) the
// merge refuses with a clear error and the rest is skipped.
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareGitVersion } from '../../../src/core/git/exec.ts'
import {
  MERGE_PARTS_MIN_GIT,
  canMergeParts,
  isMergePartsError,
  mergeParts,
} from '../../../src/core/git/merge-parts.ts'
import type { MergePart } from '../../../src/core/git/merge-parts.ts'
import { forgetShadows, openShadow } from '../../../src/core/git/shadow.ts'
import type { Shadow } from '../../../src/core/git/shadow.ts'
import { createSnapshotCopy } from '../../../src/core/git/snapshot-copy.ts'
import { openWorktreeShadow } from '../../../src/core/git/worktree.ts'
import {
  TEST_GIT,
  cleanupTemps,
  git,
  shadowBlob,
  shadowGit,
  shadowTreePaths,
  tempDir,
  testGitVersion,
  write,
} from './helpers.ts'

const version = await testGitVersion()
console.info(`[git-compat] merge parts suite: ${version.raw} (${TEST_GIT})`)
const supported = compareGitVersion(version, MERGE_PARTS_MIN_GIT) >= 0

const RUN = '20261130T120000Z-splt'

afterEach(() => {
  forgetShadows()
  cleanupTemps()
})

interface Setup {
  home: string
  shadow: Shadow
  base: string
}

/** A folder with `files`, its shadow under a home whose path has a space, and the start snapshot. */
async function setup(files: Record<string, string | Buffer>): Promise<Setup> {
  const dir = tempDir('merge-repo')
  git(dir, ['init', '-q'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  for (const [rel, data] of Object.entries(files)) write(dir, rel, data)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'base'])
  const home = tempDir('merge home')
  const shadow = await openShadow(dir, { home })
  const start = await shadow.snapshot(RUN, 'flow-split-start')
  return { home, shadow, base: start.tree }
}

let partSeq = 0

/** One part: a copy at the base, `edit` applied to it, the copy's own shadow snapshotted. */
async function part(
  s: Setup,
  id: string,
  edit: Record<string, string | Buffer | null>,
): Promise<MergePart & { copy: string }> {
  partSeq += 1
  const runId = `20261130T1201${String(partSeq % 100).padStart(2, '0')}Z-p${String(partSeq).padStart(3, '0')}`
  const copy = await createSnapshotCopy({ home: s.home, runId, source: s.shadow, tree: s.base })
  for (const [rel, data] of Object.entries(edit)) {
    if (data === null) rmSync(join(copy.path, rel), { force: true })
    else write(copy.path, rel, data)
  }
  const ws = await openWorktreeShadow(s.home, copy.path)
  const end = await ws.snapshot(runId, 'flow-side-end')
  // A part's result is in its own store only: the run's shadow does not have it.
  expect(() => shadowGit(s.shadow.gitDir, ['cat-file', '-e', end.tree])).toThrow()
  return { id, gitDir: ws.gitDir, tree: end.tree, copy: copy.path }
}

const blob = (s: Setup, tree: string, rel: string): string =>
  shadowBlob(s.shadow.gitDir, tree, rel).toString('utf8')

describe.runIf(supported)(`merging a split's parts (${version.raw})`, () => {
  it('merges two parts that touch different files', async () => {
    const s = await setup({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'gone.txt': 'g\n' })
    const p1 = await part(s, 'p1', { 'a.txt': 'a changed\n', 'new/one.txt': 'one\n' })
    const p2 = await part(s, 'p2', { 'b.txt': 'b changed\n', 'gone.txt': null })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
    })
    expect(r.merged).toEqual(['p1', 'p2'])
    expect(r.conflicts).toEqual([])
    expect(r.skipped).toEqual([])
    expect(blob(s, r.tree, 'a.txt')).toBe('a changed\n')
    expect(blob(s, r.tree, 'b.txt')).toBe('b changed\n')
    expect(blob(s, r.tree, 'new/one.txt')).toBe('one\n')
    expect(shadowTreePaths(s.shadow.gitDir, r.tree)).toEqual(['a.txt', 'b.txt', 'new/one.txt'])
  })

  it('merges two parts that edit different lines of one file, CRLF kept', async () => {
    const lines = ['1', '2', '3', '4', '5', '6', '7', '8']
    const crlf = (l: string[]): string => `${l.join('\r\n')}\r\n`
    const s = await setup({ 'code.ts': crlf(lines) })
    const p1 = await part(s, 'p1', { 'code.ts': crlf(lines.map((l) => (l === '2' ? 'two' : l))) })
    const p2 = await part(s, 'p2', { 'code.ts': crlf(lines.map((l) => (l === '7' ? 'seven' : l))) })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
    })
    expect(r.conflicts).toEqual([])
    expect(blob(s, r.tree, 'code.ts')).toBe(crlf(['1', 'two', '3', '4', '5', '6', 'seven', '8']))
  })

  it('keeps a same-line conflict as text with markers and reports it, CRLF kept', async () => {
    const s = await setup({ 'app.txt': 'top\r\nmiddle\r\nend\r\n', 'other.txt': 'x\n' })
    const p1 = await part(s, 'p1', { 'app.txt': 'top\r\nfrom one\r\nend\r\n' })
    const p2 = await part(s, 'p2', { 'app.txt': 'top\r\nfrom two\r\nend\r\n', 'other.txt': 'y\n' })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
      order: 'given',
    })
    expect(r.merged).toEqual(['p1', 'p2'])
    expect(r.skipped).toEqual([])
    expect(r.conflicts).toEqual([
      {
        part: 'p2',
        paths: ['app.txt'],
        details: [{ path: 'app.txt', kind: 'text', types: ['contents'], markers: true }],
        skipped: false,
      },
    ])
    expect(blob(s, r.tree, 'app.txt')).toBe(
      'top\r\n<<<<<<< p1\r\nfrom one\r\n||||||| base\r\nmiddle\r\n=======\r\nfrom two\r\n>>>>>>> p2\r\nend\r\n',
    )
    // The rest of the conflicting part is in.
    expect(blob(s, r.tree, 'other.txt')).toBe('y\n')
  })

  it("leaves a conflicting part out with 'skip'", async () => {
    const s = await setup({ 'app.txt': 'top\nmiddle\nend\n', 'other.txt': 'x\n' })
    const p1 = await part(s, 'p1', { 'app.txt': 'top\nfrom one\nend\n' })
    const p2 = await part(s, 'p2', { 'app.txt': 'top\nfrom two\nend\n', 'other.txt': 'y\n' })
    const p3 = await part(s, 'p3', { 'third.txt': 'three\n' })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2, p3],
      onConflict: 'skip',
      order: 'given',
    })
    expect(r.merged).toEqual(['p1', 'p3'])
    expect(r.skipped).toEqual(['p2'])
    expect(r.conflicts.map((c) => ({ part: c.part, paths: c.paths, skipped: c.skipped }))).toEqual([
      { part: 'p2', paths: ['app.txt'], skipped: true },
    ])
    expect(blob(s, r.tree, 'app.txt')).toBe('top\nfrom one\nend\n')
    expect(blob(s, r.tree, 'other.txt')).toBe('x\n')
    expect(blob(s, r.tree, 'third.txt')).toBe('three\n')
  })

  it('reports a binary conflict: markers keeps the version merged so far, skip leaves the part out', async () => {
    const files = { 'img.bin': Buffer.from([0, 1, 2, 3, 0, 9]), 'a.txt': 'a\n' }
    const s = await setup(files)
    const one = Buffer.from([0, 1, 2, 3, 0, 1])
    const p1 = await part(s, 'p1', { 'img.bin': one })
    const p2 = await part(s, 'p2', { 'img.bin': Buffer.from([0, 1, 2, 3, 0, 2]), 'a.txt': 'a two\n' })
    const kept = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
      order: 'given',
    })
    expect(kept.merged).toEqual(['p1', 'p2'])
    expect(kept.skipped).toEqual([])
    expect(kept.conflicts).toHaveLength(1)
    expect(kept.conflicts[0]?.paths).toEqual(['img.bin'])
    expect(kept.conflicts[0]?.details[0]).toMatchObject({ path: 'img.bin', kind: 'binary', markers: false })
    expect(shadowBlob(s.shadow.gitDir, kept.tree, 'img.bin').equals(one)).toBe(true)
    expect(blob(s, kept.tree, 'a.txt')).toBe('a two\n')

    const skip = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'skip',
      order: 'given',
    })
    expect(skip.merged).toEqual(['p1'])
    expect(skip.skipped).toEqual(['p2'])
    expect(skip.tree).toBe(p1.tree)
    expect(blob(s, skip.tree, 'a.txt')).toBe('a\n')
  })

  it('reports a file/directory conflict and keeps what git writes for it', async () => {
    const s = await setup({ 'keep.txt': 'k\n' })
    const p1 = await part(s, 'p1', { route: 'a file\n' })
    const p2 = await part(s, 'p2', { 'route/index.ts': 'a folder\n' })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
      order: 'given',
    })
    expect(r.merged).toEqual(['p1', 'p2'])
    expect(r.skipped).toEqual([])
    expect(r.conflicts[0]?.details.every((d) => d.kind === 'other' && !d.markers)).toBe(true)
    const paths = shadowTreePaths(s.shadow.gitDir, r.tree)
    expect(paths).toContain('route/index.ts')
    expect(paths.some((p) => p.startsWith('route~'))).toBe(true)
  })

  it('merges a rename in one part with an edit of the same file in another', async () => {
    const body = (l: string): string => `${['one', 'two', 'three', 'four', 'five', 'six', l].join('\n')}\n`
    const s = await setup({ 'old/name.ts': body('seven') })
    const p1 = await part(s, 'p1', { 'old/name.ts': null, 'new/name.ts': body('seven') })
    const p2 = await part(s, 'p2', { 'old/name.ts': body('SEVEN') })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
    })
    expect(r.conflicts).toEqual([])
    expect(shadowTreePaths(s.shadow.gitDir, r.tree)).toEqual(['new/name.ts'])
    expect(blob(s, r.tree, 'new/name.ts')).toBe(body('SEVEN'))
  })

  it('keeps a part that renamed a file the other renamed differently: both names are there to settle', async () => {
    const body = (l: string): string => `${['one', 'two', 'three', 'four', 'five', 'six', l].join('\n')}\n`
    const s = await setup({ 'util.ts': body('seven'), 'other.txt': 'x\n' })
    const p1 = await part(s, 'p1', { 'util.ts': null, 'helpers.ts': body('seven') })
    const p2 = await part(s, 'p2', { 'util.ts': null, 'lib.ts': body('seven'), 'other.txt': 'y\n' })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
      order: 'given',
    })
    expect(r.merged).toEqual(['p1', 'p2'])
    expect(r.skipped).toEqual([])
    expect(r.conflicts[0]?.paths).toEqual(['helpers.ts', 'lib.ts', 'util.ts'])
    expect(shadowTreePaths(s.shadow.gitDir, r.tree)).toEqual(['helpers.ts', 'lib.ts', 'other.txt'])
    expect(blob(s, r.tree, 'other.txt')).toBe('y\n')
  })

  it('reports a modify/delete conflict and keeps the modified file', async () => {
    const s = await setup({ 'doc.md': 'doc\n', 'keep.txt': 'k\n' })
    const p1 = await part(s, 'p1', { 'doc.md': 'doc, edited\n' })
    const p2 = await part(s, 'p2', { 'doc.md': null })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2],
      onConflict: 'markers',
      order: 'given',
    })
    expect(r.merged).toEqual(['p1', 'p2'])
    expect(r.conflicts[0]?.details).toEqual([
      { path: 'doc.md', kind: 'other', types: ['modify/delete'], markers: false },
    ])
    expect(blob(s, r.tree, 'doc.md')).toBe('doc, edited\n')
  })

  it('merges three parts fewest-first, and the result is readable from the run shadow alone', async () => {
    const s = await setup({ 'shared.txt': 'one\ntwo\nthree\nfour\nfive\nsix\n', 'a.txt': 'a\n' })
    const big = await part(s, 'big', {
      'big/1.txt': 'b1\n',
      'big/2.txt': 'b2\n',
      'big/deep/3.txt': 'b3\n',
      'shared.txt': 'one\ntwo\nthree\nfour\nfive\nSIX\n',
    })
    const small = await part(s, 'small', { 'shared.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\n' })
    const mid = await part(s, 'mid', { 'mid.txt': 'm\n', 'a.txt': null })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [big, small, mid],
      onConflict: 'markers',
    })
    expect(r.order).toEqual(['small', 'mid', 'big'])
    expect(r.merged).toEqual(['small', 'mid', 'big'])
    expect(r.changedFiles).toEqual({ big: 4, small: 1, mid: 2 })
    expect(r.conflicts).toEqual([])

    // The parts' copies and their shadows go; the merged tree stays readable and can be written out.
    for (const p of [big, small, mid]) {
      rmSync(p.gitDir, { recursive: true, force: true })
      rmSync(p.copy, { recursive: true, force: true })
    }
    forgetShadows()
    expect(shadowGit(s.shadow.gitDir, ['fsck', '--connectivity-only', '--no-dangling', r.tree])).toBe('')
    expect(shadowTreePaths(s.shadow.gitDir, r.tree)).toEqual([
      'big/1.txt',
      'big/2.txt',
      'big/deep/3.txt',
      'mid.txt',
      'shared.txt',
    ])
    const out = await createSnapshotCopy({
      home: s.home,
      runId: `${RUN.slice(0, -4)}mrgd`,
      source: s.shadow,
      tree: r.tree,
    })
    expect(readFileSync(join(out.path, 'shared.txt'), 'utf8')).toBe('ONE\ntwo\nthree\nfour\nfive\nSIX\n')
    expect(readFileSync(join(out.path, 'big', 'deep', '3.txt'), 'utf8')).toBe('b3\n')
    expect(readFileSync(join(out.path, 'mid.txt'), 'utf8')).toBe('m\n')
  })

  it('labels the result so far with every part in it', async () => {
    const s = await setup({ 'f.txt': 'a\nb\nc\nd\ne\n' })
    const p1 = await part(s, 'api', { 'f.txt': 'A\nb\nc\nd\ne\n' })
    const p2 = await part(s, 'ui page', { 'x.txt': 'x\n' })
    const p3 = await part(s, 'docs', { 'f.txt': 'Z\nb\nc\nd\ne\n' })
    const r = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [p1, p2, p3],
      onConflict: 'markers',
      order: 'given',
    })
    expect(r.conflicts.map((c) => c.part)).toEqual(['docs'])
    expect(blob(s, r.tree, 'f.txt')).toBe(
      '<<<<<<< api+ui-page\nA\n||||||| base\na\n=======\nZ\n>>>>>>> docs\nb\nc\nd\ne\n',
    )
  })

  it('handles no parts and one part, and refuses a part whose repository is gone', async () => {
    const s = await setup({ 'f.txt': 'f\n' })
    const none = await mergeParts({ into: s.shadow.gitDir, base: s.base, parts: [], onConflict: 'markers' })
    expect(none).toMatchObject({ tree: s.base, merged: [], conflicts: [], skipped: [] })
    const p1 = await part(s, 'p1', { 'only.txt': 'only\n' })
    const one = await mergeParts({ into: s.shadow.gitDir, base: s.base, parts: [p1], onConflict: 'markers' })
    expect(one.tree).toBe(p1.tree)
    expect(blob(s, one.tree, 'only.txt')).toBe('only\n')

    rmSync(p1.gitDir, { recursive: true, force: true })
    const err = await mergeParts({
      into: s.shadow.gitDir,
      base: s.base,
      parts: [
        { ...p1, id: 'p2' },
        { id: 'p3', gitDir: s.shadow.gitDir, tree: s.base },
      ],
      onConflict: 'markers',
    }).catch((e: unknown) => e)
    expect(isMergePartsError(err) && err.kind).toBe('missing')
  })
})

describe.runIf(!supported)(`merging a split's parts on old git (${version.raw})`, () => {
  it('refuses with a clear error', async () => {
    expect(await canMergeParts()).toBe(false)
    const err = await mergeParts({
      into: tempDir('merge-old'),
      base: '0'.repeat(40),
      parts: [],
      onConflict: 'markers',
    }).catch((e: unknown) => e)
    expect(isMergePartsError(err) && err.kind).toBe('git-too-old')
  })
})
