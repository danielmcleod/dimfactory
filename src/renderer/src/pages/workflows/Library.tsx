// The workflow library (the left column): the project folder whose copies are listed, the Built-in first (locked:
// Duplicate to edit), then your copies and the project's, each with its engine chip (Classic or Flow), where it lives
// and its problems; the files that could not be read; which workflow runs use and Switch back to Built-in; and the
// actions for the open workflow: Duplicate, Rename, Use by default (everywhere or in this project; a Flow or broken
// workflow is refused with the reason), Export (JSON to the clipboard), Import (pasted JSON), Trial and Delete copy.
// UI standards: every button keeps a constant label; what an action did is said beside it or in a toast.
import {
  ClipboardPaste,
  Copy,
  FlaskConical,
  Lock,
  Pencil,
  RotateCcw,
  Star,
  Trash2,
  Upload,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ConfigScope } from '@shared/config-schema.ts'
import { BUILTIN_WORKFLOW_ID, WORKFLOW_LABEL_MAX } from '@shared/workflow.ts'
import type { Workflow, WorkflowView, WorkflowsList } from '@shared/workflow.ts'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/DropdownMenu.tsx'
import { Input } from '../../components/ui/Input.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/Select.tsx'
import { Textarea } from '../../components/ui/Textarea.tsx'
import { Tooltip } from '../../components/ui/Tooltip.tsx'
import { invoke } from '../../ipc/client.ts'
import { cn } from '../../lib/cn.ts'
import { navigate } from '../../lib/router.ts'
import { toast } from '../../state/toasts.ts'
import { DUPLICATE_TO_EDIT, ENGINE_HINT, ENGINE_WORD, LAYER_WORD } from '../../components/workflow/text.ts'
import { folderBaseName } from '../dashboard/composer-model.ts'
import type { FolderChip } from '../dashboard/composer/FolderPicker.tsx'
import { exportText, moveDraft, parseImport, scopeOf, defaultProblem } from './model.ts'

const NO_FOLDER = '__none'
export const SCOPE_WORD: Readonly<Record<ConfigScope, string>> = {
  user: 'Your files (everywhere)',
  project: 'This project',
}

