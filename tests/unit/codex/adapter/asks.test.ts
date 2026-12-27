// A Codex command approval: the allow query never spans a line break, and a long command says how much is cut.
import { describe, expect, it } from 'vitest'
import { COMMAND_APPROVAL, askFor, matchingRule, ruleFor } from '@core/adapters/codex/asks.ts'

const ask = (command: string) =>
  askFor(
    COMMAND_APPROVAL,
    { itemId: 'i1', command, cwd: '/repo' },
    { requestId: 'r', expiresAt: 1, cwd: '/repo', changesOf: () => [] },
  )

describe('codex command approvals', () => {
  it.each(['\n', '\r', '\0'])('an exact rule never covers the command split over two lines (%j)', (br) => {
    const rule = ruleFor(ask('echo ok # rm -rf ~').query)
    expect(rule).toBeDefined()
    expect(matchingRule([rule!], ask('echo ok # rm -rf ~').query, '/repo')).toBe(rule)
    const two = ask(`echo ok #${br}rm -rf ~`)
    expect(two.query).toBeUndefined()
    expect(matchingRule([rule!], two.query, '/repo')).toBeUndefined()
  })

  it('shows the whole command, and says how much of a very long one is cut', () => {
    expect(ask('npm test\nrm x').event.detail).toBe('npm test\nrm x')
    const detail = ask('z'.repeat(5000)).event.detail
    expect(detail.length).toBeLessThanOrEqual(2000)
    const shown = /^z+/.exec(detail)?.[0].length ?? 0
    expect(detail).toContain(`(cut: ${5000 - shown} more characters not shown)`)
  })
})
