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
import {
  projectCommandSchema,
  type ActRestore,
  type ProjectCommand,
  type ProjectSnapshot,
  type SceneRestore
} from '@shared/domain/hierarchy'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

const COVERED = [
  'act.create',
  'act.rename',
  'act.move',
  'act.delete',
  'act.restore',
  'scene.create',
  'scene.rename',
  'scene.move',
  'scene.delete',
  'scene.restore',
  'slot.create',
  'slot.rename',
  'slot.move',
  'slot.delete',
  'slot.restore',
  'slot.setActiveRevision',
  'assembly.bind',
  'assembly.unbind',
  'assembly.setPinned',
  'slot.setAudioPreference',
  'audio.place',
  'audio.updatePlacement',
  'audio.remove',
  'audio.restore',
  'audioSegment.setCharacter',
  'dialogue.createScript',
  'dialogue.renameScript',
  'dialogue.deleteScript',
  'dialogue.restoreScript',
  'dialogue.addLine',
  'dialogue.updateLine',
  'dialogue.moveLine',
  'dialogue.removeLine',
  'dialogue.restoreLine',
  'ref.add',
  'ref.remove',
  'ref.move',
  'ref.restore',
  'layer.setDefaults',
  'layer.setPromptText',
  'layer.setPromptDocument'
] as const satisfies readonly ProjectCommand['type'][]

function actRestore(snapshot: ProjectSnapshot, actId: string): ActRestore {
  const act = snapshot.acts.find(({ id }) => id === actId)
  if (!act) throw new Error('Act fixture not found')
  return {
    act,
    scenes: snapshot.scenes
      .filter(({ actId: parentId }) => parentId === actId)
      .map((scene) => ({
        scene,
        slots: snapshot.clipSlots.filter(({ sceneId }) => sceneId === scene.id)
      }))
  }
}

function sceneRestore(snapshot: ProjectSnapshot, sceneId: string): SceneRestore {
  const scene = snapshot.scenes.find(({ id }) => id === sceneId)
  if (!scene) throw new Error('Scene fixture not found')
  return {
    scene,
    slots: snapshot.clipSlots.filter(({ sceneId: parentId }) => parentId === sceneId)
  }
}

function withoutUpdatedAt<T extends { updatedAt: string }>(value: T): Omit<T, 'updatedAt'> {
  const { updatedAt: _updatedAt, ...rest } = value
  void _updatedAt
  return rest
}