function FolderSelect({
  folder,
  folders,
  onFolder,
}: {
  folder: string | null
  folders: readonly FolderChip[]
  onFolder: (f: string | null) => void
}): React.JSX.Element {
  const shown =
    folder !== null && !folders.some((f) => f.folder === folder)
      ? [{ folder, exists: true }, ...folders]
      : folders
  return (
    <div className="flex flex-col gap-1">
      <span id="workflows-folder-label" className="text-xs font-medium text-muted-foreground">
        Project
      </span>
      <Select value={folder ?? NO_FOLDER} onValueChange={(v) => onFolder(v === NO_FOLDER ? null : v)}>
        <SelectTrigger
          size="sm"
          data-testid="workflows-folder"
          aria-labelledby="workflows-folder-label"
          title={folder ?? undefined}
          className="w-full"
        >
          <SelectValue placeholder="No project" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_FOLDER}>No project (your files only)</SelectItem>
          {shown.map((f) => (
            <SelectItem key={f.folder} value={f.folder} title={f.folder} disabled={!f.exists}>
              {folderBaseName(f.folder)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function Item({
  v,
  current,
  isDefault,
}: {
  v: WorkflowView
  current: boolean
  isDefault: boolean
}): React.JSX.Element {
  const problems = v.issues.length
  return (
    <li>
      <a
        href={`#/workflows/${encodeURIComponent(v.workflow.id)}`}
        data-testid={`workflow-item-${v.workflow.id}`}
        aria-current={current ? 'page' : undefined}
        className={cn(
          'flex flex-col gap-0.5 rounded-md px-2 py-1.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          current && 'bg-accent',
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {v.locked && <Lock aria-label="Locked" className="size-3 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 flex-1 truncate text-sm">{v.workflow.name}</span>
          {isDefault && (
            <Star aria-label="Runs use this one" className="size-3 shrink-0 fill-current text-auto" />
          )}
        </span>
        <span className="flex min-w-0 items-center gap-1">
          <Badge
            variant="outline"
            data-testid={`workflow-engine-${v.workflow.id}`}
            title={ENGINE_HINT[v.engine]}
            className="px-1 py-0 text-[10px]"
          >
            {ENGINE_WORD[v.engine]}
          </Badge>
          <span className="truncate text-[11px] text-muted-foreground">
            {v.locked ? DUPLICATE_TO_EDIT : LAYER_WORD[v.layer]}
          </span>
          {problems > 0 && (
            <span
              data-testid={`workflow-problems-${v.workflow.id}`}
              className="ml-auto shrink-0 text-[11px] text-destructive"
            >
              {problems === 1 ? '1 problem' : `${problems} problems`}
            </span>
          )}
        </span>
      </a>
    </li>
  )
}

/** A scoped action's menu: your files, or this project (disabled with its reason). */
function ScopeMenu({
  label,
  icon,
  testId,
  disabled,
  problem,
  onPick,
}: {
  label: string
  icon: React.ReactNode
  testId: string
  disabled?: boolean
  problem: (scope: ConfigScope) => string | null
  onPick: (scope: ConfigScope) => void
}): React.JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled === true}>
        <Button variant="outline" size="sm" icon={icon} data-testid={testId} className="justify-start">
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {(['user', 'project'] as const).map((scope) => {
          const why = problem(scope)
          return (
            <DropdownMenuItem
              key={scope}
              data-testid={`${testId}-${scope}`}
              disabled={why !== null}
              title={why ?? undefined}
              onSelect={() => onPick(scope)}
            >
              {why === null ? SCOPE_WORD[scope] : `${SCOPE_WORD[scope]}: ${why}`}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface LibraryProps {
  list: WorkflowsList | null
  error: string | null
  current: WorkflowView | undefined
  /** The open workflow as the editor has it (Export copies this). */
  draft: Workflow | null
  folder: string | null
  folders: readonly FolderChip[]
  onFolder: (f: string | null) => void
  /** After a write: list again, and open `id` when given. */
  onChanged: (id?: string) => void
}

/** A trial from a copy compares it with the Built-in, which it was usually made from. */
function trialPick(id: string): string {
  return id === BUILTIN_WORKFLOW_ID ? id : `${BUILTIN_WORKFLOW_ID},${id}`
}

export function Library({
  list,
  error,
  current,
  draft,
  folder,
  folders,
  onFolder,
  onChanged,
}: LibraryProps): React.JSX.Element {
  const [busy, setBusy] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importText, setImportText] = useState('')
  const [importScope, setImportScope] = useState<ConfigScope>('user')
  const [importError, setImportError] = useState<string | null>(null)
  const def = list?.default ?? { id: BUILTIN_WORKFLOW_ID, source: 'none' as const }
  const defaultView = list?.workflows.find((v) => v.workflow.id === def.id)
  const at = (scope: ConfigScope): { scope: ConfigScope; folder?: string } => ({
    scope,
    ...(scope === 'project' && folder !== null ? { folder } : {}),
  })
  const cur = current
  const scope = cur !== undefined ? scopeOf(cur) : null
  // Another workflow opened: a rename or a delete begun for the last one is dropped.
  const curKey = cur !== undefined ? `${cur.layer}:${cur.workflow.id}` : ''
  useEffect(() => {
    setRenaming(null)
    setConfirmDelete(false)
  }, [curKey])

  /** Run a write; its error is a toast. Its value when it went through, else null. */
  const write = async <T,>(
    key: string,
    run: () => Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>,
  ): Promise<T | null> => {
    setBusy(key)
    const r = await run()
    setBusy(null)
    if (!r.ok) {
      toast({ level: 'error', message: r.error.message })
      return null
    }
    return r.value
  }

  const duplicate = async (to: ConfigScope): Promise<void> => {
    if (cur === undefined) return
    const v = await write('duplicate', () =>
      invoke('workflows.duplicate', { ...at(to), id: cur.workflow.id }),
    )
    if (v === null) return
    toast({
      level: 'info',
      message: `Made ${v.workflow.name} in ${to === 'user' ? 'your files' : 'this project'}.`,
    })
    onChanged(v.workflow.id)
  }

  const setDefault = async (to: ConfigScope): Promise<void> => {
    if (cur === undefined) return
    const d = await write('default', () => invoke('workflows.setDefault', { ...at(to), id: cur.workflow.id }))
    if (d === null) return
    toast({
      level: 'info',
      message: `Runs ${to === 'user' ? 'everywhere' : 'in this project'} now use ${cur.workflow.name}.`,
    })
    onChanged()
  }

  /** Back to the Built-in: take the key out where it is set, then from the user file too if that one still names another. */
  const switchBack = async (): Promise<void> => {
    let d = def
    for (let i = 0; i < 2 && d.id !== BUILTIN_WORKFLOW_ID && d.source !== 'none'; i++) {
      const source: ConfigScope = d.source
      const next = await write('builtin', () => invoke('workflows.setDefault', { ...at(source), id: null }))
      if (next === null) return
      d = next
    }
    toast({ level: 'info', message: 'Runs use the Built-in workflow again.' })
    onChanged()
  }

  const rename = async (name: string): Promise<void> => {
    if (cur === undefined || scope === null) return
    const v = await write('rename', () =>
      invoke('workflows.rename', { ...at(scope), id: cur.workflow.id, name }),
    )
    if (v === null) return
    // An unsaved edit stays, on the renamed file.
    moveDraft(cur, v)
    setRenaming(null)
    onChanged()
  }

  const remove = async (): Promise<void> => {
    if (cur === undefined || scope === null) return
    const ok = await write('delete', () => invoke('workflows.delete', { ...at(scope), id: cur.workflow.id }))
    setConfirmDelete(false)
    if (ok === null) return
    toast({ level: 'info', message: `Deleted ${cur.workflow.name}.` })
    navigate({ name: 'workflows' }, { force: true })
    onChanged(BUILTIN_WORKFLOW_ID)
  }

  const exportJson = async (): Promise<void> => {
    const wf = draft ?? cur?.workflow
    if (wf === undefined) return
    try {
      await navigator.clipboard.writeText(exportText(wf))
      toast({ level: 'info', message: `Copied ${wf.name} to the clipboard as JSON.` })
    } catch {
      toast({ level: 'error', message: 'Dim Factory could not use the clipboard.' })
    }
  }

  const doImport = async (): Promise<void> => {
    const taken = (list?.workflows ?? []).map((v) => v.workflow.id)
    const parsed = parseImport(importText, taken)
    if (!parsed.ok) {
      setImportError(parsed.message)
      return
    }
    setBusy('import')
    const r = await invoke('workflows.save', { ...at(importScope), workflow: parsed.workflow as Workflow })
    setBusy(null)
    if (!r.ok) {
      setImportError(r.error.message)
      return
    }
    setImportError(null)
    setImportText('')
    setImporting(false)
    toast({ level: 'info', message: `Imported ${r.value.workflow.name}.` })
    onChanged(r.value.workflow.id)
  }

  const copies = list?.workflows.filter((v) => !v.locked) ?? []
  // What ships with Dim Factory, locked: the Built-in first, then the examples (the Split builder).
  const shipped = list?.workflows.filter((v) => v.locked) ?? []
  const noProject = (s: ConfigScope): string | null =>
    s === 'project' && folder === null ? 'Choose a project folder first' : null

  return (
    <aside
      aria-label="Workflow library"
      data-testid="workflow-library"
      className="flex min-w-0 flex-col gap-3"
    >
      <FolderSelect folder={folder} folders={folders} onFolder={onFolder} />
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {`Workflows could not be listed: ${error}`}
        </p>
      )}
      <ul aria-label="Workflows" className="flex flex-col gap-0.5">
        {shipped.map((v) => (
          <Item
            key={`${v.layer}:${v.workflow.id}`}
            v={v}
            current={cur === v}
            isDefault={def.id === v.workflow.id}
          />
        ))}
        {copies.map((v) => (
          <Item
            key={`${v.layer}:${v.workflow.id}`}
            v={v}
            current={cur === v}
            isDefault={def.id === v.workflow.id}
          />
        ))}
      </ul>
      {copies.length === 0 && list !== null && (
        <p className="text-xs text-muted-foreground">
          No copies yet: duplicate the Built-in to make your own.
        </p>
      )}
      {(list?.issues.length ?? 0) > 0 && (
        <div data-testid="workflow-file-issues" className="flex flex-col gap-1">
          <p className="text-xs font-medium">Files that could not be used</p>
          <ul className="flex flex-col gap-1">
            {list?.issues.map((i) => (
              <li key={i.file} className="text-[11px] text-destructive" title={i.file}>
                {`${folderBaseName(i.file)}: ${i.message}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-col gap-1.5 border-t pt-3">
        <p data-testid="workflow-default" className="text-xs text-muted-foreground">
          {`Runs use ${defaultView?.workflow.name ?? def.id}${def.source === 'project' ? ' in this project' : def.source === 'user' ? ' everywhere' : ''}.`}
        </p>
        <Button
          variant="outline"
          size="sm"
          icon={<RotateCcw aria-hidden />}
          data-testid="workflow-switch-back"
          disabled={def.id === BUILTIN_WORKFLOW_ID || busy !== null}
          loading={busy === 'builtin'}
          onClick={() => void switchBack()}
          className="justify-start"
        >
          Switch back to Built-in
        </Button>
      </div>
      {cur !== undefined && (
        <div data-testid="workflow-actions" className="flex flex-col gap-1.5 border-t pt-3">
          <p className="truncate text-xs font-medium" title={cur.workflow.name}>
            {cur.workflow.name}
          </p>
          <ScopeMenu
            label={cur.locked ? DUPLICATE_TO_EDIT : 'Duplicate'}
            icon={<Copy aria-hidden />}
            testId="workflow-duplicate"
            disabled={busy !== null}
            problem={noProject}
            onPick={(s) => void duplicate(s)}
          />
          {!cur.locked &&
            (renaming !== null ? (
              <form
                className="flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (renaming.trim() !== '') void rename(renaming.trim())
                }}
              >
                <Input
                  autoFocus
                  aria-label="New name"
                  data-testid="workflow-rename-input"
                  value={renaming}
                  maxLength={WORKFLOW_LABEL_MAX}
                  onChange={(e) => setRenaming(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setRenaming(null)
                  }}
                  className="h-7 min-w-0 flex-1 text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  data-testid="workflow-rename-save"
                  loading={busy === 'rename'}
                >
                  Rename
                </Button>
              </form>
            ) : (
              <Button
                variant="outline"
                size="sm"
                icon={<Pencil aria-hidden />}
                data-testid="workflow-rename"
                disabled={busy !== null}
                onClick={() => setRenaming(cur.workflow.name)}
                className="justify-start"
              >
                Rename
              </Button>
            ))}
          <ScopeMenu
            label="Use by default"
            icon={<Star aria-hidden />}
            testId="workflow-use-default"
            disabled={busy !== null}
            problem={(s) => defaultProblem(cur, s, folder)}
            onPick={(s) => void setDefault(s)}
          />
          <Button
            variant="outline"
            size="sm"
            icon={<Upload aria-hidden />}
            data-testid="workflow-export"
            onClick={() => void exportJson()}
            className="justify-start"
          >
            Export
          </Button>
          <Tooltip content="Compare this workflow with others on test tasks, in the Workflow Lab">
            <Button
              variant="outline"
              size="sm"
              icon={<FlaskConical aria-hidden />}
              data-testid="workflow-trial"
              onClick={() =>
                navigate(`#/lab?${new URLSearchParams({ workflows: trialPick(cur.workflow.id) }).toString()}`)
              }
              className="justify-start"
            >
              Trial
            </Button>
          </Tooltip>
          {!cur.locked &&
            (confirmDelete ? (
              <div
                data-testid="workflow-delete-confirm"
                className="flex flex-col gap-1.5 rounded-md border p-2"
              >
                <p className="text-xs">{`Delete ${cur.workflow.name} from ${cur.layer === 'user' ? 'your files' : 'this project'}? This cannot be undone.`}</p>
                <div className="flex gap-1.5">
                  <Button
                    variant="destructive"
                    size="sm"
                    data-testid="workflow-delete-yes"
                    loading={busy === 'delete'}
                    onClick={() => void remove()}
                  >
                    Delete
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
                    Keep it
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant="outline"
                size="sm"
                icon={<Trash2 aria-hidden />}
                data-testid="workflow-delete"
                disabled={busy !== null}
                onClick={() => setConfirmDelete(true)}
                className="justify-start text-destructive"
              >
                Delete copy
              </Button>
            ))}
        </div>
      )}
      <div className="flex flex-col gap-1.5 border-t pt-3">
        {importing ? (
          <div data-testid="workflow-import" className="flex flex-col gap-1.5">
            <label htmlFor="workflow-import-text" className="text-xs font-medium">
              Paste a workflow (JSON, as Export copies it)
            </label>
            <Textarea
              id="workflow-import-text"
              data-testid="workflow-import-text"
              data-scroll-region="workflow-import"
              value={importText}
              onChange={(e) => {
                setImportText(e.target.value)
                setImportError(null)
              }}
              className="h-32 min-h-32 resize-none font-mono text-[11px] scroll-region"
            />
            <Select value={importScope} onValueChange={(v) => setImportScope(v as ConfigScope)}>
              <SelectTrigger size="sm" aria-label="Save it to" data-testid="workflow-import-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="user">{SCOPE_WORD.user}</SelectItem>
                <SelectItem value="project" disabled={folder === null}>
                  {SCOPE_WORD.project}
                </SelectItem>
              </SelectContent>
            </Select>
            {importError !== null && (
              <p role="alert" data-testid="workflow-import-error" className="text-xs text-destructive">
                {importError}
              </p>
            )}
            <div className="flex gap-1.5">
              <Button
                size="sm"
                data-testid="workflow-import-save"
                disabled={importText.trim() === '' || (importScope === 'project' && folder === null)}
                loading={busy === 'import'}
                onClick={() => void doImport()}
              >
                Import
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setImporting(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            icon={<ClipboardPaste aria-hidden />}
            data-testid="workflow-import-open"
            onClick={() => setImporting(true)}
            className="justify-start"
          >
            Import
          </Button>
        )}
      </div>
    </aside>
  )
}
