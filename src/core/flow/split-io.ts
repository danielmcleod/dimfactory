// A Split node's folder work for the Flow controller: write a merged tree into the merge copy (a copy made at the
// node's start, so its own snapshots run from the start to the merge and the finalize apply takes it as any copy), and
// find the files that still hold conflict markers after the merge agent. Paths are repository paths (forward
// slashes). Nothing is written or removed outside the copy: a path below a link is skipped, and a link in a file's place
// is replaced, never written through. Links and nested repositories of the merged tree are left as the copy has them.
import { lstat, readFile, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { parseRawZ } from '../git/patch.ts'
import type { Shadow } from '../git/shadow.ts'
import { unsafeRunPath } from '../git/finalize.ts'
import { blockedParent } from '../git/revert.ts'
import { writeFileAtomic } from '../store/atomic.ts'

const BIG_OUTPUT = 256 * 1024 * 1024
const LINK = '120000'
const GITLINK = '160000'
const EXEC = '100755'

/** A conflict marker line as git writes it: seven `<`, `=` or `>`, then a space and a label or the line's end. */
const MARKER = /^(?:<{7}|>{7})(?: |$)|^={7}$/m

/**
 * Make room for a file at `abs`: a link there is removed (its target is not touched), and so is an empty folder left
 * by the deletions. False when a folder with files in it stays.
 */
async function clearPlace(abs: string): Promise<boolean> {
  const st = await lstat(abs).catch(() => null)
  if (st === null) return true
  if (st.isSymbolicLink()) await rm(abs, { force: true })
  else if (st.isDirectory()) {
    return rmdir(abs).then(
      () => true,
      () => false,
    )
  }
  return true
}

/**
 * Write what changed from `from` to `to` (trees in `shadow`) into `folder`: files written byte for byte (an executable
 * keeps its bit), deleted files removed first. Links, nested repositories, unsafe paths and paths below a link or a
 * file are skipped. The paths written or removed.
 */
export async function writeTreeChanges(
  shadow: Pick<Shadow, 'git'>,
  from: string,
  to: string,
  folder: string,
): Promise<{ written: string[]; removed: string[]; skipped: string[] }> {
  const raw = await shadow.git(['diff-tree', '-r', '-z', '--no-renames', '--raw', from, to], {
    maxBytes: BIG_OUTPUT,
  })
  const out = { written: [] as string[], removed: [] as string[], skipped: [] as string[] }
  // Deletions first: a link or a file they remove may stand where a written file's folder goes.
  const rows = parseRawZ(raw.stdout)
  for (const r of [...rows.filter((x) => x.status === 'D'), ...rows.filter((x) => x.status !== 'D')]) {
    const rel = r.path
    const mode = r.newMode
    if (unsafeRunPath(rel) !== undefined || mode === LINK || mode === GITLINK || r.oldMode === GITLINK) {
      out.skipped.push(rel)
      continue
    }
    // Read anew for each path: the ones before it may have changed its folders.
    if ((await blockedParent(folder, rel, new Map())) !== undefined) {
      out.skipped.push(rel)
      continue
    }
    const abs = path.join(folder, ...rel.split('/'))
    if (r.status === 'D') {
      // `rm` takes a link itself, never what it points to.
      await rm(abs, { force: true })
      out.removed.push(rel)
      continue
    }
    const blob = await shadow.git(['cat-file', 'blob', r.newSha], { binary: true, maxBytes: BIG_OUTPUT })
    if (!(await clearPlace(abs))) {
      out.skipped.push(rel)
      continue
    }
    // A temp file renamed into place: a link put there meanwhile is replaced, not followed.
    await writeFileAtomic(abs, blob.stdoutBytes ?? Buffer.alloc(0), {
      mode: mode === EXEC ? 0o777 : 0o666,
      dirMode: 0o777,
      fsync: false,
    })
    out.written.push(rel)
  }
  return out
}

/** Of `paths` in `folder`, those that still hold a conflict marker line (an unreadable file counts as unsettled). */
export async function markedPaths(folder: string, paths: readonly string[]): Promise<string[]> {
  const marked: string[] = []
  for (const rel of paths) {
    try {
      const text = await readFile(path.join(folder, ...rel.split('/')), 'utf8')
      if (MARKER.test(text)) marked.push(rel)
    } catch (err) {
      // A file the merge agent removed is settled; one that cannot be read is not.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') marked.push(rel)
    }
  }
  return marked
}
