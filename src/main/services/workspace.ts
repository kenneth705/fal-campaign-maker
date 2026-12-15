import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface WorkspacePaths {
  root: string
  appDir: string
  globalDbPath: string
  logsDir: string
  cacheDir: string
  trashDir: string
}

export function resolveWorkspacePaths(opts: {
  isPackaged: boolean
  repoRoot?: string
  settingsOverride?: string | null
  homeDir?: string
}): WorkspacePaths {
  const defaultRoot = opts.isPackaged
    ? join(opts.homeDir ?? homedir(), 'Documents', 'fal Campaign Maker', 'projects')
    : join(opts.repoRoot ?? process.cwd(), 'projects')
  const root = resolve(opts.settingsOverride?.trim() || defaultRoot)
  const appDir = join(root, '.fal-campaign-maker')

  return {
    root,
    appDir,
    globalDbPath: join(appDir, 'app.sqlite'),
    logsDir: join(appDir, 'logs'),
    cacheDir: join(appDir, 'cache'),
    trashDir: join(root, '.trash')
  }
}

export function ensureWorkspaceDirs(paths: WorkspacePaths): void {
  for (const dir of [paths.root, paths.appDir, paths.logsDir, paths.cacheDir, paths.trashDir]) {
    mkdirSync(dir, { recursive: true })
  }
}
