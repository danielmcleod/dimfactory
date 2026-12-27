// Files of the project are read with patterns anchored at a line's start. A file of blank lines must cost no more than
// any other: `^\s*` with the `m` flag also crosses line ends, so it starts again at every blank line (a 48 KB file
// took close to a minute, on the main process).
import { describe, expect, it } from 'vitest'
import { exposedPort, parseGoDeps, parsePythonSignals, parseRustSignals } from '@core/deploy/signals.ts'
import { composeUrlHint, pythonEntry } from '@core/preview/detect.ts'
import { testCounts } from '@core/testfirst/guard.ts'

const BLANK = '\n'.repeat(200_000)

describe('files of blank lines', () => {
  // Generous for a loaded machine: the old patterns took minutes at this size.
  it.each<[string, () => unknown]>([
    ['pyproject.toml', () => parsePythonSignals(BLANK, [])],
    [
      'pyproject.toml with a Poetry table',
      () => parsePythonSignals(`[tool.poetry.dependencies]${BLANK}`, []),
    ],
    ['Cargo.toml', () => parseRustSignals(`[dependencies]${BLANK}`, true, false)],
    ['go.mod', () => parseGoDeps(BLANK)],
    ['Dockerfile', () => exposedPort(BLANK)],
    ['docker-compose.yml', () => composeUrlHint(BLANK)],
    ['app.py', () => pythonEntry('app.py', BLANK, 'python')],
    ['a test file', () => testCounts(BLANK)],
  ])('%s is read at once', (_name, read) => {
    const at = performance.now()
    read()
    expect(performance.now() - at).toBeLessThan(6000)
  })

  it('an indented key after blank lines is still found', () => {
    expect(parsePythonSignals('\n\n  name = "demo"\r\n\r\n\tversion = "1.2"\n', [])).toMatchObject({
      name: 'demo',
      version: '1.2',
    })
    expect(exposedPort('FROM node\r\n\r\n  EXPOSE 3000\r\n')).toBe(3000)
  })
})
