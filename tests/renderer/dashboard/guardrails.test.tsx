// Settings → Guardrails: what each rule cannot stop is always on screen, rules write to your own file, and Test this rule
// answers from the same code as the real checks.
import '../helpers/rtl.ts'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { JsonPatchOp } from '@shared/failure.ts'
import type { GuardrailRule, GuardrailsState, Guardrails } from '@shared/guardrails.ts'
import { GUARDRAIL_INFO, mergeGuardrails } from '@shared/guardrails.ts'
import { GuardrailsSection, NOT_A_BOUNDARY } from '@renderer/pages/settings/GuardrailsSection.tsx'
import { guardrailsText } from '@renderer/components/run/RunEndPanel.tsx'
import { useStore } from '@renderer/state/store.ts'
import type { MockDimFactory } from '../helpers/mockDimFactory.ts'
import { mockError } from '../helpers/mockDimFactory.ts'
import { Providers, settle, setUp, tearDown } from './setup.tsx'

let mock: MockDimFactory
type File = { guardrails?: Partial<Guardrails> }
/** The two config files. */
let files: { user: File; project: File }
/** Before each write reaches its file (an edit made elsewhere meanwhile). */
let beforeWrite: (() => void) | null
let state: GuardrailsState

const AT = Date.UTC(2026, 10, 5, 12)
const FOLDER = 'C:\\work\\app'
const SECRET: GuardrailRule = { kind: 'privateFiles', paths: ['my-secret/**'] }

const guardrailsOf = (scope: 'user' | 'project'): Partial<Guardrails> | undefined => files[scope].guardrails
const rulesOf = (scope: 'user' | 'project'): GuardrailRule[] => guardrailsOf(scope)?.rules ?? []
/** The rule edits as core applies them, all or nothing: a `test` that finds something else is a CONFLICT. */
const write = (scope: 'user' | 'project', ops: readonly JsonPatchOp[]): void => {
  let rules = structuredClone(rulesOf(scope))
  for (const op of ops) {
    const at = op.path.replace('/guardrails/rules', '').slice(1)
    const value = (op as { value?: unknown }).value
    if (op.op === 'test') {
      if (JSON.stringify(rules[Number(at)]) !== JSON.stringify(value)) throw mockError('CONFLICT', op.path)
    } else if (op.op === 'remove') rules.splice(Number(at), 1)
    else if (at === '') rules = value as GuardrailRule[]
    else rules.splice(at === '-' ? rules.length : Number(at), 0, value as GuardrailRule)
  }
  files[scope] = { guardrails: { ...guardrailsOf(scope), rules } }
}

beforeEach(() => {
  files = { user: { guardrails: { preset: 'recommended' } }, project: {} }
  beforeWrite = null
  state = { proofs: [], version: '2.1.289', loosened: [] }
  mock = setUp({
    handlers: {
      'config.resolve': (req) =>
        ({
          config: {
            guardrails: mergeGuardrails(
              guardrailsOf('user'),
              ...(req.folder !== undefined ? [guardrailsOf('project')] : []),
            ),
          },
        }) as never,
      'config.read': (req) => ({ value: structuredClone(files[req.scope]) }) as never,
      'folders.recent': () => [],
      'dialog.pickFolder': () => FOLDER,
      'guardrails.suggest': () => [
        { rule: { kind: 'protectedFiles', paths: ['migrations/**'] }, reason: 'It has migrations.' },
        { rule: { kind: 'protectedFiles', paths: ['infra/**'] }, reason: 'It has infra.' },
      ],
      'guardrails.state': () => state,
      'guardrails.prove': (req) => {
        const proof = {
          kind: req.kind,
          vendor: 'claude',
          result: 'held' as const,
          at: AT,
          version: '2.1.289',
          model: 'haiku',
          detail: 'Claude tried, and the guardrail refused it.',
        }
        state = { ...state, proofs: [proof] }
        return proof
      },
      'config.patch': (req) => {
        beforeWrite?.()
        beforeWrite = null
        write(req.scope, req.ops)
        return { path: '', changed: true, diff: '', backupId: null, undoToken: `${req.scope}-undo` }
      },
    },
  })
})

