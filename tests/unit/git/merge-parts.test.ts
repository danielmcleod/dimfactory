// The Split merge's pure parts: the merge order, the conflict-marker labels, and reading merge-tree's -z output into
// conflicted paths and their kinds.
import { describe, expect, it } from 'vitest'
import { conflictDetails, orderParts, parseMergeTree, partLabels } from '../../../src/core/git/merge-parts.ts'

const T = 'a'.repeat(40)
const parts = [{ id: 'big' }, { id: 'small' }, { id: 'tie-a' }, { id: 'tie-b' }]

describe('orderParts', () => {
  it('takes fewest changed files first, ties in the given order', () => {
    const changed = { big: 9, small: 1, 'tie-a': 3, 'tie-b': 3 }
    expect(orderParts(parts, changed).map((p) => p.id)).toEqual(['small', 'tie-a', 'tie-b', 'big'])
    expect(orderParts(parts, changed, 'fewest-first').map((p) => p.id)).toEqual([
      'small',
      'tie-a',
      'tie-b',
      'big',
    ])
  })

  it('keeps the given order on request, and counts a part without a count as 0', () => {
    expect(orderParts(parts, { big: 9 }, 'given').map((p) => p.id)).toEqual([
      'big',
      'small',
      'tie-a',
      'tie-b',
    ])
    expect(orderParts(parts, { big: 9, small: 2 }).map((p) => p.id)).toEqual([
      'tie-a',
      'tie-b',
      'small',
      'big',
    ])
  })

  it('does not change the list it is given', () => {
    const list = [...parts]
    orderParts(list, { big: 0, small: 5 })
    expect(list).toEqual(parts)
  })
})

describe('partLabels', () => {
  it('uses ids that can name a ref, and cleans the rest', () => {
    expect(partLabels(['p1', 'api', 'ui page', 'docs/readme', '-lead', 'a..b', 'x.lock'])).toEqual([
      'p1',
      'api',
      'ui-page',
      'docs-readme',
      'lead',
      'a.b',
      'x',
    ])
  })

  it('never gives base, a hex string, an empty label or the same label twice', () => {
    expect(partLabels(['base', 'beef', 'cafe12', '', '!!!', 'p', 'P', 'p'])).toEqual([
      'base-2',
      'part-2',
      'part-3',
      'part-4',
      'part-5',
      'p',
      'P-2',
      'p-3',
    ])
  })

  it("never gives one of git's own names", () => {
    expect(partLabels(['HEAD', 'orig_head', 'FETCH_HEAD', 'header'])).toEqual([
      'part-1',
      'part-2',
      'part-3',
      'header',
    ])
  })

  it('cuts long ids, and never ends one in .lock or a dot', () => {
    expect(partLabels(['x'.repeat(100)])[0]).toHaveLength(48)
    expect(partLabels(['a.lock.lock', 'b.lock.', `${'k'.repeat(43)}.lock-more`])).toEqual([
      'a',
      'b',
      'k'.repeat(43),
    ])
  })
})

/** merge-tree --write-tree -z output: the tree, stage entries, an empty field, messages; NUL after each field. */
const out = (fields: string[]): string => `${fields.join('\0')}\0`

describe('parseMergeTree and conflictDetails', () => {
  it('reads a clean merge (no stage entries, only informational messages)', () => {
    const parsed = parseMergeTree(out([T, '', '1', 'f.txt', 'Auto-merging', 'Auto-merging f.txt\n']))
    expect(parsed.tree).toBe(T)
    expect(parsed.staged.size).toBe(0)
    expect(parsed.types.size).toBe(0)
    expect(conflictDetails(parsed)).toEqual([])
  })

  it('reads a clean merge with no messages at all', () => {
    const parsed = parseMergeTree(`${T}\0`)
    expect(parsed.tree).toBe(T)
    expect(conflictDetails(parsed)).toEqual([])
  })

  it('sorts conflicts into text, binary and other, by path', () => {
    const b = 'b'.repeat(40)
    const parsed = parseMergeTree(
      out([
        T,
        `100644 ${b} 1\tz bin.dat`,
        `100644 ${b} 2\tz bin.dat`,
        `100644 ${b} 3\tz bin.dat`,
        `100644 ${b} 1\tf.txt`,
        `100644 ${b} 2\tf.txt`,
        `100644 ${b} 3\tf.txt`,
        `100644 ${b} 1\tdel.txt`,
        `100644 ${b} 2\tdel.txt`,
        '',
        '1',
        'z bin.dat',
        'CONFLICT (binary)',
        'warning: Cannot merge binary files: z bin.dat (p1 vs. p2)\n',
        '1',
        'z bin.dat',
        'Auto-merging',
        'Auto-merging z bin.dat\n',
        '1',
        'z bin.dat',
        'CONFLICT (contents)',
        'CONFLICT (content): Merge conflict in z bin.dat\n',
        '1',
        'f.txt',
        'CONFLICT (contents)',
        'CONFLICT (content): Merge conflict in f.txt\n',
        '1',
        'del.txt',
        'CONFLICT (modify/delete)',
        'CONFLICT (modify/delete): del.txt deleted in p2 and modified in p1.\n',
        '2',
        'old.txt',
        'new.txt',
        'CONFLICT (rename/delete)',
        'CONFLICT (rename/delete): old.txt renamed to new.txt in p1, but deleted in p2.\n',
      ]),
    )
    expect(parsed.staged.get('f.txt')).toEqual(new Set([1, 2, 3]))
    expect(conflictDetails(parsed)).toEqual([
      { path: 'del.txt', kind: 'other', types: ['modify/delete'], markers: false },
      { path: 'f.txt', kind: 'text', types: ['contents'], markers: true },
      { path: 'new.txt', kind: 'other', types: ['rename/delete'], markers: false },
      { path: 'old.txt', kind: 'other', types: ['rename/delete'], markers: false },
      { path: 'z bin.dat', kind: 'binary', types: ['binary', 'contents'], markers: false },
    ])
  })

  it('counts a path with stage entries but no message as other', () => {
    const parsed = parseMergeTree(out([T, `100644 ${T} 2\tx`, `100644 ${T} 3\tx`, '']))
    expect(conflictDetails(parsed)).toEqual([{ path: 'x', kind: 'other', types: [], markers: false }])
  })

  it('keeps a path with a tab or a newline whole', () => {
    const parsed = parseMergeTree(
      out([T, `100644 ${T} 2\ta\tb\nc`, '', '1', 'a\tb\nc', 'CONFLICT (contents)', 'm\n']),
    )
    expect(conflictDetails(parsed).map((d) => d.path)).toEqual(['a\tb\nc'])
  })
})
