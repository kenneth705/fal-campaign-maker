import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { createIpcHandlers } from '@main/ipc/handlers'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import type { AppServices } from '@main/services/bootstrap'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  dialog: {},
  shell: {}
}))

describe('path import authorization IPC', () => {
  let root: string
  let globalDb: Database
  let session: ProjectSessionService

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-path-import-test-'))
  })

  afterEach(() => {
    session?.close()
    globalDb?.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects an outside media path until the dropped path is registered', async () => {
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const pathAuthorizer = new PathAuthorizer()
    const logger = createLogger({ dir: workspace.logsDir, name: 'path-import-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    const projectId = projects.create('Path imports').id
    projects.open(projectId)
    session.open(projectId)
    const media = new MediaService({ session, pathAuthorizer, logger })
    const handlers = createIpcHandlers({ media, pathAuthorizer } as AppServices)
    const outsidePath = resolve('resources/icon-master-1024.png')

    const rejected = await handlers.importMediaPaths({ projectId, paths: [outsidePath] })
    expect(rejected.results).toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'UNAUTHORIZED_PATH' })
      })
    ])

    handlers.registerDroppedPaths({ paths: [outsidePath] })
    const imported = await handlers.importMediaPaths({ projectId, paths: [outsidePath] })
    expect(imported.results).toEqual([
      expect.objectContaining({ ok: true, assetId: expect.any(String) })
    ])
  })
})