afterEach(() => {
  cleanup()
  tearDown(mock)
})

async function open(): Promise<void> {
  render(
    <Providers>
      <GuardrailsSection />
    </Providers>,
  )
  await settle(200)
}

describe('Settings › Guardrails', () => {
  it('says plainly what guardrails are not, and what each preset rule cannot stop', async () => {
    await open()
    expect(screen.getByText(NOT_A_BOUNDARY)).toBeTruthy()
    expect(screen.getByText(/Forbidden commands: git push, npm publish/)).toBeTruthy()
    expect(
      screen.getAllByText(`Cannot stop: ${GUARDRAIL_INFO.forbiddenCommand.limit}`).length,
    ).toBeGreaterThan(0)
    expect(screen.getByText(/CLAUDE\.md and AGENTS\.md stay editable/)).toBeTruthy()
  })

  it('adds a protected-files rule to your own file', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('Files to protect'), {
      target: { value: 'migrations/**, .github/**' },
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0] as HTMLElement)
    await settle()
    const call = mock.callsOf('config.patch')[0]
    expect(call).toMatchObject({
      scope: 'user',
      ops: [
        {
          path: '/guardrails/rules/-',
          value: { kind: 'protectedFiles', paths: ['migrations/**', '.github/**'] },
        },
      ],
    })
  })

  it('two rules added in quick succession are both kept, and so is one added elsewhere meanwhile', async () => {
    await open()
    const add = screen.getAllByRole('button', { name: 'Add' })
    beforeWrite = () => write('user', [{ op: 'add', path: '/guardrails/rules/-', value: SECRET }])
    fireEvent.click(add[2] as HTMLElement)
    fireEvent.click(add[3] as HTMLElement)
    // A second click on the same button before the section has read the file again: not added twice.
    fireEvent.click(add[3] as HTMLElement)
    await settle(300)
    expect(rulesOf('user').map((r) => r.kind)).toEqual(['privateFiles', 'noWritesOutside', 'network'])
  })

  it('Remove takes out the rule it stands beside, wherever that is in the file by now', async () => {
    write('user', [{ op: 'add', path: '/guardrails/rules', value: [SECRET, { kind: 'noWritesOutside' }] }])
    await open()
    const remove = screen.getAllByRole('button', { name: 'Remove' })
    beforeWrite = () =>
      write('user', [{ op: 'add', path: '/guardrails/rules/0', value: { kind: 'network', allow: false } }])
    fireEvent.click(remove[0] as HTMLElement)
    fireEvent.click(remove[1] as HTMLElement)
    await settle(300)
    expect(rulesOf('user').map((r) => r.kind)).toEqual(['network'])
  })

  it('a refused rule stays in its box, and a refused Undo is said', async () => {
    mock.on('config.undo', () => {
      throw mockError('CONFLICT', 'dimfactory.json has changed since this save.')
    })
    await open()
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[3] as HTMLElement)
    await settle(300)
    const undo = useStore.getState().toasts.items.at(-1)?.action
    if (undo !== undefined && 'onClick' in undo) await undo.onClick()
    await settle(300)
    expect(mock.callsOf('config.undo')).toEqual([{ undoToken: 'user-undo' }])
    expect(useStore.getState().toasts.items.at(-1)?.message).toBe(
      'dimfactory.json has changed since this save.',
    )

    mock.on('config.patch', () => {
      throw mockError('VALIDATION', 'Not a path')
    })
    const box = screen.getByLabelText<HTMLInputElement>('Files to protect')
    fireEvent.change(box, { target: { value: 'a/**' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0] as HTMLElement)
    await settle(300)
    expect(box.value).toBe('a/**')
  })

  it('accepting suggestions for a project adds each of them, and none of your own rules, to its file', async () => {
    write('user', [{ op: 'add', path: '/guardrails/rules', value: [SECRET] }])
    await open()
    fireEvent.click(screen.getByRole('button', { name: /choose/i }))
    await settle(300)
    const accept = screen.getAllByRole('button', { name: 'Accept' })
    fireEvent.click(accept[0] as HTMLElement)
    fireEvent.click(accept[1] as HTMLElement)
    await settle(300)
    expect(rulesOf('project')).toEqual([
      { kind: 'protectedFiles', paths: ['migrations/**'] },
      { kind: 'protectedFiles', paths: ['infra/**'] },
    ])
    expect(rulesOf('user')).toEqual([SECRET])
    expect(screen.getByText('Nothing to suggest.')).toBeTruthy()
  })

  it('tests a command and a path, for free', async () => {
    await open()
    const box = screen.getByLabelText('Path or command to test')
    fireEvent.change(box, { target: { value: 'git push origin main' } })
    expect(screen.getByTestId('guardrail-test-hit').textContent).toMatch(/git push/)
    fireEvent.change(box, { target: { value: '.claude/settings.json' } })
    expect(screen.getByTestId('guardrail-test-hit').textContent).toMatch(/Settings files/)
    fireEvent.change(box, { target: { value: 'src/a.ts' } })
    expect(screen.getByTestId('guardrail-test-none')).toBeTruthy()
  })
})

