// The Agents tab: the built-in agents (locked: Duplicate makes an editable copy; the internal Re-checker cannot be
// duplicated), then your copies and the project's. A copy's editor: its name, what it is for, its role, the settings a
// node that uses it takes unless it sets its own, and its prompt (a fixed-height box, the screen's one inner scroll
// region) with the placeholders its role allows as chips that insert at the cursor. Save goes through agents.save,
// which checks the prompt for the role; its refusal is shown under the box.
import { Copy, Lock, Save, Trash2, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ConfigScope } from '@shared/config-schema.ts'
import { AGENT_NAME_MAX, AGENT_ROLES, WORKFLOW_DESCRIPTION_MAX, isReadonlyRole } from '@shared/workflow.ts'
import type { Agent, AgentDefaults, AgentDetail, AgentRole, AgentsList, NodeMode } from '@shared/workflow.ts'
import { EXTENSION_LEVELS, EXTENSION_LEVEL_LABEL } from '@shared/extensions.ts'
import type { ExtensionLevel } from '@shared/extensions.ts'
import type { ProbeView } from '@shared/vendors.ts'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/DropdownMenu.tsx'
import { Textarea } from '../../components/ui/Textarea.tsx'
import { LAYER_WORD, MODE_WORD, ROLE_LABEL } from '../../components/workflow/text.ts'
import { invoke } from '../../ipc/client.ts'
import { cn } from '../../lib/cn.ts'
import { href, navigate, parseHash } from '../../lib/router.ts'
import { toast } from '../../state/toasts.ts'
import { PlaceholderChips } from '../settings/prompts/PlaceholderChips.tsx'
import { insertAt, placeholderTag } from '../settings/prompts/model.ts'
import { ChoiceSelect, TextField } from './fields.tsx'
import { VendorModel } from './Inspector.tsx'
import { LeaveGuard } from './LeaveGuard.tsx'
import { SCOPE_WORD } from './Library.tsx'

const agentHref = (id: string): string => href({ name: 'workflows', query: { tab: 'agents', agent: id } })

