import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { Dinov2Encoder, buildDinov2Input } from '@main/identity/dinov2'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { VisualIdentityService, visualIdentityFilter } from '@main/services/visual-identity'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { visualIdentityInputSchema } from '@shared/domain/visual-identity'

const repo = resolve(import.meta.dirname, '../..')
const modelsDir = join(repo, 'resources/models/identity')

describe('DINOv2 official ONNX export and durable evidence', () => {
  let root: string
  let globalDb: Database
  let session: ProjectSessionService
  let media: MediaService
  let projectId: string
  let service: VisualIdentityService
  let encoder: Dinov2Encoder

  beforeEach(async () => {
    configureFfmpeg({ isPackaged: false, resourcesPath: '' })
    root = await mkdtemp(join(tmpdir(), 'falmm-dinov2-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'dinov2-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(join(repo, 'tests/fixtures/identity'))
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Visual evidence').id
    projects.open(projectId)
    session.open(projectId)
    media = new MediaService({ session, pathAuthorizer, logger })
    encoder = new Dinov2Encoder(modelsDir)
    service = new VisualIdentityService({ session, media, modelsDir, logger, encoder })
  })
  afterEach(async () => {
    session.close()
    globalDb.close()
    await rm(root, { recursive: true, force: true })
  })

  it(
    'runs the actual exported model and matches the pinned PyTorch class-token reference',
    { timeout: 30_000 },
    async () => {
      const reference = JSON.parse(
        await readFile(join(repo, 'tests/fixtures/identity/dinov2-export-reference.json'), 'utf8')
      ) as { expected: number[] }
      const size = 3 * 224 * 224
      const input = Float32Array.from({ length: size }, (_, index) => -2 + (index * 4) / (size - 1))
      const actual = await encoder.embed(input)
      const maxError = Math.max(
        ...actual.map((value, index) => Math.abs(value - reference.expected[index]!))
      )
      expect(actual).toHaveLength(384)
      expect(Math.hypot(...actual)).toBeCloseTo(1, 6)
      expect(maxError).toBeLessThan(0.00001)
      expect(await encoder.modelInfo()).toMatchObject({
        sha256: 'b8acd251b0b8e65d8af5ac694784ce9fc645324fcbad63e4823b194ab99f70d5',
        dimensions: 384
      })
    }
  )

  it(
    'compares actual images, persists evidence, and caches immutable revision plus region plus model',
    { timeout: 30_000 },
    async () => {
      const [imported] = await media.importFiles(projectId, [
        join(repo, 'tests/fixtures/identity/face-a.jpg')
      ])
      const revisionId = imported!.asset!.activeRevisionId
      const whole = { revisionId, subjectCount: 1, roi: null }
      const embed = vi.spyOn(encoder, 'embed')
      const first = await service.compare(projectId, {
        candidate: whole,
        reference: whole,
        rendering: 'stylized'
      })
      expect(first.cosineSimilarity).toBeCloseTo(1, 6)
      expect(first).toMatchObject({ advisory: true, weakSignal: true })
      expect(embed).toHaveBeenCalledTimes(1)
      await service.compare(projectId, {
        candidate: { ...whole, roi: { x: 0.15, y: 0.15, width: 0.7, height: 0.7 } },
        reference: whole,
        rendering: 'photoreal'
      })
      expect(embed).toHaveBeenCalledTimes(2)
      expect(
        session
          .getOpenProjectContext(projectId)
          .db.prepare('SELECT COUNT(*) AS n FROM visual_identity_embeddings')
          .get<{ n: number }>()?.n
      ).toBe(2)
      session.close()
      session.open(projectId)
      expect(service.list(projectId)).toHaveLength(2)
      expect(service.list(projectId).find((item) => item.id === first.id)).toEqual(first)
      await service.compare(projectId, {
        candidate: whole,
        reference: whole,
        rendering: 'photoreal'
      })
      expect(embed).toHaveBeenCalledTimes(2)
    }
  )

  it('requires explicit regions for multiple subjects and keeps RGB normalization separate from SFace', () => {
    expect(
      visualIdentityInputSchema.safeParse({
        candidate: { revisionId: crypto.randomUUID(), roi: null, subjectCount: 2 },
        reference: { revisionId: crypto.randomUUID(), roi: null, subjectCount: 1 },
        rendering: 'stylized'
      }).success
    ).toBe(false)
    const rgb = new Uint8Array(224 * 224 * 3)
    rgb[0] = 255
    const input = buildDinov2Input(rgb)
    expect(input[0]).toBeCloseTo((1 - 0.485) / 0.229)
    expect(input[224 * 224]).toBeCloseTo(-0.456 / 0.224)
    expect(visualIdentityFilter(1000, 500, { x: 0.1, y: 0.2, width: 0.4, height: 0.5 })).toBe(
      'crop=400:250:100:100,scale=410:256:flags=bicubic,crop=224:224,format=rgb24'
    )
  })
})