describe('ProjectSessionService project command characterization', () => {
  let tempRoot: string
  let globalDb: Database
  let projectDb: Database
  let session: ProjectSessionService
  let projectId: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'falmm-project-commands-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: tempRoot })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'project-commands-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Project commands').id
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  const executeBatch = (...commands: ProjectCommand[]): ProjectSnapshot =>
    session.executeBatch(projectId, commands)

  function insertAsset(
    kind: 'audio' | 'image' | 'video',
    index: number
  ): {
    assetId: string
    revisionId: string
  } {
    const assetId = uuid(index)
    const revisionId = uuid(index + 1)
    const timestamp = new Date().toISOString()
    projectDb
      .prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'generated', NULL, ?, ?)`
      )
      .run(assetId, projectId, kind, `${kind} asset`, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, ?, ?, ?, 1, ?)`
      )
      .run(
        revisionId,
        assetId,
        `media/${kind}/${assetId}`,
        kind === 'image' ? 'image/png' : `${kind}/mp4`,
        `checksum-${index}`,
        timestamp
      )
    return { assetId, revisionId }
  }

  function insertAudioSegment(): { segmentId: string; characterId: string; locationId: string } {
    const video = insertAsset('video', 500)
    const timestamp = new Date().toISOString()
    const characterId = uuid(510)
    const locationId = uuid(511)
    for (const [id, type, name] of [
      [characterId, 'character', 'Rob'],
      [locationId, 'location', 'Diner']
    ]) {
      projectDb
        .prepare(
          `INSERT INTO entities
             (id, project_id, type, name, description, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', ?, ?)`
        )
        .run(id, projectId, type, name, timestamp, timestamp)
    }
    projectDb
      .prepare(
        `INSERT INTO audio_disassemblies
           (id, project_id, source_revision_id, state, step, created_at, updated_at)
         VALUES (?, ?, ?, 'succeeded', 'done', ?, ?)`
      )
      .run(uuid(520), projectId, video.revisionId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO audio_dialogue_segments
           (id, disassembly_id, idx, start_seconds, end_seconds, speaker_key, text)
         VALUES (?, ?, 0, 0, 1, 'speaker_0', 'Hello')`
      )
      .run(uuid(521), uuid(520))
    return { segmentId: uuid(521), characterId, locationId }
  }

  it('keeps the hand-maintained command coverage list complete with the schema', () => {
    const schemaTypes = projectCommandSchema.options.map((option) => option.shape.type.value)
    expect([...COVERED].sort()).toEqual(schemaTypes.sort())
  })

  it('executes hierarchy mutations and round-trips act, scene, and slot restore snapshots', () => {
    let snapshot = executeBatch(
      { type: 'act.create', actId: uuid(1), name: 'Act one', orderKey: 'a' },
      { type: 'act.create', actId: uuid(2), name: 'Act two', orderKey: 'b' },
      { type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene one', orderKey: 'a' },
      { type: 'scene.create', sceneId: uuid(11), actId: uuid(2), name: 'Scene two', orderKey: 'b' },
      { type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot one', orderKey: 'a' },
      { type: 'slot.create', slotId: uuid(21), sceneId: uuid(11), name: 'Slot two', orderKey: 'b' }
    )
    expect(snapshot.acts.map(({ id }) => id)).toEqual([uuid(1), uuid(2)])
    expect(snapshot.scenes).toHaveLength(2)
    expect(snapshot.clipSlots).toHaveLength(2)

    snapshot = executeBatch(
      { type: 'act.rename', actId: uuid(1), name: 'Renamed act' },
      { type: 'act.move', actId: uuid(2), orderKey: 'A' },
      { type: 'scene.rename', sceneId: uuid(10), name: 'Renamed scene' },
      { type: 'scene.move', sceneId: uuid(10), actId: uuid(2), orderKey: 'B' },
      { type: 'slot.rename', slotId: uuid(20), name: 'Renamed slot' },
      { type: 'slot.move', slotId: uuid(20), sceneId: uuid(11), orderKey: 'C' }
    )
    expect(snapshot.acts.find(({ id }) => id === uuid(1))).toMatchObject({ name: 'Renamed act' })
    expect(snapshot.acts.find(({ id }) => id === uuid(2))).toMatchObject({ orderKey: 'A' })
    expect(snapshot.scenes.find(({ id }) => id === uuid(10))).toMatchObject({
      name: 'Renamed scene',
      actId: uuid(2),
      orderKey: 'B'
    })
    expect(snapshot.clipSlots.find(({ id }) => id === uuid(20))).toMatchObject({
      name: 'Renamed slot',
      sceneId: uuid(11),
      orderKey: 'C'
    })

    const slot = snapshot.clipSlots.find(({ id }) => id === uuid(20))!
    executeBatch({ type: 'slot.delete', slotId: slot.id })
    snapshot = executeBatch({ type: 'slot.restore', snapshot: slot })
    expect(withoutUpdatedAt(snapshot.clipSlots.find(({ id }) => id === slot.id)!)).toEqual(
      withoutUpdatedAt(slot)
    )

    const scene = sceneRestore(snapshot, uuid(10))
    executeBatch({ type: 'scene.delete', sceneId: uuid(10) })
    snapshot = executeBatch({ type: 'scene.restore', snapshot: scene })
    expect({
      scene: withoutUpdatedAt(snapshot.scenes.find(({ id }) => id === uuid(10))!),
      slots: snapshot.clipSlots.filter(({ sceneId }) => sceneId === uuid(10)).map(withoutUpdatedAt)
    }).toEqual({ scene: withoutUpdatedAt(scene.scene), slots: scene.slots.map(withoutUpdatedAt) })

    const act = actRestore(snapshot, uuid(1))
    executeBatch({ type: 'act.delete', actId: uuid(1) })
    snapshot = executeBatch({ type: 'act.restore', snapshot: act })
    expect(actRestore(snapshot, uuid(1))).toEqual(act)
  })

  it('executes slot revision/audio preferences and assembly binding commands', () => {
    const video = insertAsset('video', 100)
    const audio = insertAsset('audio', 110)
    executeBatch(
      { type: 'act.create', actId: uuid(1), name: 'Act' },
      { type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' },
      { type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot' }
    )
    const documentId = session.createEditorDocument(projectId, 'Timeline', '{}', {
      type: 'custom'
    }).documentId

    let snapshot = executeBatch(
      { type: 'slot.setActiveRevision', slotId: uuid(20), revisionId: video.revisionId },
      {
        type: 'slot.setAudioPreference',
        slotId: uuid(20),
        preference: 'mix',
        replacementAudioAssetId: audio.assetId
      },
      {
        type: 'assembly.bind',
        editorDocumentId: documentId,
        clipSlotId: uuid(20),
        timelineItemIds: ['item-a', 'item-b']
      }
    )
    expect(snapshot.clipSlots[0]).toMatchObject({
      activeAssetRevisionId: video.revisionId,
      audioPreference: 'mix',
      replacementAudioAssetId: audio.assetId
    })
    expect(snapshot.assemblyBindings[0]).toMatchObject({ pinned: false })

    snapshot = executeBatch({
      type: 'assembly.setPinned',
      editorDocumentId: documentId,
      clipSlotId: uuid(20),
      pinned: true
    })
    expect(snapshot.assemblyBindings[0]?.pinned).toBe(true)
    expect(
      executeBatch({
        type: 'assembly.unbind',
        editorDocumentId: documentId,
        clipSlotId: uuid(20)
      }).assemblyBindings
    ).toEqual([])
  })

  it('executes audio placement updates and restores an identical removed placement', () => {
    const audio = insertAsset('audio', 200)
    executeBatch(
      { type: 'act.create', actId: uuid(1), name: 'Act' },
      { type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' },
      { type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot' }
    )
    let snapshot = executeBatch({
      type: 'audio.place',
      placementId: uuid(210),
      target: { kind: 'clip', clipSlotId: uuid(20) },
      assetId: audio.assetId,
      orderKey: 'AudioKey'
    })
    expect(snapshot.audioPlacements[0]).toMatchObject({ id: uuid(210), assetId: audio.assetId })
    snapshot = executeBatch({
      type: 'audio.updatePlacement',
      placementId: uuid(210),
      patch: { trimStartSeconds: 1, trimEndSeconds: 4, loop: true, volume: 0.5 }
    })
    const placement = snapshot.audioPlacements[0]!
    expect(placement).toMatchObject({
      trimStartSeconds: 1,
      trimEndSeconds: 4,
      loop: true,
      volume: 0.5
    })
    executeBatch({ type: 'audio.remove', placementId: placement.id })
    snapshot = executeBatch({ type: 'audio.restore', snapshot: placement })
    expect(withoutUpdatedAt(snapshot.audioPlacements[0]!)).toEqual(withoutUpdatedAt(placement))
  })

  it('sets and clears audio segment characters and validates targets', () => {
    const { segmentId, characterId, locationId } = insertAudioSegment()
    executeBatch({ type: 'audioSegment.setCharacter', segmentId, characterId })
    expect(
      projectDb
        .prepare('SELECT character_id FROM audio_dialogue_segments WHERE id = ?')
        .get(segmentId)
    ).toEqual({ character_id: characterId })
    executeBatch({ type: 'audioSegment.setCharacter', segmentId, characterId: null })
    expect(
      projectDb
        .prepare('SELECT character_id FROM audio_dialogue_segments WHERE id = ?')
        .get(segmentId)
    ).toEqual({ character_id: null })

    expect(() =>
      executeBatch({ type: 'audioSegment.setCharacter', segmentId, characterId: locationId })
    ).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(() =>
      executeBatch({ type: 'audioSegment.setCharacter', segmentId: uuid(599), characterId: null })
    ).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(() =>
      executeBatch({ type: 'audioSegment.setCharacter', segmentId, characterId: uuid(598) })
    ).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
  })

  it('executes dialogue script and line operations and restores identical snapshots', () => {
    let snapshot = executeBatch({
      type: 'dialogue.createScript',
      scriptId: uuid(300),
      name: 'Script'
    })
    expect(snapshot.dialogueScripts[0]?.script.name).toBe('Script')
    snapshot = executeBatch(
      {
        type: 'dialogue.addLine',
        lineId: uuid(301),
        scriptId: uuid(300),
        text: 'First',
        direction: 'quietly',
        orderKey: 'b'
      },
      {
        type: 'dialogue.addLine',
        lineId: uuid(302),
        scriptId: uuid(300),
        text: 'Second',
        orderKey: 'c'
      }
    )
    expect(snapshot.dialogueScripts[0]?.lines).toHaveLength(2)
    snapshot = executeBatch(
      { type: 'dialogue.renameScript', scriptId: uuid(300), name: 'Renamed script' },
      {
        type: 'dialogue.updateLine',
        lineId: uuid(301),
        patch: { text: 'Updated', direction: null }
      },
      { type: 'dialogue.moveLine', lineId: uuid(302), orderKey: 'a' }
    )
    expect(snapshot.dialogueScripts[0]).toMatchObject({
      script: { name: 'Renamed script' },
      lines: [{ id: uuid(302) }, { id: uuid(301), text: 'Updated', direction: null }]
    })

    const line = snapshot.dialogueScripts[0]!.lines[0]!
    executeBatch({ type: 'dialogue.removeLine', lineId: line.id })
    snapshot = executeBatch({ type: 'dialogue.restoreLine', snapshot: line })
    expect(snapshot.dialogueScripts[0]!.lines.find(({ id }) => id === line.id)).toEqual(line)

    const script = snapshot.dialogueScripts[0]!
    executeBatch({ type: 'dialogue.deleteScript', scriptId: script.script.id })
    snapshot = executeBatch({ type: 'dialogue.restoreScript', snapshot: script })
    expect({
      script: withoutUpdatedAt(snapshot.dialogueScripts[0]!.script),
      lines: snapshot.dialogueScripts[0]!.lines
    }).toEqual({ script: withoutUpdatedAt(script.script), lines: script.lines })
  })

  it('executes reference add/move/remove/restore and all layer setters', () => {
    const image = insertAsset('image', 400)
    executeBatch(
      { type: 'act.create', actId: uuid(1), name: 'Act' },
      { type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' },
      { type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot' }
    )
    let snapshot = executeBatch(
      {
        type: 'ref.add',
        bindingId: uuid(410),
        ownerType: 'clip',
        ownerId: uuid(20),
        role: 'general',
        assetRevisionId: image.revisionId,
        sourceEntityType: 'character',
        sourceEntityId: uuid(411),
        sourceViewId: uuid(412),
        orderKey: 'b'
      },
      {
        type: 'layer.setDefaults',
        ownerType: 'act',
        ownerId: uuid(1),
        defaults: { fps: 24, seedMode: 'fixed', seed: 7 }
      },
      {
        type: 'layer.setPromptText',
        ownerType: 'scene',
        ownerId: uuid(10),
        text: 'Scene prompt'
      },
      {
        type: 'layer.setPromptDocument',
        ownerType: 'slot',
        ownerId: uuid(20),
        document: {
          version: 1,
          nodes: [
            { type: 'text', text: 'Show ' },
            { type: 'mention', entityType: 'character', entityId: uuid(411) }
          ]
        }
      }
    )
    expect(snapshot.acts[0]?.defaultSettings).toEqual({ fps: 24, seedMode: 'fixed', seed: 7 })
    expect(snapshot.scenes[0]?.promptText).toBe('Scene prompt')
    expect(snapshot.clipSlots[0]?.promptText).toBe(`Show @${uuid(411)}`)
    expect(snapshot.referenceBindings[0]).toMatchObject({ id: uuid(410), orderKey: 'b' })

    snapshot = executeBatch({ type: 'ref.move', bindingId: uuid(410), orderKey: 'a' })
    const binding = snapshot.referenceBindings[0]!
    expect(binding.orderKey).toBe('a')
    executeBatch({ type: 'ref.remove', bindingId: binding.id })
    snapshot = executeBatch({ type: 'ref.restore', snapshot: binding })
    expect(snapshot.referenceBindings[0]).toEqual(binding)
  })
})
