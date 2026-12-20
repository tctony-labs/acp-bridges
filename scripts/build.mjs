import { build } from 'esbuild'
import { chmod } from 'node:fs/promises'

const outfile = 'dist/cli.js'
await build({
  entryPoints: ['src/cli.ts'],
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  banner: { js: '#!/usr/bin/env node' },
  outfile
})
await chmod(outfile, 0o755)