export function AgentLibrary({
  list,
  error,
  selected,
}: {
  list: AgentsList | null
  error: string | null
  selected: string | null
}): React.JSX.Element {
  const builtins = list?.agents.filter((v) => v.locked) ?? []
  const copies = list?.agents.filter((v) => !v.locked) ?? []
  const item = (v: AgentsList['agents'][number]): React.JSX.Element => (
    <li key={`${v.layer}:${v.agent.id}`}>
      <a
        href={agentHref(v.agent.id)}
        data-testid={`agent-item-${v.agent.id}`}
        aria-current={selected === v.agent.id ? 'page' : undefined}
        className={cn(
          'flex flex-col gap-0.5 rounded-md px-2 py-1 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          selected === v.agent.id && 'bg-accent',
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {v.locked && <Lock aria-label="Locked" className="size-3 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 flex-1 truncate text-sm">{v.agent.name}</span>
          {v.issues.length > 0 && (
            <span className="shrink-0 text-[11px] text-destructive">{v.issues.length}</span>
          )}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {`${ROLE_LABEL[v.agent.role]} · ${v.internal ? 'Internal' : LAYER_WORD[v.layer]}`}
        </span>
      </a>
    </li>
  )
  return (
    <aside aria-label="Agent library" data-testid="agent-library" className="flex min-w-0 flex-col gap-3">
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {`Agents could not be listed: ${error}`}
        </p>
      )}
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium text-muted-foreground">Your copies</p>
        {copies.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            None yet: duplicate a built-in agent to make your own.
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">{copies.map(item)}</ul>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium text-muted-foreground">Built in</p>
        <ul className="flex flex-col gap-0.5">{builtins.map(item)}</ul>
      </div>
      {(list?.issues.length ?? 0) > 0 && (
        <ul data-testid="agent-file-issues" className="flex flex-col gap-1">
          {list?.issues.map((i) => (
            <li key={i.file} title={i.file} className="text-[11px] text-destructive">
              {i.message}
            </li>
          ))}
        </ul>
      )}
    </aside>
  )
}

interface Form {
  name: string
  description: string | undefined
  role: AgentRole
  defaults: AgentDefaults
  prompt: string
}
const formOf = (d: AgentDetail): Form => ({
  name: d.agent.name,
  description: d.agent.description,
  role: d.agent.role,
  defaults: d.agent.defaults ?? {},
  prompt: d.prompt.text,
})
const sameForm = (a: Form, b: Form): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The agent the form describes, as agents.save takes it (empty values left out). */
export function agentOf(base: Agent, f: Form): Agent {
  const defaults = Object.fromEntries(
    Object.entries(f.defaults).filter(([, v]) => v !== undefined),
  ) as AgentDefaults
  const { description: _d, defaults: _f, ...rest } = base
  return {
    ...rest,
    name: f.name.trim(),
    role: f.role,
    ...(f.description !== undefined && f.description.trim() !== ''
      ? { description: f.description.trim() }
      : {}),
    ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
  }
}

export function AgentEditor({
  id,
  folder,
  probes,
  onChanged,
}: {
  id: string
  folder: string | null
  probes: readonly ProbeView[]
  /** A write went through: list again. */
  onChanged: () => void
}): React.JSX.Element {
  const [detail, setDetail] = useState<AgentDetail | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const caret = useRef<number | null>(null)

  useEffect(() => {
    let live = true
    void invoke('agents.get', { id, ...(folder !== null ? { folder } : {}) }).then((r) => {
      if (!live) return
      if (r.ok) {
        setDetail(r.value)
        setForm(formOf(r.value))
        setLoadError(null)
      } else setLoadError(r.error.message)
    })
    return () => {
      live = false
    }
  }, [id, folder])

  // After a chip's insert, the cursor goes after it (the user's action: the box may bring it into view).
  useEffect(() => {
    const el = box.current
    const at = caret.current
    if (el === null || at === null) return
    caret.current = null
    el.focus({ preventScroll: true })
    el.setSelectionRange(at, at)
  }, [form?.prompt])

  if (loadError !== null) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {loadError}
      </p>
    )
  }
  if (detail === null || form === null) {
    return <p className="text-sm text-muted-foreground">Loading the agent…</p>
  }
  const locked = detail.locked
  const scope: ConfigScope | null = detail.layer === 'builtin' ? null : detail.layer
  const dirty = !sameForm(form, formOf(detail))
  const set = (patch: Partial<Form>): void => {
    setForm({ ...form, ...patch })
    setSaveError(null)
  }
  const setDefault = <K extends keyof AgentDefaults>(key: K, value: AgentDefaults[K] | undefined): void => {
    const next = { ...form.defaults }
    if (value === undefined) delete next[key]
    else next[key] = value
    set({ defaults: next })
  }
  const insert = (name: string): void => {
    const el = box.current
    const start = el !== null && document.activeElement === el ? el.selectionStart : form.prompt.length
    const end = el !== null && document.activeElement === el ? el.selectionEnd : start
    const next = insertAt(form.prompt, start, end, placeholderTag(name))
    caret.current = next.caret
    set({ prompt: next.text })
  }
  const at = (s: ConfigScope): { scope: ConfigScope; folder?: string } => ({
    scope: s,
    ...(s === 'project' && folder !== null ? { folder } : {}),
  })

  const save = async (): Promise<void> => {
    if (scope === null) return
    const sent = form
    setBusy('save')
    const r = await invoke('agents.save', {
      ...at(scope),
      agent: agentOf(detail.agent, sent),
      prompt: sent.prompt,
    })
    setBusy(null)
    if (!r.ok) {
      setSaveError(r.error.message)
      return
    }
    setDetail(r.value)
    // What was typed while it was being saved stays, as an unsaved change.
    setForm((cur) => (cur !== null && !sameForm(cur, sent) ? cur : formOf(r.value)))
    toast({ level: 'info', message: `Saved ${r.value.agent.name}.` })
    onChanged()
  }
  const duplicate = async (to: ConfigScope): Promise<void> => {
    setBusy('duplicate')
    const r = await invoke('agents.duplicate', { ...at(to), id: detail.agent.id })
    setBusy(null)
    if (!r.ok) {
      toast({ level: 'error', message: r.error.message })
      return
    }
    toast({ level: 'info', message: `Made ${r.value.agent.name}: edit its prompt here.` })
    onChanged()
    navigate(agentHref(r.value.agent.id))
  }
  const remove = async (): Promise<void> => {
    if (scope === null) return
    setBusy('delete')
    const r = await invoke('agents.delete', { ...at(scope), id: detail.agent.id })
    setBusy(null)
    setConfirmDelete(false)
    if (!r.ok) {
      toast({ level: 'error', message: r.error.message })
      return
    }
    toast({ level: 'info', message: `Deleted ${detail.agent.name}.` })
    onChanged()
    navigate(href({ name: 'workflows', query: { tab: 'agents' } }), { force: true })
  }

  const errors = detail.prompt.issues
  const readOnlyRole = isReadonlyRole(form.role)
  const modes = [
    { value: 'readonly' as NodeMode, label: MODE_WORD.readonly },
    {
      value: 'autoedit' as NodeMode,
      label: MODE_WORD.autoedit,
      ...(readOnlyRole ? { disabled: `${ROLE_LABEL[form.role]} only reads` } : {}),
    },
  ]
  return (
    <div data-testid="agent-editor" data-agent={detail.agent.id} className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center gap-2">
        {locked && <Lock aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{detail.agent.name}</h2>
        <Badge variant="outline">{detail.internal ? 'Internal' : LAYER_WORD[detail.layer]}</Badge>
        {locked ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={detail.internal || busy !== null}>
              <Button size="sm" icon={<Copy aria-hidden />} data-testid="agent-duplicate">
                Duplicate
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {(['user', 'project'] as const).map((s) => (
                <DropdownMenuItem
                  key={s}
                  data-testid={`agent-duplicate-${s}`}
                  disabled={s === 'project' && folder === null}
                  onSelect={() => void duplicate(s)}
                >
                  {SCOPE_WORD[s]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : confirmDelete ? (
          <span data-testid="agent-delete-confirm" className="flex items-center gap-1.5">
            <span className="text-xs">Delete it? This cannot be undone.</span>
            <Button
              variant="destructive"
              size="sm"
              data-testid="agent-delete-yes"
              loading={busy === 'delete'}
              onClick={() => void remove()}
            >
              Delete
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
              Keep it
            </Button>
          </span>
        ) : (
          <Button
            variant="outline"
            size="sm"
            icon={<Trash2 aria-hidden />}
            data-testid="agent-delete"
            disabled={busy !== null}
            onClick={() => setConfirmDelete(true)}
          >
            Delete copy
          </Button>
        )}
      </div>
      {detail.internal && (
        <p className="text-xs text-muted-foreground">
          Dim Factory runs this one itself: it cannot be duplicated.
        </p>
      )}
      {locked && !detail.internal && (
        <p className="text-xs text-muted-foreground">
          Built-in agents are locked: duplicate one to change its prompt.
        </p>
      )}
      {detail.issues.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {detail.issues.map((m, i) => (
            <li key={i} className="text-xs text-destructive">
              {m}
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
        <TextField
          id="agent-name"
          label="Name"
          value={form.name}
          maxLength={AGENT_NAME_MAX}
          disabled={locked}
          onCommit={(name) => {
            if (name !== undefined) set({ name })
          }}
        />
        <ChoiceSelect<AgentRole>
          id="agent-role"
          label="Role"
          value={form.role}
          choices={AGENT_ROLES.filter((r) => r !== 'recheck' || form.role === 'recheck').map((r) => ({
            value: r,
            label: ROLE_LABEL[r],
          }))}
          disabled={locked}
          onChange={(role) => {
            if (role !== undefined) set({ role })
          }}
        />
      </div>
      <TextField
        id="agent-description"
        label="What it is for"
        value={form.description}
        optional
        multiline
        maxLength={WORKFLOW_DESCRIPTION_MAX}
        disabled={locked}
        onCommit={(description) => set({ description })}
      />
      <fieldset className="grid grid-cols-3 gap-3 rounded-md border p-2 max-lg:grid-cols-1">
        <legend className="px-1 text-xs font-medium">Defaults (a node that uses it may set its own)</legend>
        <VendorModel
          id="agent-defaults"
          vendor={form.defaults.vendor}
          model={form.defaults.model}
          effort={form.defaults.effort}
          probes={probes}
          disabled={locked}
          onChange={(v) => {
            const next = { ...form.defaults }
            for (const [k, value] of Object.entries(v) as [keyof AgentDefaults, unknown][]) {
              if (value === undefined) delete next[k]
              else (next as Record<string, unknown>)[k] = value
            }
            set({ defaults: next })
          }}
        />
        <ChoiceSelect<NodeMode>
          id="agent-mode"
          label="Mode"
          value={form.defaults.mode}
          choices={modes}
          unset
          disabled={locked}
          onChange={(m) => setDefault('mode', m)}
        />
        <ChoiceSelect<ExtensionLevel>
          id="agent-extensions"
          label="Extensions"
          value={form.defaults.extensions}
          choices={EXTENSION_LEVELS.map((l) => ({ value: l, label: EXTENSION_LEVEL_LABEL[l] }))}
          unset
          disabled={locked}
          onChange={(l) => setDefault('extensions', l)}
        />
      </fieldset>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="agent-prompt" className="text-xs font-medium text-muted-foreground">
          {`Prompt (${detail.prompt.name})`}
        </label>
        <PlaceholderChips allowed={detail.prompt.allowed} required={[]} disabled={locked} onInsert={insert} />
        <Textarea
          ref={box}
          id="agent-prompt"
          data-testid="agent-prompt"
          data-scroll-region="agent-prompt"
          value={form.prompt}
          readOnly={locked}
          spellCheck={false}
          onChange={(e) => set({ prompt: e.target.value })}
          className="h-80 min-h-80 resize-none font-mono text-xs scroll-region"
        />
        {errors.length > 0 && (
          <ul data-testid="agent-prompt-issues" className="flex flex-col gap-0.5">
            {errors.map((i, k) => (
              <li
                key={k}
                className={cn(
                  'text-xs',
                  i.severity === 'error' ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {i.line !== undefined ? `Line ${i.line}: ${i.message}` : i.message}
              </li>
            ))}
          </ul>
        )}
      </div>
      {!locked && (
        <div className="flex items-center gap-2">
          <p
            id="agent-save-status"
            data-testid="agent-save-status"
            role={saveError !== null ? 'alert' : undefined}
            title={saveError ?? undefined}
            className={cn(
              'min-w-0 flex-1 truncate text-xs',
              saveError !== null ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {busy === 'save' ? 'Saving…' : (saveError ?? (dirty ? 'Unsaved changes' : 'Saved'))}
          </p>
          <Button
            variant="outline"
            size="sm"
            icon={<Undo2 aria-hidden />}
            data-testid="agent-discard"
            disabled={!dirty || busy !== null}
            onClick={() => {
              setForm(formOf(detail))
              setSaveError(null)
            }}
          >
            Discard
          </Button>
          <Button
            size="sm"
            icon={<Save aria-hidden />}
            data-testid="agent-save"
            aria-describedby="agent-save-status"
            disabled={!dirty || form.name.trim() === ''}
            loading={busy === 'save'}
            onClick={() => void save()}
          >
            Save
          </Button>
        </div>
      )}
      {!locked && (
        <LeaveGuard
          dirty={dirty}
          name={detail.agent.name}
          keepable={false}
          stays={(t) => {
            const r = parseHash(t)
            return r.name === 'workflows' && r.query['tab'] === 'agents' && r.query['agent'] === id
          }}
          onDiscard={() => setForm(formOf(detail))}
        />
      )}
    </div>
  )
}
