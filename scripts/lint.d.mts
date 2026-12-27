// Declarations for scripts/lint.mjs (ESLint in one process per area).
export interface LintArea {
  name: string
  args: string[]
}

/** The areas as eslint arguments; the last is the whole repository without the others. */
export function lintAreas(): LintArea[]

/** How many areas run at once, from the processors and the free memory. At least one. */
export function lintParallelism(cpus: number, freeBytes: number): number

export function main(extra: string[]): Promise<number>
