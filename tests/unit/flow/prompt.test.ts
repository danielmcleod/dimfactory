// `{{output.<node>}}`: allowed only in a Flow run's agent templates (ValidateOptions.outputs), rendered from a node's
// latest answer (its JSON pretty-printed); every other template keeps its grammar (a dotted name is still an error).
// And the prompt values a node gets: the plan, the open findings for Fix, what its Fix was given for the re-check.
import { describe, expect, it } from 'vitest'
import { outputNodeOf, render, validateTemplate } from '@core/prompts/template.ts'
import { outputText, promptValues } from '@core/flow/prompt.ts'
import { graphOf } from '@core/flow/machine.ts'
import { FlowDriver, node, wf } from './driver.ts'

describe('template grammar: {{output.<node>}}', () => {
  it('is an error in any template that does not allow it', () => {
    const v = validateTemplate('Diff:\n{{diff}}\n{{output.writer}}\n', 'review')
    expect(v.ok).toBe(false)
    expect(v.issues[0]).toMatchObject({ code: 'unknown-placeholder', name: 'output.writer', line: 3 })
  })

  it("is allowed in an agent's template, as a value and as a section", () => {
    const text =
      'Diff:\n{{diff}}\n{{#output.writer}}\nThe writer said:\n{{output.writer}}\n{{/output.writer}}\n'
    const v = validateTemplate(text, 'review', { outputs: true })
    expect(v.ok).toBe(true)
    expect(v.placeholders).toContain('output.writer')
    const r = render(text, { diff: 'D', 'output.writer': 'WROTE IT' }, { template: 'review', outputs: true })
    expect(r.text).toBe('Diff:\nD\nThe writer said:\nWROTE IT\n')
    const empty = render(text, { diff: 'D' }, { template: 'review', outputs: true })
    expect(empty.text).toBe('Diff:\nD\n')
  })

  it('keeps the old grammar: other dotted names, upper case node ids and odd spellings are errors', () => {
    expect(validateTemplate('{{diff}} {{plan.text}}', 'review', { outputs: true }).ok).toBe(false)
    expect(validateTemplate('{{diff}} {{output.Writer}}', 'review', { outputs: true }).issues[0]?.code).toBe(
      'malformed-tag',
    )
    expect(validateTemplate('{{diff}} {{output.}}', 'review', { outputs: true }).issues[0]?.code).toBe(
      'malformed-tag',
    )
    // The classic placeholders render as before.
    expect(render('{{diff}}!', { diff: 'x' }, { template: 'review' }).text).toBe('x!')
    expect(outputNodeOf('output.fix-2')).toBe('fix-2')
    expect(outputNodeOf('outputs.fix')).toBeUndefined()
  })
})

describe('prompt values', () => {
  const w = wf(
    [
      node.start(),
      node.agent('a', 'writer'),
      node.agent('j', 'jsoner', { output: 'json' }),
      node.agent('b', 'reader'),
      node.end(),
    ],
    [
      ['start', 'a'],
      ['a', 'j'],
      ['j', 'b'],
      ['b', 'end'],
    ],
  )

  it('a node reads earlier answers ({{output.<node>}}: text, or JSON pretty-printed)', () => {
    const d = new FlowDriver(w, {
      answer: (inst) => (inst.node === 'j' ? { text: '{"ok":true}' } : { text: `answer of ${inst.node}` }),
    }).run()
    const values = promptValues(d.s, graphOf(d.s), d.inst('b'), {
      diff: 'DIFF',
      outputs: ['output.a', 'output.j'],
    })
    expect(values['output.a']).toBe('answer of a')
    expect(values['output.j']).toBe('{\n  "ok": true\n}')
    expect(values['task']).toBe('add a flag')
    expect(values['diff']).toBe('DIFF')
    expect(outputText(undefined)).toBeNull()
  })
})
