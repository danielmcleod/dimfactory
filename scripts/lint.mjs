// ESLint over the whole repository, in one process per area. One process loads every TypeScript project and keeps them
// all, which passes Node's default heap (about 4 GB) and ends in "JavaScript heap out of memory"; an area loads only
// what it needs, and the areas run side by side as far as the memory and the processors allow.
//
//   node scripts/lint.mjs [eslint arguments, such as --fix]
//
// `pnpm lint` runs this, then scripts/check-brand.mjs. Exits 1 when any area has a finding or could not be checked.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { availableParallelism, freemem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** Largest first, so that the longest areas start first. */
const AREAS = [
  ['src/core'],
  ['tests/unit', 'tests/integration'],
  ['src/renderer', 'src/preload'],
  ['tests/renderer'],
  ['src/main', 'src/shared', 'src/cli'],
  ['tests/e2e'],
]
/** Every other file: a new folder is checked here until it gets an area. */
const REST = 'everything else'
/** The most heap one area may take; and what one is expected to need when choosing how many run at once. */
const HEAP_MB = 6144
const EXPECTED_MB = 3584

/** The areas as eslint arguments. The last one is the whole repository without the others, so no file is left out. */
export function lintAreas() {
  const named = AREAS.map((paths) => ({ name: paths.join(', '), args: paths }))
  const others = AREAS.flat().flatMap((p) => ['--ignore-pattern', `${p}/**`])
  return [...named, { name: REST, args: ['.', ...others] }]
}

/** How many areas run at once: half the processors, and only as many as the free memory holds. Never none. */
export function lintParallelism(cpus, freeBytes) {
  return Math.max(1, Math.min(Math.floor(cpus / 2), Math.floor(freeBytes / (EXPECTED_MB * 1024 * 1024))))
}

function runArea(area, extra) {
  const eslint = join(
    dirname(createRequire(import.meta.url).resolve('eslint/package.json')),
    'bin',
    'eslint.js',
  )
  const started = Date.now()
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${HEAP_MB}`, eslint, ...area.args, '--max-warnings', '0', ...extra],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    const out = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => out.push(chunk))
    child.once('error', (e) => done({ code: 1, text: String(e), ms: Date.now() - started }))
    child.once('close', (code) =>
      done({ code: code ?? 1, text: Buffer.concat(out).toString('utf8').trim(), ms: Date.now() - started }),
    )
  })
}

export async function main(extra) {
  const queue = lintAreas()
  const width = Math.min(queue.length, lintParallelism(availableParallelism(), freemem()))
  let failed = false
  const worker = async () => {
    for (let area = queue.shift(); area !== undefined; area = queue.shift()) {
      const { code, text, ms } = await runArea(area, extra)
      if (code !== 0) failed = true
      console.log(`${code === 0 ? 'ok    ' : 'FAILED'} ${area.name} (${String(Math.round(ms / 1000))} s)`)
      if (text !== '') console.log(text)
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  return failed ? 1 : 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
