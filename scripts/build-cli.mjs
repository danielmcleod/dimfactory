#!/usr/bin/env node
// `pnpm cli:build`: the dimf CLI as one bundled ES module, out-cli/dimf.mjs, so a call starts without Node stripping
// the types of every source file it imports (about 1,700 files: 1.6 to 2 s per call). Built with Vite, the bundler
// electron-vite runs for the app; every import is bundled and only Node built-ins stay external. The core reads its
// runtime files next to its own module (`import.meta.url`), so they are copied beside the bundle as the app's build
// copies them beside out/main/index.js (electron.vite.config.ts). `pnpm cli` keeps running the sources, and the
// bundle is never packaged (it is built outside out/, which is all electron-builder packages).
import { cpSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const CLI_OUT_DIR = join(ROOT, 'out-cli')
export const CLI_BUNDLE = join(CLI_OUT_DIR, 'dimf.mjs')

/** The core's runtime files, as the app's build copies them (electron.vite.config.ts coreRuntimeFiles). */
function copyRuntimeFiles(outDir) {
  const src = (p) => join(ROOT, 'src', 'core', p)
  const notTs = (p) => !p.endsWith('.ts')
  cpSync(src('prompts/defaults'), join(outDir, 'defaults'), { recursive: true })
  cpSync(src('prompts/internal'), join(outDir, 'internal'), { recursive: true })
  mkdirSync(join(outDir, 'seed'), { recursive: true })
  cpSync(src('catalog/seed/pricing.seed.json'), join(outDir, 'seed', 'pricing.seed.json'))
  cpSync(src('packs'), join(outDir, 'packs'), { recursive: true, filter: notTs })
  cpSync(src('recipes'), join(outDir, 'recipes'), { recursive: true, filter: notTs })
  cpSync(src('templates'), join(outDir, 'templates'), { recursive: true, filter: notTs })
}

export async function buildCli({ quiet = false } = {}) {
  const t0 = Date.now()
  rmSync(CLI_OUT_DIR, { recursive: true, force: true })
  await build({
    configFile: false,
    root: ROOT,
    logLevel: quiet ? 'error' : 'warn',
    publicDir: false,
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: join(ROOT, 'src', 'cli', 'dimf.ts'),
      outDir: CLI_OUT_DIR,
      emptyOutDir: true,
      target: 'node24',
      minify: false,
      sourcemap: false,
      copyPublicDir: false,
      reportCompressedSize: false,
      rollupOptions: {
        // A dependency's comment Rollup moves (zod's regexes.js): nothing to act on.
        onwarn: (w, warn) => {
          if (w.code !== 'INVALID_ANNOTATION') warn(w)
        },
        output: {
          format: 'es',
          entryFileNames: 'dimf.mjs',
          inlineDynamicImports: true,
        },
      },
    },
  })
  copyRuntimeFiles(CLI_OUT_DIR)
  const kb = Math.round(statSync(CLI_BUNDLE).size / 1024)
  if (!quiet) console.log(`built ${CLI_BUNDLE} (${kb} KB) in ${Date.now() - t0} ms`)
  return CLI_BUNDLE
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildCli()
}
