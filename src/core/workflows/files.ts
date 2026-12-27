// The workflow and agent files on disk: where each layer keeps them (`<home>/<kind>/` for the user,
// `<folder>/.dimfactory/<kind>/` for a project), reading one layer's JSON files (a broken file is an issue, never fatal,
// the same rules as recipes) and writing or removing one file of a layer.
import { createHash } from 'node:crypto'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ZodError } from 'zod'
import { BRAND } from '../../shared/brand.ts'
import type { ConfigScope } from '../../shared/config-schema.ts'
import { WORKFLOW_FILE_MAX_BYTES } from '../../shared/workflow.ts'
import type { WorkflowFileIssue, WorkflowLayer } from '../../shared/workflow.ts'
import { DimFactoryError, errnoCode, storageError } from '../errors.ts'
import { normalizeText } from '../prompts/template.ts'
import { writeFileAtomic } from '../store/atomic.ts'

export type FileKind = 'workflows' | 'agents' | 'prompts'

export function userDir(home: string, kind: FileKind): string {
  return join(home, kind)
}

export function projectDir(folder: string, kind: FileKind): string {
  return join(folder, BRAND.projectDirName, kind)
}

export interface LayerPlace {
  home: string
  folder?: string
}

/** The folder a scope keeps `kind` files in (VALIDATION: a project scope without a folder). */
export function scopeDir(scope: ConfigScope, kind: FileKind, o: LayerPlace): string {
  if (scope === 'user') return userDir(o.home, kind)
  if (o.folder === undefined || o.folder === '') {
    throw new DimFactoryError('VALIDATION', 'A project file needs a folder')
  }
  return projectDir(o.folder, kind)
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function describeZodError(err: ZodError): string {
  return err.issues
    .slice(0, 3)
    .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ')
}

/** One file's parse: the value and the sha256 of its normalized text, or why it cannot be used. */
export type ParsedFile<T> = { ok: true; value: T; sha256: string } | { ok: false; message: string }

/** JSON text through `parse`, with the file name (without .json) checked against the value's id. */
export function parseJsonFile<T extends { id: string }>(
  raw: string,
  stem: string,
  what: string,
  parse: (json: unknown) => { success: true; data: T } | { success: false; error: ZodError },
): ParsedFile<T> {
  const text = normalizeText(raw)
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (err) {
    return { ok: false, message: `Not valid JSON: ${(err as Error).message}` }
  }
  const r = parse(json)
  if (!r.success) return { ok: false, message: `Not a valid ${what}: ${describeZodError(r.error)}` }
  if (r.data.id !== stem) {
    return { ok: false, message: `The file name must match the ${what} id ("${r.data.id}.json")` }
  }
  return { ok: true, value: r.data, sha256: sha256(text) }
}

export interface LayerFile<T> {
  value: T
  layer: WorkflowLayer
  path: string
  sha256: string
}

/** The `.json` files of one layer folder, sorted by name; a missing folder has none. Problems become issues. */
export async function readLayer<T extends { id: string }>(
  dir: string,
  layer: WorkflowLayer,
  issues: WorkflowFileIssue[],
  parse: (raw: string, stem: string) => ParsedFile<T>,
): Promise<LayerFile<T>[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    const code = errnoCode(err)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      issues.push({ file: dir, message: `Cannot list the folder: ${(err as Error).message}` })
    }
    return []
  }
  const out: LayerFile<T>[] = []
  for (const name of names.filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    const file = join(dir, name)
    const stem = name.slice(0, -'.json'.length)
    try {
      const st = await stat(file)
      if (!st.isFile()) continue
      if (st.size > WORKFLOW_FILE_MAX_BYTES) {
        issues.push({
          file,
          message: `Too large (${st.size} bytes; the limit is ${WORKFLOW_FILE_MAX_BYTES})`,
        })
        continue
      }
      const r = parse(await readFile(file, 'utf8'), stem)
      if (!r.ok) {
        issues.push({ file, message: r.message })
        continue
      }
      out.push({ value: r.value, layer, path: file, sha256: r.sha256 })
    } catch (err) {
      issues.push({ file, message: `Cannot read: ${(err as Error).message}` })
    }
  }
  return out
}

/** Pretty JSON with a final newline (what the writes put in a file). */
export function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Write one file of a scope: private in the home, readable in a project (it may be committed). */
export async function writeLayerFile(scope: ConfigScope, path: string, text: string): Promise<void> {
  if (Buffer.byteLength(text, 'utf8') > WORKFLOW_FILE_MAX_BYTES) {
    throw new DimFactoryError('VALIDATION', `Too large (the limit is ${WORKFLOW_FILE_MAX_BYTES} bytes)`)
  }
  await writeFileAtomic(
    path,
    text,
    scope === 'user' ? { mode: 0o600, dirMode: 0o700 } : { mode: 0o644, dirMode: 0o755 },
  )
}

/** Remove one file (a missing one is fine); STORAGE when the disk refuses. */
export async function removeFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch (err) {
    throw storageError(`cannot remove ${path}`, err)
  }
}

/** Whether a file exists. */
export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
