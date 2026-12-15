import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { createIpcHandlers } from '@main/ipc/handlers'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import type { AppServices } from '@main/services/bootstrap'
import { createLogger } from '@main/services/logger'
import { ProjectService } from '@main/services/projects'
import { ProjectSessionService } from '@main/services/project-session'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { ipcChannels } from '@shared/ipc/schema'

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  dialog: {},
  shell: {}
}))

describe('listMonologueJobs IPC', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let session: ProjectSessionService
  let projectId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-monologue-jobs-ipc-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'monologue-jobs-ipc-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Monologue recovery').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('returns only jobs tagged with complete monologue provenance', () => {
    const assetId = randomUUID()
    const now = new Date().toISOString()
    projectDb
      .prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, 'audio', 'Recovered monologue', 'generated', NULL, ?, ?)`
      )
      .run(assetId, projectId, now, now)

    const succeeded = {
      clipId: randomUUID(),
      slotId: randomUUID(),
      actId: randomUUID(),
      jobId: randomUUID()
    }
    const failed = {
      clipId: randomUUID(),
      slotId: randomUUID(),
      actId: randomUUID(),
      jobId: randomUUID()
    }
    insertJob(
      succeeded.jobId,
      'succeeded',
      {
        normalizedSettings: {
          monologueClipId: succeeded.clipId,
          monologueSlotId: succeeded.slotId,
          monologueActId: succeeded.actId
        }
      },
      assetId,
      '2026-08-30T12:00:00.000Z'
    )
    insertJob(
      failed.jobId,
      'failed',
      {
        normalizedSettings: {
          monologueClipId: failed.clipId,
          monologueSlotId: failed.slotId,
          monologueActId: failed.actId
        }
      },
      null,
      '2026-08-30T11:00:00.000Z'
    )
    insertJob(
      randomUUID(),
      'succeeded',
      { normalizedSettings: { durationSeconds: 3 } },
      null,
      '2026-08-30T10:00:00.000Z'
    )
    insertJob(
      randomUUID(),
      'succeeded',
      {
        normalizedSettings: { monologueSlotId: randomUUID() }
      },
      null,
      '2026-08-30T09:00:00.000Z'
    )

    const handlers = createIpcHandlers({ projectSession: session } as AppServices)
    const result = ipcChannels.listMonologueJobs.output.parse(
      handlers.listMonologueJobs({ projectId })
    )

    expect(result.jobs).toEqual([
      {
        jobId: succeeded.jobId,
        state: 'succeeded',
        monologueClipId: succeeded.clipId,
        monologueSlotId: succeeded.slotId,
        monologueActId: succeeded.actId,
        resultAssetId: assetId
      },
      {
        jobId: failed.jobId,
        state: 'failed',
        monologueClipId: failed.clipId,
        monologueSlotId: failed.slotId,
        monologueActId: failed.actId,
        resultAssetId: null
      }
    ])
  })

  function insertJob(
    jobId: string,
    state: string,
    provenance: Record<string, unknown>,
    resultAssetId: string | null,
    createdAt: string
  ): void {
    projectDb
      .prepare(
        `INSERT INTO generation_jobs
           (id, project_id, owner_type, owner_id, state, model_family_id, endpoint_id,
            endpoint_schema_fingerprint, provider_input, provenance_json, result_asset_id,
            created_at, updated_at)
         VALUES (?, ?, 'free', '', ?, 'family', 'endpoint', 'fingerprint', '{}', ?, ?, ?, ?)`
      )
      .run(jobId, projectId, state, JSON.stringify(provenance), resultAssetId, createdAt, createdAt)
  }
})
