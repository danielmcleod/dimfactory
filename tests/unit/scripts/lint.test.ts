// scripts/lint.mjs: every file is linted by exactly one area, and the areas never outgrow the machine.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { lintAreas, lintParallelism } from '../../../scripts/lint.mjs'

const ROOT = join(import.meta.dirname, '../../..')
const GB = 1024 ** 3

describe('lintAreas', () => {
  it('names folders that exist, each once', () => {
    const named = lintAreas()
      .slice(0, -1)
      .flatMap((a) => a.args)
    expect(new Set(named).size).toBe(named.length)
    for (const path of named) expect(existsSync(join(ROOT, path)), path).toBe(true)
  })

  it('ends with the whole repository without exactly the named folders, so nothing falls between them', () => {
    const areas = lintAreas()
    const named = areas.slice(0, -1).flatMap((a) => a.args)
    const rest = areas.at(-1)?.args ?? []
    expect(rest[0]).toBe('.')
    expect(rest.filter((a) => a !== '--ignore-pattern').slice(1)).toEqual(named.map((p) => `${p}/**`))
  })
})

describe('lintParallelism', () => {
  it('is bounded by half the processors and by the free memory, and is never zero', () => {
    expect(lintParallelism(12, 64 * GB)).toBe(6)
    expect(lintParallelism(4, 14 * GB)).toBe(2)
    expect(lintParallelism(12, 8 * GB)).toBe(2)
    expect(lintParallelism(1, 64 * GB)).toBe(1)
    expect(lintParallelism(12, 0)).toBe(1)
  })
})
