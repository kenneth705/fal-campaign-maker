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

describe('editor document persistence', () => {
  let root: string
  let globalDb: Database
  let projects: ProjectService
  let session: ProjectSessionService
  let firstProjectId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-editor-documents-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'editor-documents-test' })
    projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    firstProjectId = projects.create('First').id
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('heals a document whose JSON names a different project (duplicated copies)', () => {
    // Duplicate copies the sqlite file; the JSON keeps the ORIGINAL project id,
    // and every v2 editor feature reads the project from inside the document —
    // so playback, the media browser and export all addressed the wrong
    // project: black preview, "Loading media…" forever.
    session.open(firstProjectId)
    const stale = JSON.stringify({
      schemaVersion: 1,
      projectId: '00000000-0000-4000-8000-0000000000ff',
      timeline: { tracks: [], clips: [] }
    })
    const documentId = session.createEditorDocument(firstProjectId, 'Timeline 1', stale, {
      type: 'custom'
    }).documentId

    const loaded = session.getEditorDocumentById(firstProjectId, documentId)
    expect(JSON.parse(loaded.body).projectId).toBe(firstProjectId)
    // Revision is untouched: healing must not look like an edit to the guard.
    expect(loaded.revision).toBe(1)
  })

  it('leaves a matching project id alone', () => {
    session.open(firstProjectId)
    const good = JSON.stringify({ projectId: firstProjectId, timeline: {} })
    const documentId = session.createEditorDocument(firstProjectId, 'Timeline 1', good, {
      type: 'custom'
    }).documentId
    expect(session.getEditorDocumentById(firstProjectId, documentId).body).toBe(good)
  })

  it('creates, lists, renames, saves, and deletes named timelines with guarded revisions', () => {
    session.open(firstProjectId)
    const actOne = session.createEditorDocument(
      firstProjectId,
      ' Act I ',
      '{"projectId":"stale"}',
      { type: 'custom' }
    )
    const actTwo = session.createEditorDocument(firstProjectId, 'Act II', '{}', { type: 'custom' })
    expect(
      session
        .listEditorDocuments(firstProjectId)
        .map(({ name }) => name)
        .sort()
    ).toEqual(['Act I', 'Act II'])
    expect(() =>
      session.createEditorDocument(firstProjectId, 'Act I', '{}', { type: 'custom' })
    ).toThrowError(expect.objectContaining({ code: 'CONFLICT' }))

    const renamed = session.renameEditorDocument(firstProjectId, actOne.documentId, ' First Act ')
    expect(renamed).toMatchObject({ name: 'First Act', revision: 1 })
    expect(() =>
      session.renameEditorDocument(firstProjectId, actOne.documentId, 'Act II')
    ).toThrowError(expect.objectContaining({ code: 'CONFLICT' }))
    expect(() =>
      session.renameEditorDocument(firstProjectId, '00000000-0000-4000-8000-000000000099', 'X')
    ).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))

    expect(() =>
      session.saveEditorDocumentById(firstProjectId, actOne.documentId, '{"next":true}', 2)
    ).toThrowError(expect.objectContaining({ code: 'CONFLICT' }))
    expect(
      session.saveEditorDocumentById(firstProjectId, actOne.documentId, '{"next":true}', 1)
    ).toEqual({ revision: 2 })
    expect(session.getEditorDocumentById(firstProjectId, actOne.documentId)).toEqual({
      body: '{"next":true}',
      revision: 2
    })

    session.deleteEditorDocument(firstProjectId, actOne.documentId)
    expect(() => session.getEditorDocumentById(firstProjectId, actOne.documentId)).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )
    expect(session.getEditorDocumentById(firstProjectId, actTwo.documentId).revision).toBe(1)
    expect(() => session.deleteEditorDocument(firstProjectId, actOne.documentId)).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )
  })

  it('persists scopes and permits only one Film timeline', () => {
    session.open(firstProjectId)
    const film = session.createEditorDocument(firstProjectId, 'Full film', '{}', { type: 'film' })
    session.createEditorDocument(firstProjectId, 'Scratch', '{}', { type: 'custom' })

    expect(session.listEditorDocuments(firstProjectId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: film.documentId, scopeType: 'film', scopeId: null }),
        expect.objectContaining({ name: 'Scratch', scopeType: 'custom', scopeId: null })
      ])
    )
    expect(() =>
      session.createEditorDocument(firstProjectId, 'Another film', '{}', { type: 'film' })
    ).toThrowError(
      expect.objectContaining({
        code: 'CONFLICT',
        message: 'This project already has a Film timeline'
      })
    )
  })

  it('deletes only the target timeline bindings', () => {
    session.open(firstProjectId)
    const documentA = session.createEditorDocument(firstProjectId, 'A', '{}', {
      type: 'custom'
    }).documentId
    const documentB = session.createEditorDocument(firstProjectId, 'B', '{}', {
      type: 'custom'
    }).documentId
    const actId = '00000000-0000-4000-8000-000000000011'
    const sceneId = '00000000-0000-4000-8000-000000000012'
    const slotId = '00000000-0000-4000-8000-000000000013'
    session.execute(firstProjectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(firstProjectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(firstProjectId, { type: 'slot.create', slotId, sceneId, name: 'Slot' })
    for (const [editorDocumentId, item] of [
      [documentA, 'a'],
      [documentB, 'b']
    ] as const) {
      session.execute(firstProjectId, {
        type: 'assembly.bind',
        editorDocumentId,
        clipSlotId: slotId,
        timelineItemIds: [item]
      })
    }

    session.deleteEditorDocument(firstProjectId, documentA)
    expect(session.getSnapshot(firstProjectId).assemblyBindings).toEqual([
      {
        editorDocumentId: documentB,
        clipSlotId: slotId,
        timelineItemIds: ['b'],
        pinned: false
      }
    ])
  })

  it('atomically saves an editor document and applies its binding command batch', () => {
    session.open(firstProjectId)
    const documentId = session.createEditorDocument(firstProjectId, 'Film', '{"version":1}', {
      type: 'film'
    }).documentId
    const actId = '00000000-0000-4000-8000-000000000021'
    const sceneId = '00000000-0000-4000-8000-000000000022'
    const slotId = '00000000-0000-4000-8000-000000000023'
    session.execute(firstProjectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(firstProjectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(firstProjectId, { type: 'slot.create', slotId, sceneId, name: 'Slot' })

    const result = session.saveEditorDocumentWithProjectCommandBatch(
      firstProjectId,
      documentId,
      '{"version":2}',
      1,
      [
        {
          type: 'assembly.bind',
          editorDocumentId: documentId,
          clipSlotId: slotId,
          timelineItemIds: ['clip-1']
        }
      ]
    )

    expect(result.revision).toBe(2)
    expect(session.getEditorDocumentById(firstProjectId, documentId)).toEqual({
      body: '{"version":2}',
      revision: 2
    })
    expect(result.snapshot.assemblyBindings).toContainEqual({
      editorDocumentId: documentId,
      clipSlotId: slotId,
      timelineItemIds: ['clip-1'],
      pinned: false
    })
  })

  it('does not change bindings when the atomic editor-document save conflicts', () => {
    session.open(firstProjectId)
    const documentId = session.createEditorDocument(firstProjectId, 'Film', '{"version":1}', {
      type: 'film'
    }).documentId
    const actId = '00000000-0000-4000-8000-000000000031'
    const sceneId = '00000000-0000-4000-8000-000000000032'
    const slotId = '00000000-0000-4000-8000-000000000033'
    session.execute(firstProjectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(firstProjectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(firstProjectId, { type: 'slot.create', slotId, sceneId, name: 'Slot' })

    expect(() =>
      session.saveEditorDocumentWithProjectCommandBatch(
        firstProjectId,
        documentId,
        '{"version":2}',
        2,
        [
          {
            type: 'assembly.bind',
            editorDocumentId: documentId,
            clipSlotId: slotId,
            timelineItemIds: ['clip-1']
          }
        ]
      )
    ).toThrowError(expect.objectContaining({ code: 'CONFLICT' }))
    expect(session.getSnapshot(firstProjectId).assemblyBindings).toEqual([])
    expect(session.getEditorDocumentById(firstProjectId, documentId)).toEqual({
      body: '{"version":1}',
      revision: 1
    })
  })

  it('rolls back the editor-document save when an atomic binding command fails', () => {
    session.open(firstProjectId)
    const documentId = session.createEditorDocument(firstProjectId, 'Film', '{"version":1}', {
      type: 'film'
    }).documentId

    expect(() =>
      session.saveEditorDocumentWithProjectCommandBatch(
        firstProjectId,
        documentId,
        '{"version":2}',
        1,
        [
          {
            type: 'assembly.bind',
            editorDocumentId: documentId,
            clipSlotId: '00000000-0000-4000-8000-000000000099',
            timelineItemIds: ['clip-1']
          }
        ]
      )
    ).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(session.getEditorDocumentById(firstProjectId, documentId)).toEqual({
      body: '{"version":1}',
      revision: 1
    })
    expect(session.getSnapshot(firstProjectId).assemblyBindings).toEqual([])
  })
})
