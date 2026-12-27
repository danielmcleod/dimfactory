// A run is only reported clean or fixed on evidence (the reducer only). What did not run, was not read or was skipped
// leaves the run with findings open: a check that did not run after Fix, a failure from an earlier round, a re-check
// with nothing to read, a reviewer that did not answer, and a finding Fix says it skipped.
import { describe, expect, it } from 'vitest'
import type { SourceParseStatus } from '@shared/findings.ts'
import { parseFindings } from '@core/findings/parse.ts'
import { FIX_STOP_TEXT, SKIP_REASON } from '@core/supervisor/machine.ts'
import type { FindingInput, RunConfig } from '@core/supervisor/types.ts'
import { VFlow, changed, result, trusted, verifyFlowConfig, verifyMust } from '../verify/machine-helpers.ts'
import type { VerifyOptions } from '../verify/machine-helpers.ts'
import { must } from '../supervisor/helpers.review.ts'
import { makeRun, okReport } from '../supervisor/helpers.ts'

interface Options extends VerifyOptions {
  loop?: boolean
  loopRecheck?: boolean
  quiet?: boolean
  security?: boolean
}

class HFlow extends VFlow {
  constructor(o: Options = {}) {
    const base = { beforeFix: false, critic: false, auto: true, ...o }
    super(base)
    const c: RunConfig = verifyFlowConfig(base)
    if (o.loop === true) c.fixLoop = { rounds: 3, recheck: o.loopRecheck ?? true }
    if (o.quiet === true) c.fixTrigger = 'evidence'
    if (o.security === true) c.passes.security = { ...c.passes.security, enabled: true, model: 'haiku' }
    this.state = makeRun(c)
  }

  /** The re-check answers `text`. */
  recheck(text: string): this {
    const req = this.req(
      (r) => r.kind === 'preflight' && r.mode === 'passBoundary' && r.step === 'recheck',
      'passBoundary recheck',
    )
    this.send({ t: 'preflight-result', req, report: { ...okReport(), mode: 'passBoundary' } })
    const spawnNo = this.state.steps.recheck.proc?.spawnNo ?? 0
    this.send({ t: 'adapter', step: 'recheck', spawnNo, ev: { type: 'done', result: text } })
    this.send({ t: 'exit', step: 'recheck', spawnNo, code: 0, signal: null, ranMs: 4000 })
    return this
  }

  /** Implement, then verify:1 with `test` failing and `lint` passing, then Review's findings and the join. */
  toTwoCommands(findings: FindingInput[]): this {
    this.toS1()
    this.check([trusted('test'), trusted('lint')])
    this.round([result('test', 'fail'), result('lint', 'pass')], [verifyMust('test')])
    this.snapshot('post-verify-1', 'tree-changed')
    this.toJoinAfterVerify('ok', 'none', findings)
    return this
  }

  /** verify:2 runs the trusted `test`, and it passes. */
  verifyPasses(): this {
    this.check([trusted('test')], 'verify:2')
    this.round([result('test', 'pass')], [], 'verify:2')
    return this
  }

  /** Fix answers `text` and its end snapshot cannot be taken. */
  fixWithoutSnapshot(text: string): this {
    this.toFixSpawned()
    this.ev('fix', { type: 'done', result: text })
    this.exit('fix')
    this.reconcile('end-of-pass')
    const req = this.req((r) => r.kind === 'snapshot' && r.label === 'S2', 'S2')
    this.send({
      t: 'snapshot-failed',
      req,
      failure: { category: 'snapshot_failed', message: 'index.lock', raw: '', classifiedBy: 'app' },
    })
    return this
  }
}

describe('a check that failed and did not run after Fix', () => {
  it.each([
    ['one Fix', false],
    ['Fix until green', true],
  ])('%s: its script changed and Auto skipped it, so the run is not fixed', (_name, loop) => {
    const f = new HFlow({ loop })
    f.toVerified(result('test', 'fail'), [verifyMust('test')])
    f.toJoinAfterVerify('none')
    f.fixToS2()
    f.check([changed('test')], 'verify:2')
    f.round([result('test', 'skipped-untrusted')], [], 'verify:2')
    expect(f.step('verify:2').status).toBe('skipped')
    expect(f.state.outcome).toBe('findings-open')
    expect(f.state.notes.some((n) => n.startsWith('test did not run after Fix'))).toBe(true)
  })

  it('Fix until green stops there: another Fix has nothing to work on', () => {
    const f = new HFlow({ loop: true }).toTwoCommands([must('r1')])
    f.fixToS2('t2')
    f.check([changed('test'), trusted('lint')], 'verify:2')
    f.round([result('test', 'skipped-untrusted'), result('lint', 'pass')], [], 'verify:2')
    f.recheck('F1 resolved')
    expect(f.state.outcome).toBe('findings-open')
    expect(f.state.fixLoop?.rounds).toHaveLength(1)
    expect(f.state.fixLoop?.stop).toEqual({ reason: 'no-progress', text: FIX_STOP_TEXT.notRun(['test']) })
  })

  it('a command an earlier round broke stays open until it passes', () => {
    const f = new HFlow({ loop: true }).toTwoCommands([must('r1'), must('r2')])
    f.fixToS2('t2')
    f.check([trusted('test'), trusted('lint')], 'verify:2')
    f.round([result('test', 'pass'), result('lint', 'fail')], [verifyMust('lint')], 'verify:2')
    f.recheck('F1 resolved\nF2 resolved')
    expect(f.state.fixLoop?.rounds[0]?.failing).toEqual(['lint'])
    f.snapshot('post-round', 't2')
    f.fixToS2('t3')
    f.check([trusted('test'), changed('lint')], 'verify:2')
    f.round([result('test', 'pass'), result('lint', 'skipped-untrusted')], [], 'verify:2')
    expect(f.state.fixLoop?.rounds[1]?.failing).toEqual(['lint'])
    expect(f.state.outcome).toBe('findings-open')
  })
})

