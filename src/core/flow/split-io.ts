// A Split node's folder work for the Flow controller: write a merged tree into the merge copy (a copy made at the
// node's start, so its own snapshots run from the start to the merge and the finalize apply takes it as any copy), and
// find the files that still hold conflict markers after the merge agent. Paths are repository paths (forward
// slashes); nothing is written outside the copy, and links and nested repositories are left as the copy has them.
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseRawZ } from '../git/patch.ts'
import type { Shadow } from '../git/shadow.ts'
import { unsafeRunPath } from '../git/finalize.ts'

const BIG_OUTPUT = 256 * 1024 * 1024
const LINK = '120000'
const GITLINK = '160000'
const EXEC = '100755'

/** A conflict marker line as git writes it: seven `<`, `=` or `>`, then a space and a label or the line's end. */
const MARKER = /^(?:<{7}|>{7})(?: |$)|^={7}$/m

/**
 * Write what changed from `from` to `to` (trees in `shadow`) into `folder`: files written byte for byte (an executable
 * keeps its bit), deleted files removed. Links, nested repositories and unsafe paths are skipped. The paths written
 * or removed.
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
  for (const r of parseRawZ(raw.stdout)) {
    const rel = r.path
    const mode = r.newMode
    if (unsafeRunPath(rel) !== undefined || mode === LINK || mode === GITLINK || r.oldMode === GITLINK) {
      out.skipped.push(rel)
      continue
    }
    const abs = path.join(folder, ...rel.split('/'))
    if (r.status === 'D') {
      await rm(abs, { force: true })
      out.removed.push(rel)
      continue
    }
    const blob = await shadow.git(['cat-file', 'blob', r.newSha], { binary: true, maxBytes: BIG_OUTPUT })
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, blob.stdoutBytes ?? Buffer.alloc(0))
    if (process.platform !== 'win32') await chmod(abs, mode === EXEC ? 0o755 : 0o644).catch(() => undefined)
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
