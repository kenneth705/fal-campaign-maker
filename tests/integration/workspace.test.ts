import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'falmm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('workspace paths', () => {
  it('resolves development paths below the repository', () => {
    const paths = resolveWorkspacePaths({ isPackaged: false, repoRoot: '/repo/falmm' })
    expect(paths.root).toBe('/repo/falmm/projects')
    expect(paths.globalDbPath).toBe('/repo/falmm/projects/.fal-campaign-maker/app.sqlite')
    expect(paths.trashDir).toBe('/repo/falmm/projects/.trash')
  })

  it('resolves the packaged default below Documents', () => {
    const paths = resolveWorkspacePaths({ isPackaged: true, homeDir: '/Users/tester' })
    expect(paths.root).toBe('/Users/tester/Documents/fal Campaign Maker/projects')
  })

  it('uses a settings override for a packaged workspace', () => {
    const paths = resolveWorkspacePaths({
      isPackaged: true,
      homeDir: '/Users/tester',
      settingsOverride: '/Volumes/Media/My Projects'
    })
    expect(paths.root).toBe('/Volumes/Media/My Projects')
  })

  it('creates the complete workspace directory tree', () => {
    const paths = resolveWorkspacePaths({ isPackaged: false, repoRoot: makeTempDir() })
    ensureWorkspaceDirs(paths)

    for (const dir of [paths.root, paths.appDir, paths.logsDir, paths.cacheDir, paths.trashDir]) {
      expect(existsSync(dir)).toBe(true)
    }
  })
})