describe('a re-check with nothing to read', () => {
  it('Fix until green: the findings stay open', () => {
    const f = new HFlow({ loop: true })
    f.toVerified(result('test', 'pass'))
    f.toJoinAfterVerify('ok', 'none', [must('r1')])
    f.fixWithoutSnapshot('F1 fixed')
    f.verifyPasses()
    expect(f.step('recheck')).toMatchObject({ status: 'skipped', reason: SKIP_REASON.noSnapshot })
    expect(f.state.fixLoop?.rounds[0]?.open).toEqual([1])
    expect(f.state.outcome).not.toBe('fixed')
  })
})

describe('a finding Fix says it skipped', () => {
  it.each([
    ['F1 skipped: too hard', 'findings-open'],
    ['F1 fixed', 'fixed'],
    ['F1 disputed: the code is right', 'fixed'],
    ['Done.', 'fixed'],
  ])('%s ends %s', (text, outcome) => {
    const f = new HFlow()
    f.toVerified(result('test', 'pass'))
    f.toJoinAfterVerify('ok', 'none', [must('r1')])
    f.toFixSpawned()
    f.ev('fix', { type: 'done', result: text })
    f.exit('fix')
    f.reconcile('end-of-pass')
    f.snapshot('S2', 'tree-fixed')
    f.verifyPasses()
    expect(f.state.outcome).toBe(outcome)
    expect(f.state.notes.includes('Fix skipped F1, so it is still open.')).toBe(outcome === 'findings-open')
  })
})

describe('a Fix that changed no file', () => {
  /** Fix answers `text`; its end snapshot is its start. */
  const untouched = (o: Options, text: string, findings = [must('r1')]): HFlow => {
    const f = new HFlow(o)
    f.toVerified(result('test', 'pass'))
    f.toJoinAfterVerify('ok', 'none', findings)
    f.toFixSpawned()
    f.ev('fix', { type: 'done', result: text })
    f.exit('fix')
    f.reconcile('end-of-pass')
    const tree = f.state.steps.fix.startSnap?.tree
    if (tree === undefined) throw new Error('Fix has no start snapshot')
    f.snapshot('S2', tree)
    f.verifyPasses()
    return f
  }

  it.each([
    ['I could not make any edits.', 'findings-open'],
    ['', 'findings-open'],
    ['F1 fixed', 'findings-open'],
    ['F1 disputed: the code is right', 'fixed'],
  ])('and answered "%s" ends %s', (text, outcome) => {
    const f = untouched({}, text)
    expect(f.state.notes).toContain('Fix made no changes.')
    expect(f.state.outcome).toBe(outcome)
    expect(f.state.notes.includes('Fix changed no files, so F1 is still open.')).toBe(
      outcome === 'findings-open',
    )
  })

  it('names only what it did not dispute', () => {
    const f = untouched({}, 'F1 disputed: the code is right\nF2 fixed', [must('r1'), must('r2')])
    expect(f.state.outcome).toBe('findings-open')
    expect(f.state.notes).toContain('Fix changed no files, so F2 is still open.')
  })

  it('Fix until green without a re-check: the round is not green', () => {
    const f = untouched({ loop: true, loopRecheck: false }, 'F1 fixed')
    expect(f.state.fixLoop?.rounds[0]?.open).toEqual([1])
    expect(f.state.fixLoop?.stop).toEqual({ reason: 'no-progress', text: FIX_STOP_TEXT.noChange(1) })
    expect(f.state.outcome).toBe('fix-stopped')
  })
})

describe('quieter reviews: clean only when every reviewer answered', () => {
  const reviewed = (status: SourceParseStatus, findings: FindingInput[] = []): HFlow => {
    const f = new HFlow({ quiet: true })
    f.toVerified(result('test', 'pass'))
    f.toJoinAfterVerify(status, 'none', findings)
    return f
  }

  it('an answer that is prose, not findings, leaves findings open with a note', () => {
    const p = parseFindings('There is a serious bug: the discount is applied twice on reload.', 'review')
    const f = reviewed(p.parse.status, p.findings)
    expect(f.step('fix').reason).toBe(SKIP_REASON.noEvidence)
    expect(f.state.outcome).toBe('findings-open')
    expect(f.state.notes.some((n) => n.includes('could not be read as a list of findings'))).toBe(true)
  })

  it('no findings is clean', () => {
    expect(reviewed('none').state.outcome).toBe('clean')
  })

  it('going on without a failed reviewer is not clean', () => {
    const f = new HFlow({ quiet: true })
    f.toVerified(result('test', 'pass'))
    f.reconcile('pre-review')
    f.passPreflight('review')
    f.ev('review', { type: 'error', fatal: true, category: 'auth_expired', message: 'x', raw: '' })
    f.exit('review')
    f.user({ kind: 'skip', step: 'review' })
    expect(f.step('review').status).toBe('skipped')
    expect(f.state.outcome).toBe('findings-open')
  })
})
