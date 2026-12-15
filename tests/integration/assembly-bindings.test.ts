import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { createLogger } from '@main/services/logger'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'

const uuid = (index: number): string =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`

describe('assembly binding project commands', () => {
  let tempRoot: string
  let globalDb: Database
  let session: ProjectSessionService
  let projectId: string
  let documentId: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'falmm-assembly-bindings-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: tempRoot })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'assembly-bindings-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer(),
      uuid: (() => {
        let next = 100
        return () => uuid(next++)
      })()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Assembly bindings').id
    session.open(projectId)
    documentId = session.createEditorDocument(projectId, 'Timeline', '{}', { type: 'custom' }).documentId
    session.execute(projectId, { type: 'act.create', actId: uuid(1), name: 'Act' })
    session.execute(projectId, {
      type: 'scene.create',
      sceneId: uuid(2),
      actId: uuid(1),
      name: 'Scene'
    })
    session.execute(projectId, {
      type: 'slot.create',
      slotId: uuid(3),
      sceneId: uuid(2),
      name: 'Slot'
    })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('binds, upserts fragments, pins, unpins, and unbinds through snapshots', () => {
    let snapshot = session.execute(projectId, {
      type: 'assembly.bind',
      editorDocumentId: documentId,
      clipSlotId: uuid(3),
      timelineItemIds: ['clip-a']
    })
    expect(snapshot.assemblyBindings).toEqual([
      {
        editorDocumentId: documentId,
        clipSlotId: uuid(3),
        timelineItemIds: ['clip-a'],
        pinned: false
      }
    ])

    snapshot = session.execute(projectId, {
      type: 'assembly.bind',
      editorDocumentId: documentId,
      clipSlotId: uuid(3),
      timelineItemIds: ['clip-a', 'clip-b'],
      pinned: true
    })
    expect(snapshot.assemblyBindings).toEqual([
      {
        editorDocumentId: documentId,
        clipSlotId: uuid(3),
        timelineItemIds: ['clip-a', 'clip-b'],
        pinned: true
      }
    ])

    snapshot = session.execute(projectId, {
      type: 'assembly.setPinned',
      editorDocumentId: documentId,
      clipSlotId: uuid(3),
      pinned: false
    })
    expect(snapshot.assemblyBindings[0]?.pinned).toBe(false)

    snapshot = session.execute(projectId, {
      type: 'assembly.unbind',
      editorDocumentId: documentId,
      clipSlotId: uuid(3)
    })
    expect(snapshot.assemblyBindings).toEqual([])
  })

  it('rejects binding a missing slot', () => {
    expect(() =>
      session.execute(projectId, {
        type: 'assembly.bind',
        editorDocumentId: documentId,
        clipSlotId: uuid(99),
        timelineItemIds: ['clip-a']
      })
    ).toThrow(/not found/i)
  })

  it('rejects an empty timeline item group', () => {
    expect(() =>
      session.execute(projectId, {
        type: 'assembly.bind',
        editorDocumentId: documentId,
        clipSlotId: uuid(3),
        timelineItemIds: []
      })
    ).toThrow(/validation/i)
  })

  it('isolates the same slot across named timelines and rejects deleted targets', () => {
    const documentA = session.createEditorDocument(projectId, 'Act I', '{}', { type: 'custom' }).documentId
    const documentB = session.createEditorDocument(projectId, 'Act II', '{}', { type: 'custom' }).documentId

    session.execute(projectId, {
      type: 'assembly.bind',
      editorDocumentId: documentA,
      clipSlotId: uuid(3),
      timelineItemIds: ['clip-a'],
      pinned: false
    })
    let snapshot = session.execute(projectId, {
      type: 'assembly.bind',
      editorDocumentId: documentB,
      clipSlotId: uuid(3),
      timelineItemIds: ['clip-b'],
      pinned: true
    })
    expect(snapshot.assemblyBindings).toEqual(
      expect.arrayContaining([
        {
          editorDocumentId: documentA,
          clipSlotId: uuid(3),
          timelineItemIds: ['clip-a'],
          pinned: false
        },
        {
          editorDocumentId: documentB,
          clipSlotId: uuid(3),
          timelineItemIds: ['clip-b'],
          pinned: true
        }
      ])
    )
    expect(snapshot.assemblyBindings).toHaveLength(2)

    snapshot = session.execute(projectId, {
      type: 'assembly.setPinned',
      editorDocumentId: documentA,
      clipSlotId: uuid(3),
      pinned: true
    })
    expect(
      snapshot.assemblyBindings.find((binding) => binding.editorDocumentId === documentB)
    ).toMatchObject({ timelineItemIds: ['clip-b'], pinned: true })

    snapshot = session.execute(projectId, {
      type: 'assembly.unbind',
      editorDocumentId: documentA,
      clipSlotId: uuid(3)
    })
    expect(snapshot.assemblyBindings).toEqual([
      {
        editorDocumentId: documentB,
        clipSlotId: uuid(3),
        timelineItemIds: ['clip-b'],
        pinned: true
      }
    ])

    session.deleteEditorDocument(projectId, documentA)
    expect(() =>
      session.execute(projectId, {
        type: 'assembly.bind',
        editorDocumentId: documentA,
        clipSlotId: uuid(3),
        timelineItemIds: ['gone']
      })
    ).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
  })
})
