import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openPromise } from 'yauzl'
import { ZipFile } from 'yazl'
import { precheckDiskSpace } from '@main/package/import'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'

const roots: string[] = []
const services: AppServices[] = []
let fixtureRoot: string
let videoFixture: string
let imageFixture: string

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

function tempRoot(prefix = 'falmm-package-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function startServices(): AppServices {
  const root = tempRoot()
  const licenses = join(root, 'resources', 'licenses')
  mkdirSync(licenses, { recursive: true })
  writeFileSync(join(licenses, 'NOTICE.txt'), 'Package fixture notice\n')
  const app = bootstrapApp({ isPackaged: false, repoRoot: root, safeStorage })
  app.pathAuthorizer.addRoot(fixtureRoot)
  services.push(app)
  return app
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

async function readZip(path: string): Promise<Map<string, Buffer>> {
  const zip = await openPromise(path, { autoClose: false, lazyEntries: true })
  const files = new Map<string, Buffer>()
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith('/')) continue
      const chunks: Buffer[] = []
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      files.set(entry.fileName, Buffer.concat(chunks))
    }
  } finally {
    zip.close()
  }
  return files
}

async function writeZip(path: string, entries: Map<string, Buffer>): Promise<void> {
  const zip = new ZipFile()
  const output = createWriteStream(path)
  zip.outputStream.pipe(output)
  for (const [name, body] of entries) zip.addBuffer(body, name)
  zip.end()
  await finished(output)
}

async function rewriteZip(
  source: string,
  destination: string,
  mutate: (entries: Map<string, Buffer>) => void
): Promise<void> {
  const entries = await readZip(source)
  mutate(entries)
  await writeZip(destination, entries)
}

function replaceEvery(buffer: Buffer, from: string, to: string): Buffer {
  expect(Buffer.byteLength(from)).toBe(Buffer.byteLength(to))
  const result = Buffer.from(buffer)
  const needle = Buffer.from(from)
  const replacement = Buffer.from(to)
  let offset = 0
  while ((offset = result.indexOf(needle, offset)) !== -1) {
    replacement.copy(result, offset)
    offset += replacement.length
  }
  return result
}

function normalizeProjectId(snapshot: ProjectSnapshot, oldId: string, newId: string): unknown {
  return JSON.parse(JSON.stringify(snapshot).replaceAll(oldId, newId))
}

function stagingEntries(app: AppServices): string[] {
  return readdirSync(app.workspace.root).filter((name) => name.startsWith('.falmm-import-'))
}

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = tempRoot('falmm-package-fixtures-')
  videoFixture = join(fixtureRoot, 'video.mp4')
  imageFixture = join(fixtureRoot, 'image.png')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=1:size=160x90:rate=12',
    '-pix_fmt',
    'yuv420p',
    videoFixture
  ])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=purple:size=80x60',
    '-frames:v',
    '1',
    '-threads',
    '1',
    imageFixture
  ])
})

