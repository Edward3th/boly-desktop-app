// Runs tests/*.test.ts with Node's own test runner. esbuild, which comes with
// Vite, turns them into JavaScript first, so this also works on CI's Node 20.
import { build } from 'esbuild'
import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'

// Inside node_modules, where the bundles can still find axios.
const outdir = 'node_modules/.cache/boly-tests'
rmSync(outdir, { recursive: true, force: true })
const { metafile } = await build({
  entryPoints: ['tests/*.test.ts'],
  outdir,
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'cjs',
  outExtension: { '.js': '.cjs' },
  metafile: true,
  logLevel: 'warning'
})

run({ files: Object.keys(metafile.outputs).map((file) => resolve(file)), concurrency: true })
  .on('test:fail', () => (process.exitCode = 1))
  .compose(new spec())
  .pipe(process.stdout)