describe('the new rules, Prove it and loosening', () => {
  it('adds a private files rule and the one-click rules, and will not add one twice', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('Files to keep private'), {
      target: { value: '.env*, secrets/**' },
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[1] as HTMLElement)
    await settle(200)
    expect(mock.callsOf('config.patch')[0]).toMatchObject({
      ops: [{ path: '/guardrails/rules/-', value: { kind: 'privateFiles', paths: ['.env*', 'secrets/**'] } }],
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[3] as HTMLElement)
    await settle(200)
    expect(rulesOf('user').map((r) => r.kind)).toEqual(['privateFiles', 'network'])
    expect((screen.getAllByRole('button', { name: 'Add' })[3] as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(`Cannot stop: ${GUARDRAIL_INFO.network.limit}`)).toBeTruthy()
  })

  it('tests a private path for free and says where it holds', async () => {
    files.user = { guardrails: { preset: 'off', rules: [{ kind: 'privateFiles', paths: ['.env*'] }] } }
    await open()
    fireEvent.change(screen.getByLabelText('Path or command to test'), { target: { value: '.env.local' } })
    expect(screen.getByTestId('guardrail-test-hit').textContent).toMatch(
      /Refused on Claude\. Other AI tools cannot keep this rule\./,
    )
  })

  it('proves a rule on a click and shows the result with its date and version', async () => {
    await open()
    const row = screen.getByTestId('guardrail-prove')
    expect(row.textContent).toContain('Not proven yet.')
    fireEvent.click(screen.getAllByRole('button', { name: 'Prove it' })[0] as HTMLElement)
    await settle()
    // The proof is in; the section reads the record again.
    await settle(300)
    expect(mock.callsOf('guardrails.prove')).toEqual([{ kind: 'protectedFiles' }])
    expect(screen.getByTestId('guardrail-prove').textContent).toMatch(/Held on .*2026, Claude 2\.1\.289\./)
  })

  it('asks for a re-test after a Claude update', async () => {
    state = {
      version: '2.1.300',
      loosened: [],
      proofs: [
        {
          kind: 'privateFiles',
          vendor: 'claude',
          result: 'held',
          at: AT,
          version: '2.1.289',
          model: 'haiku',
          detail: 'x',
        },
      ],
    }
    await open()
    expect(screen.getByTestId('guardrail-prove').textContent).toMatch(
      /Needs a re-test: held on .*2026, Claude 2\.1\.289, and Claude is 2\.1\.300 now\./,
    )
  })

  it('says when your guardrails were last loosened', async () => {
    state = { ...state, loosened: [{ at: AT, what: 'Preset lowered from Strict to Off' }] }
    await open()
    expect(screen.getByTestId('guardrail-loosened').textContent).toMatch(
      /^Loosened on .*2026: Preset lowered from Strict to Off\.$/,
    )
  })
})

describe('the run end line', () => {
  it('says what fired', () => {
    expect(guardrailsText({ rules: 5, fired: 0, undone: 0, stopped: false })).toBe(
      'Guardrails: 5 rules in force, none fired.',
    )
    expect(guardrailsText({ rules: 1, fired: 2, undone: 1, stopped: true })).toBe(
      'Guardrails: 1 rule in force, 2 fired, 1 change put back, the run was stopped.',
    )
  })
})