afterEach(() => {
  for (const app of services.splice(0)) {
    app.generation.dispose()
    app.projectSession.close()
    app.db.close()
  }
})

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('portable project packages', () => {
  it('round-trips scenario 15 and remaps an in-workspace collision', async () => {
    const source = startServices()
    const project = source.projects.create('Portable Story')
    source.projects.open(project.id)
    source.projectSession.open(project.id)
    const importedMedia = await source.media.importFiles(project.id, [videoFixture, imageFixture])
    expect(importedMedia.every(({ ok }) => ok)).toBe(true)
    const imageRevision = importedMedia[1]?.asset?.activeRevisionId
    if (!imageRevision) throw new Error('Image fixture was not ingested')
    const actId = randomUUID()
    const sceneId = randomUUID()
    const slotId = randomUUID()
    source.projectSession.execute(project.id, { type: 'act.create', actId, name: 'Act One' })
    source.projectSession.execute(project.id, {
      type: 'scene.create',
      sceneId,
      actId,
      name: 'Scene One'
    })
    source.projectSession.execute(project.id, {
      type: 'slot.create',
      slotId,
      sceneId,
      name: 'Opening'
    })
    source.projectSession.execute(project.id, {
      type: 'ref.add',
      bindingId: randomUUID(),
      ownerType: 'scene',
      ownerId: sceneId,
      role: 'style',
      assetRevisionId: imageRevision
    })
    const sourceSnapshot = source.projectSession.getSnapshot(project.id)
    const packagePath = join(tempRoot(), 'portable-story.falmm')
    await source.packageService.exportPackage(project.id, {
      outputPath: packagePath,
      includeRenders: false
    })

    const archive = await readZip(packagePath)
    expect([...archive.keys()]).toEqual(
      expect.arrayContaining([
        'manifest.json',
        'project/project.sqlite',
        'catalog/model-snapshots.json',
        'licenses/NOTICE.txt',
        'checksums.json'
      ])
    )
    expect([...archive.keys()].filter((name) => name.startsWith('project/media/'))).toHaveLength(2)
    expect(
      [...archive.keys()].every(
        (name) =>
          name === 'manifest.json' ||
          name === 'checksums.json' ||
          name.startsWith('project/') ||
          name.startsWith('catalog/') ||
          name.startsWith('licenses/')
      )
    ).toBe(true)
    expect([...archive.keys()].some((name) => /settings|credential|fal[_-]?key/i.test(name))).toBe(
      false
    )
    const manifest = JSON.parse(archive.get('manifest.json')!.toString()) as {
      format: string
      schemaVersion: number
      projectId: string
      projectName: string
      assetCount: number
      checksums: Record<string, string>
      [key: string]: unknown
    }
    expect(manifest).toMatchObject({
      format: 'fal-movie-maker',
      schemaVersion: 44,
      projectId: project.id,
      projectName: 'Portable Story',
      assetCount: 2
    })
    expect(Object.keys(manifest).some((key) => /key|credential|secret/i.test(key))).toBe(false)
    for (const [name, checksum] of Object.entries(manifest.checksums)) {
      expect(sha256(archive.get(name)!)).toBe(checksum)
    }
    expect(JSON.parse(archive.get('checksums.json')!.toString())).toEqual(manifest.checksums)

    const target = startServices()
    delete process.env['FAL_KEY']
    const imported = await target.packageService.importPackage(packagePath)
    expect(imported.id).toBe(project.id)
    expect(target.projects.list()).toContainEqual(imported)
    const importedSnapshot = target.projectSession.open(imported.id)
    expect(importedSnapshot).toEqual(sourceSnapshot)
    for (const asset of target.media.listAssets(imported.id)) {
      for (const revision of asset.revisions) {
        const path = join(imported.path, revision.relativePath)
        expect(existsSync(path)).toBe(true)
        expect(sha256(readFileSync(path))).toBe(revision.checksum)
      }
    }

    const collision = await source.packageService.importPackage(packagePath)
    expect(collision.id).not.toBe(project.id)
    expect(collision.name).toBe('Portable Story (imported)')
    const collisionSnapshot = source.projectSession.open(collision.id)
    const normalizedCollision = normalizeProjectId(
      collisionSnapshot,
      collision.id,
      project.id
    ) as ProjectSnapshot
    expect({ ...normalizedCollision, project: sourceSnapshot.project }).toEqual(sourceSnapshot)
    expect(source.projectSession.open(project.id)).toEqual(sourceSnapshot)
  })

  it('rejects traversal, checksum tampering, and newer schemas without leftovers', async () => {
    const source = startServices()
    const project = source.projects.create('Security Package')
    source.projects.open(project.id)
    source.projectSession.open(project.id)
    await source.media.importFiles(project.id, [imageFixture])
    const packagePath = join(tempRoot(), 'security.falmm')
    await source.packageService.exportPackage(project.id, {
      outputPath: packagePath,
      includeRenders: false
    })
    const target = startServices()

    const safeTraversal = join(tempRoot(), 'safe-traversal.zip')
    await writeZip(safeTraversal, new Map([['aa/evil.txt', Buffer.from('evil')]]))
    const traversal = join(tempRoot(), 'traversal.falmm')
    writeFileSync(
      traversal,
      replaceEvery(readFileSync(safeTraversal), 'aa/evil.txt', '../evil.txt')
    )
    const outsidePath = join(target.workspace.root, 'evil.txt')
    await expect(target.packageService.importPackage(traversal)).rejects.toMatchObject<AppError>({
      code: 'INVALID_INPUT',
      message: 'unsafe package'
    })
    expect(existsSync(outsidePath)).toBe(false)
    expect(stagingEntries(target)).toEqual([])

    const symlink = join(tempRoot(), 'symlink.falmm')
    const symlinkZip = new ZipFile()
    const symlinkOutput = createWriteStream(symlink)
    symlinkZip.outputStream.pipe(symlinkOutput)
    symlinkZip.addBuffer(Buffer.from('../../evil.txt'), 'licenses/link', { mode: 0o120777 })
    symlinkZip.end()
    await finished(symlinkOutput)
    await expect(target.packageService.importPackage(symlink)).rejects.toMatchObject<AppError>({
      code: 'INVALID_INPUT',
      message: 'unsafe package'
    })
    expect(stagingEntries(target)).toEqual([])

    const tampered = join(tempRoot(), 'tampered.falmm')
    await rewriteZip(packagePath, tampered, (entries) => {
      const mediaName = [...entries.keys()].find((name) => name.startsWith('project/media/'))
      if (!mediaName) throw new Error('Missing media entry')
      entries.set(mediaName, Buffer.from('tampered'))
    })
    await expect(target.packageService.importPackage(tampered)).rejects.toMatchObject<AppError>({
      code: 'IO_ERROR',
      message: 'Package checksum mismatch'
    })
    expect(stagingEntries(target)).toEqual([])
    expect(target.projects.list()).toEqual([])

    const newer = join(tempRoot(), 'newer.falmm')
    await rewriteZip(packagePath, newer, (entries) => {
      const manifest = JSON.parse(entries.get('manifest.json')!.toString()) as Record<
        string,
        unknown
      >
      manifest['schemaVersion'] = 999
      entries.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
    })
    await expect(target.packageService.importPackage(newer)).rejects.toMatchObject<AppError>({
      code: 'CONFLICT',
      message: 'created by a newer version'
    })
    expect(stagingEntries(target)).toEqual([])
    expect(target.projects.list()).toEqual([])
  })

  it('prechecks 110% of uncompressed bytes using injected statfs', async () => {
    await expect(
      precheckDiskSpace('/workspace', 1_000, async () => ({ bavail: 1, bsize: 1_099 }))
    ).rejects.toMatchObject<AppError>({ code: 'IO_ERROR', message: 'not enough disk space' })
    await expect(
      precheckDiskSpace('/workspace', 1_000, async () => ({ bavail: 1, bsize: 1_100 }))
    ).resolves.toBeUndefined()
  })
})
