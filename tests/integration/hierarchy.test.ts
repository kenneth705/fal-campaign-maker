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
import type { ActRestore, ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function expectAppError(action: () => unknown, code: AppError['code']): void {
  try {
    action()
    expect.fail(`Expected ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(AppError)
    expect((error as AppError).code).toBe(code)
  }
}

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

describe('ProjectSessionService hierarchy commands', () => {
  let tempRoot: string
  let globalDb: Database
  let projects: ProjectService
  let session: ProjectSessionService
  let projectId: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'falmm-hierarchy-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: tempRoot })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'hierarchy-test' })
    projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: new PathAuthorizer()
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Hierarchy').id
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  const execute = (command: ProjectCommand): ProjectSnapshot => session.execute(projectId, command)

  it('creates acts, scenes, and slots in deterministic order with append and insert-between keys', () => {
    session.open(projectId)
    execute({ type: 'act.create', actId: uuid(1), name: 'Act one' })
    let snapshot = execute({ type: 'act.create', actId: uuid(2), name: 'Act three' })
    const middleActKey = keyBetween(
      snapshot.acts.find(({ id }) => id === uuid(1))?.orderKey ?? null,
      snapshot.acts.find(({ id }) => id === uuid(2))?.orderKey ?? null
    )
    snapshot = execute({
      type: 'act.create',
      actId: uuid(3),
      name: 'Act two',
      orderKey: middleActKey
    })
    expect(snapshot.acts.map(({ name }) => name)).toEqual(['Act one', 'Act two', 'Act three'])

    execute({ type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene one' })
    snapshot = execute({
      type: 'scene.create',
      sceneId: uuid(11),
      actId: uuid(1),
      name: 'Scene three'
    })
    const sceneKeys = snapshot.scenes.filter(({ actId }) => actId === uuid(1))
    snapshot = execute({
      type: 'scene.create',
      sceneId: uuid(12),
      actId: uuid(1),
      name: 'Scene two',
      orderKey: keyBetween(sceneKeys[0]?.orderKey ?? null, sceneKeys[1]?.orderKey ?? null)
    })
    expect(snapshot.scenes.map(({ name }) => name)).toEqual([
      'Scene one',
      'Scene two',
      'Scene three'
    ])

    execute({ type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot one' })
    snapshot = execute({
      type: 'slot.create',
      slotId: uuid(21),
      sceneId: uuid(10),
      name: 'Slot three'
    })
    snapshot = execute({
      type: 'slot.create',
      slotId: uuid(22),
      sceneId: uuid(10),
      name: 'Slot two',
      orderKey: keyBetween(
        snapshot.clipSlots[0]?.orderKey ?? null,
        snapshot.clipSlots[1]?.orderKey ?? null
      )
    })
    expect(snapshot.clipSlots.map(({ name }) => name)).toEqual([
      'Slot one',
      'Slot two',
      'Slot three'
    ])
  })

  it('renames and moves scenes and slots across parents', () => {
    session.open(projectId)
    execute({ type: 'act.create', actId: uuid(1), name: 'First' })
    execute({ type: 'act.create', actId: uuid(2), name: 'Second' })
    execute({ type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' })
    execute({ type: 'scene.create', sceneId: uuid(11), actId: uuid(2), name: 'Destination' })
    execute({ type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot' })

    execute({ type: 'act.rename', actId: uuid(1), name: '  Renamed act  ' })
    execute({ type: 'act.move', actId: uuid(2), orderKey: 'Zz' })
    execute({ type: 'scene.rename', sceneId: uuid(10), name: 'Renamed scene' })
    execute({ type: 'scene.move', sceneId: uuid(10), actId: uuid(2), orderKey: 'a5' })
    execute({ type: 'slot.rename', slotId: uuid(20), name: 'Renamed slot' })
    const snapshot = execute({
      type: 'slot.move',
      slotId: uuid(20),
      sceneId: uuid(11),
      orderKey: 'a6'
    })

    expect(snapshot.acts[0]).toMatchObject({ id: uuid(2), orderKey: 'Zz' })
    expect(snapshot.acts.find(({ id }) => id === uuid(1))?.name).toBe('Renamed act')
    expect(snapshot.scenes.find(({ id }) => id === uuid(10))).toMatchObject({
      name: 'Renamed scene',
      actId: uuid(2),
      orderKey: 'a5'
    })
    expect(snapshot.clipSlots.find(({ id }) => id === uuid(20))).toMatchObject({
      name: 'Renamed slot',
      sceneId: uuid(11),
      orderKey: 'a6'
    })
    expectAppError(
      () => execute({ type: 'slot.rename', slotId: uuid(20), name: '   ' }),
      'INVALID_INPUT'
    )
  })

  it('cascades act deletion, restores the identical subtree, and rejects existing restore ids', () => {
    session.open(projectId)
    execute({ type: 'act.create', actId: uuid(1), name: 'Act' })
    execute({ type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' })
    const before = execute({
      type: 'slot.create',
      slotId: uuid(20),
      sceneId: uuid(10),
      name: 'Slot'
    })
    const restore = actRestore(before, uuid(1))

    expectAppError(() => execute({ type: 'act.restore', snapshot: restore }), 'CONFLICT')
    const deleted = execute({ type: 'act.delete', actId: uuid(1) })
    expect(deleted.acts).toEqual([])
    expect(deleted.scenes).toEqual([])
    expect(deleted.clipSlots).toEqual([])

    const restored = execute({ type: 'act.restore', snapshot: restore })
    expect(actRestore(restored, uuid(1))).toEqual(restore)
  })

  it('round-trips prompt text through MentionDocument JSON at all owner levels', () => {
    session.open(projectId)
    execute({ type: 'act.create', actId: uuid(1), name: 'Act' })
    execute({ type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' })
    execute({ type: 'slot.create', slotId: uuid(20), sceneId: uuid(10), name: 'Slot' })

    execute({
      type: 'layer.setPromptText',
      ownerType: 'project',
      ownerId: projectId,
      text: 'Project prompt'
    })
    execute({ type: 'layer.setPromptText', ownerType: 'act', ownerId: uuid(1), text: 'Act prompt' })
    execute({
      type: 'layer.setPromptText',
      ownerType: 'scene',
      ownerId: uuid(10),
      text: 'Scene prompt'
    })
    const snapshot = execute({
      type: 'layer.setPromptText',
      ownerType: 'slot',
      ownerId: uuid(20),
      text: 'Slot prompt'
    })

    expect(snapshot.project.promptText).toBe('Project prompt')
    expect(snapshot.acts[0]?.promptText).toBe('Act prompt')
    expect(snapshot.scenes[0]?.promptText).toBe('Scene prompt')
    expect(snapshot.clipSlots[0]?.promptText).toBe('Slot prompt')

    session.close()
    const projectDb = openDatabase(join(projects.getPath(projectId), 'project.sqlite'))
    for (const { table, id, text } of [
      { table: 'project_meta', id: projectId, text: 'Project prompt' },
      { table: 'acts', id: uuid(1), text: 'Act prompt' },
      { table: 'scenes', id: uuid(10), text: 'Scene prompt' },
      { table: 'clip_slots', id: uuid(20), text: 'Slot prompt' }
    ]) {
      const row = projectDb
        .prepare(`SELECT prompt_document FROM ${table} WHERE id = ?`)
        .get<{ prompt_document: string }>(id)
      expect(JSON.parse(row?.prompt_document ?? '')).toEqual({
        version: 1,
        nodes: [{ type: 'text', text }]
      })
    }
    projectDb.close()
  })

  it('requires an open matching session and persists commands across reopen', () => {
    expectAppError(() => session.getSnapshot(projectId), 'CONFLICT')
    expectAppError(
      () => execute({ type: 'act.create', actId: uuid(1), name: 'No session' }),
      'CONFLICT'
    )

    session.open(projectId)
    const saved = execute({ type: 'act.create', actId: uuid(1), name: 'Durable' })
    session.close()
    expect(session.open(projectId)).toEqual(saved)
  })

  it('keeps 100 sequential appended slots in valid lexical order through SQLite', () => {
    session.open(projectId)
    execute({ type: 'act.create', actId: uuid(1), name: 'Act' })
    execute({ type: 'scene.create', sceneId: uuid(10), actId: uuid(1), name: 'Scene' })
    let snapshot: ProjectSnapshot | undefined
    for (let index = 0; index < 100; index += 1) {
      snapshot = execute({
        type: 'slot.create',
        slotId: uuid(100 + index),
        sceneId: uuid(10),
        name: `Slot ${index}`
      })
    }
    const keys = snapshot?.clipSlots.map(({ orderKey }) => orderKey) ?? []
    expect(keys).toHaveLength(100)
    expect([...keys].sort()).toEqual(keys)
    expect(new Set(keys).size).toBe(100)
  })
})
