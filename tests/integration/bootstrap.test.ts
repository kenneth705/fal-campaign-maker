import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { ipcChannels } from '@shared/ipc/schema'

const tempDirs: string[] = []
const servicesToClose: AppServices[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'falmm-test-'))
  tempDirs.push(dir)
  return dir
}

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

afterEach(() => {
  for (const services of servicesToClose.splice(0)) services.db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('bootstrapApp', () => {
  it('creates and migrates the workspace, logs, and sweeps stale cache entries', () => {
    const repoRoot = makeTempDir()
    const expected = resolveWorkspacePaths({ isPackaged: false, repoRoot })
    ensureWorkspaceDirs(expected)
    const stalePath = join(expected.cacheDir, 'stale.part')
    writeFileSync(stalePath, 'stale')
    const staleTime = new Date(Date.now() - 25 * 60 * 60 * 1000)
    utimesSync(stalePath, staleTime, staleTime)

    const services = bootstrapApp({ isPackaged: false, repoRoot, safeStorage })
    servicesToClose.push(services)

    for (const dir of [
      services.workspace.root,
      services.workspace.appDir,
      services.workspace.logsDir,
      services.workspace.cacheDir,
      services.workspace.trashDir
    ]) {
      expect(existsSync(dir)).toBe(true)
    }
    expect(
      services.db.prepare('SELECT version FROM schema_migrations').get<{ version: number }>()
    ).toEqual({ version: 1 })
    services.logger.info('Bootstrap test log entry')
    expect(existsSync(services.logger.filePath)).toBe(true)
    expect(existsSync(stalePath)).toBe(false)
    expect(services.voiceCasting).toBeDefined()
    expect(ipcChannels).toHaveProperty('proposeVoiceCasting')
  })

  it('keeps app data at the default location when a workspace override is set', () => {
    const repoRoot = makeTempDir()
    const overrideRoot = join(makeTempDir(), 'custom-projects')
    const first = bootstrapApp({ isPackaged: false, repoRoot, safeStorage })
    first.settings.set('workspace_root_override', overrideRoot)
    first.db.close()

    const services = bootstrapApp({ isPackaged: false, repoRoot, safeStorage })
    servicesToClose.push(services)
    const defaultPaths = resolveWorkspacePaths({ isPackaged: false, repoRoot })

    expect(services.workspace.root).toBe(resolve(overrideRoot))
    expect(services.workspace.trashDir).toBe(resolve(overrideRoot, '.trash'))
    expect(services.workspace.appDir).toBe(defaultPaths.appDir)
    expect(services.workspace.globalDbPath).toBe(defaultPaths.globalDbPath)
    expect(services.workspace.logsDir).toBe(defaultPaths.logsDir)
    expect(services.workspace.cacheDir).toBe(defaultPaths.cacheDir)
  })
})
