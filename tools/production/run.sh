#!/bin/bash
set -euo pipefail
repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$repo_root"
node --input-type=module <<'JS'
import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const out = resolve('projects/production-20260903/.harness')
mkdirSync(out, { recursive: true })
const shim = resolve(out, 'electron-shim.cjs')
writeFileSync(shim, `exports.BrowserWindow = { getAllWindows: () => [] }; exports.ipcMain = { handle: () => { throw new Error('IPC registration is unavailable in production CLI'); } };`)
await build({ entryPoints: ['tools/production/run.ts'], outfile: resolve(out, 'run.cjs'), bundle: true,
  platform: 'node', format: 'cjs', target: 'node22', packages: 'external', sourcemap: true,
  define: { 'import.meta.env.DEV': 'false', 'import.meta.url': JSON.stringify(pathToFileURL(resolve(out, 'run.cjs')).href) },
  alias: { electron: shim, '@shared': resolve('src/shared'), '@main': resolve('src/main') } })
JS
exec env ELECTRON_RUN_AS_NODE=1 "$repo_root/node_modules/.bin/electron" "$repo_root/projects/production-20260903/.harness/run.cjs" "$@"
