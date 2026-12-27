// The inspector's controls: a labelled row, a menu with an "As settings say" choice for a value left unset, a text
// box and a number box that commit on Enter and on leaving them (Escape puts the value back), and the Auto · On · Off
// choice. UI standards: every control keeps one width whatever it shows.
import { useEffect, useId, useState } from 'react'
import type { NodeState } from '@shared/workflow.ts'
import { NODE_STATES } from '@shared/workflow.ts'
import { Input } from '../../components/ui/Input.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/Select.tsx'
import { Textarea } from '../../components/ui/Textarea.tsx'
import { cn } from '../../lib/cn.ts'
import { AS_SETTINGS, STATE_HINT, STATE_LABEL } from '../../components/workflow/text.ts'

/** The menu value of "not set" (Radix Select reserves the empty string). */
export const UNSET = '__unset'

export function Row({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string | undefined
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
      {hint !== undefined && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

export interface Choice<T extends string> {
  value: T
  label: string
  disabled?: string | undefined
}

/** A menu; `unset` adds a first choice for "not set" (shown as `unsetLabel`). */
export function ChoiceSelect<T extends string>({
  id,
  label,
  value,
  choices,
  unset,
  unsetLabel = AS_SETTINGS,
  disabled,
  onChange,
}: {
  id: string
  label: string
  value: T | undefined
  choices: readonly Choice<T>[]
  unset?: boolean
  unsetLabel?: string
  disabled?: boolean
  onChange: (v: T | undefined) => void
}): React.JSX.Element {
  return (
    <Row label={label} htmlFor={id}>
      <Select
        value={value ?? UNSET}
        disabled={disabled === true}
        onValueChange={(v) => onChange(v === UNSET ? undefined : (v as T))}
      >
        <SelectTrigger id={id} size="sm" data-testid={id} aria-label={label} className="w-full">
          <SelectValue placeholder={unsetLabel} />
        </SelectTrigger>
        <SelectContent>
          {unset === true && (
            <SelectItem value={UNSET} data-testid={`${id}-option-unset`}>
              {unsetLabel}
            </SelectItem>
          )}
          {choices.map((c) => (
            <SelectItem
              key={c.value}
              value={c.value}
              disabled={c.disabled !== undefined}
              title={c.disabled}
              data-testid={`${id}-option-${c.value}`}
            >
              {c.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  )
}

/** A text box that commits on Enter and on blur; empty commits `undefined` when `optional`. */
export function TextField({
  id,
  label,
  value,
  placeholder,
  optional,
  maxLength,
  multiline,
  disabled,
  hint,
  onCommit,
}: {
  id: string
  label: string
  value: string | undefined
  placeholder?: string
  optional?: boolean
  maxLength?: number
  multiline?: boolean
  disabled?: boolean
  hint?: string
  onCommit: (v: string | undefined) => void
}): React.JSX.Element {
  const [text, setText] = useState(value ?? '')
  useEffect(() => setText(value ?? ''), [value])
  const commit = (): void => {
    const t = text.trim()
    if (t === '' && optional !== true) {
      setText(value ?? '')
      return
    }
    const next = t === '' ? undefined : t
    if (next !== value) onCommit(next)
  }
  const common = {
    id,
    'data-testid': id,
    value: text,
    disabled: disabled === true,
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    onBlur: commit,
  }
  return (
    <Row label={label} htmlFor={id} hint={hint}>
      {multiline === true ? (
        <Textarea
          {...common}
          rows={2}
          onChange={(e) => setText(e.target.value)}
          data-scroll-region={id}
          className="h-14 min-h-14 resize-none text-xs scroll-region"
          onKeyDown={(e) => {
            if (e.key === 'Escape') setText(value ?? '')
          }}
        />
      ) : (
        <Input
          {...common}
          onChange={(e) => setText(e.target.value)}
          className="h-7 text-xs"
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') setText(value ?? '')
          }}
        />
      )}
    </Row>
  )
}

/** A number box (whole numbers unless `step` says otherwise); empty is `undefined` when `optional`. */
export function NumberField({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  optional,
  placeholder,
  disabled,
  onCommit,
}: {
  id: string
  label: string
  value: number | undefined
  min: number
  max: number
  step?: number
  optional?: boolean
  placeholder?: string
  disabled?: boolean
  onCommit: (v: number | undefined) => void
}): React.JSX.Element {
  const errorId = useId()
  const [text, setText] = useState(value !== undefined ? String(value) : '')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setText(value !== undefined ? String(value) : '')
    setError(null)
  }, [value])
  const commit = (): void => {
    const t = text.trim()
    if (t === '') {
      if (optional === true) {
        setError(null)
        if (value !== undefined) onCommit(undefined)
      } else setText(value !== undefined ? String(value) : '')
      return
    }
    const n = Number(t)
    const whole = step >= 1
    if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) {
      setError(`${whole ? 'A whole number' : 'A number'} from ${min} to ${max}`)
      return
    }
    setError(null)
    if (n !== value) onCommit(n)
  }
  return (
    <Row label={label} htmlFor={id}>
      <Input
        id={id}
        data-testid={id}
        inputMode={step >= 1 ? 'numeric' : 'decimal'}
        value={text}
        disabled={disabled === true}
        aria-invalid={error !== null || undefined}
        aria-describedby={errorId}
        {...(placeholder !== undefined ? { placeholder } : {})}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') {
            setText(value !== undefined ? String(value) : '')
            setError(null)
          }
        }}
        className="h-7 text-xs"
      />
      {/* Always there (one line), so an error never moves what is below it. */}
      <p
        id={errorId}
        role={error !== null ? 'alert' : undefined}
        className="min-h-4 text-[11px] text-destructive"
      >
        {error ?? ''}
      </p>
    </Row>
  )
}

/** Auto · On · Off as one segmented control of three equal parts. */
export function StateField({
  id,
  label = 'Runs',
  value,
  disabled,
  fixed,
  onChange,
}: {
  id: string
  label?: string
  value: NodeState
  disabled?: boolean
  /** The step always runs: shown, not changed. */
  fixed?: string
  onChange: (v: NodeState) => void
}): React.JSX.Element {
  if (fixed !== undefined) {
    return (
      <Row label={label}>
        <p data-testid={id} className="flex h-7 items-center text-xs">
          {fixed}
        </p>
      </Row>
    )
  }
  return (
    <Row label={label}>
      <div
        role="radiogroup"
        aria-label={label}
        data-testid={id}
        className="grid grid-cols-3 gap-0.5 rounded-md bg-muted p-0.5"
      >
        {NODE_STATES.map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={value === s}
            title={STATE_HINT[s]}
            disabled={disabled === true}
            data-testid={`${id}-${s}`}
            onClick={() => {
              if (value !== s) onChange(s)
            }}
            className={cn(
              'h-6 rounded-[5px] text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
              value === s
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {STATE_LABEL[s]}
          </button>
        ))}
      </div>
    </Row>
  )
}
