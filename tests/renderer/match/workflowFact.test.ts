// The Match page names each side's workflow in its card, and hides it with the other names until the pick.
import { describe, expect, it } from 'vitest'
import { HIDDEN, sideFacts } from '@renderer/pages/match/text.ts'

describe('a side’s workflow on the Match page', () => {
  it('the workflow its run used, else the one it named, else the folder’s default; hidden while names are', () => {
    const fact = (s: Parameters<typeof sideFacts>[0], hide = false): string | undefined =>
      sideFacts(s, { hide }).find((f) => f.key === 'workflow')?.value
    expect(
      fact({
        side: 'a',
        contestant: { vendor: 'claude', workflow: 'plain' },
        workflowUsed: { id: 'plain', name: 'Plain' },
      }),
    ).toBe('Plain')
    expect(fact({ side: 'a', contestant: { vendor: 'claude', workflow: 'plain' } })).toBe('plain')
    expect(fact({ side: 'b', contestant: { vendor: 'codex' } })).toBe('The folder’s default')
    expect(fact({ side: 'b', contestant: { vendor: 'codex', workflow: 'plain' } }, true)).toBe(HIDDEN)
  })
})
