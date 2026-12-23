import { build } from 'esbuild'
import { chmod, copyFile } from 'node:fs/promises'

// Bundled ws loads Node built-ins through CommonJS.
const banner = ['#!/usr/bin/env node']
if (process.env.npm_package_name === '@tctony/codex-acp') {
  banner.push("import { createRequire } from 'node:module'")
  banner.push('const require = createRequire(import.meta.url)')
}
const outfile = 'dist/cli.js'
await build({
  entryPoints: ['src/cli.ts'],
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  banner: { js: banner.join('\n') },
  outfile
})
await chmod(outfile, 0o755)
if (process.env.npm_package_name === '@tctony/cursor-acp') {
  await copyFile('src/remote.py', 'dist/remote.py')
}
