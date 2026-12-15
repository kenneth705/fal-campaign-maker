import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { createFakeAdapter, type FakeFalQueueAdapter } from '@main/generation/adapter'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { ImageJudgeService } from '@main/services/image-judge'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProductionOperationsService } from '@main/services/production-operations'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { ImageJudgementEvent } from '@shared/domain/image-judgement'

const PASS_VERDICT = JSON.stringify({
  pass: true,
  score: 8,
  issues: [],
  fix_instructions: ''
})

let fixtureRoot: string
let blueImage: string
let redImage: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-image-judge-fixtures-'))
  blueImage = join(fixtureRoot, 'blue.png')
  redImage = join(fixtureRoot, 'red.png')
  await makeImage(blueImage, 'blue')
  await makeImage(redImage, 'red')
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

describe('image judge', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let adapter: FakeFalQueueAdapter
  let service: ImageJudgeService
  let projectId: string
  let events: ImageJudgementEvent[]
  let visionInputs: Array<Record<string, unknown>>
  let visionOutputs: string[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-image-judge-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'image-judge-test' })
    const settings = new SettingsRepository(globalDb)
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(fixtureRoot)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Image judge').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    visionInputs = []
    visionOutputs = [PASS_VERDICT]
    adapter = createFakeAdapter({
      fixtureFor: () => blueImage,
      pollsToComplete: 1,
      visionOutputFor: (_submitIndex, input) => {
        visionInputs.push(input)
        return visionOutputs[Math.min(visionInputs.length - 1, visionOutputs.length - 1)]!
      }
    })
    events = []
    service = new ImageJudgeService({
      session,
      media,
      adapter,
      operations: new ProductionOperationsService(session),
      logger,
      emit: (event) => events.push(event)
    })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('records the accepted request before polling and preserves raw provider output after parse failure', async () => {
    const [candidate] = await media.importFiles(projectId, [blueImage])
    visionOutputs = ['unparseable judge output']
    const operations = new ProductionOperationsService(session)
    const status = adapter.status.bind(adapter)
    let accepted: string | undefined
    adapter.status = async (endpointId, requestId) => {
      accepted = requestId
      const operation = operations.list(projectId)[0]!
      expect(operation.kind).toBe('image-judge')
      expect(operation.targetId).toBe(candidate!.asset!.activeRevisionId)
      expect(operation.jobIds).toEqual([requestId])
      expect(operation.result['requestId']).toBe(requestId)
      return status(endpointId, requestId)
    }
    const result = await service.judgeImage(projectId, {
      candidateRevisionId: candidate!.asset!.activeRevisionId,
      brief: 'Blue test',
      referenceRevisionIds: [],
      rubricKind: 'setup-still'
    })
    expect(result.status).toBe('error')
    const operation = operations.list(projectId)[0]!
    expect(operation.status).toBe('failed')
    expect(operation.jobIds).toEqual([accepted])
    expect(operation.result).toMatchObject({
      providerOutput: { output: 'unparseable judge output' },
      rawOutput: 'unparseable judge output'
    })
  })

  it(
    'uploads time-ordered candidate frames before references and never caches candidate uploads',
    { timeout: 60_000 },
    async () => {
      const imported = await media.importFiles(projectId, [
        blueImage,
        redImage,
        blueImage,
        redImage
      ])
      const ids = imported.map((item) => item.asset!.activeRevisionId)
      const input = {
        candidateRevisionId: ids[0]!,
        candidateFrames: ids.slice(0, 3).map((revisionId, index) => ({
          revisionId,
          label: `${index + 1} seconds`
        })),
        referenceRevisionIds: [ids[3]!],
        referenceRoles: { [ids[3]!]: 'approved master' },
        brief: 'Office video',
        rubricKind: 'clip-video' as const
      }
      const result = await service.judgeImage(projectId, input)
      expect(result.status).toBe('judged')
      expect(result.candidateRevisionId).toBe(ids[0])
      const firstUrls = visionInputs[0]!['image_urls'] as string[]
      expect(firstUrls).toHaveLength(4)
      expect(visionInputs[0]!['prompt']).toContain('Image 3 = 3 seconds')
      expect(visionInputs[0]!['prompt']).toContain('Image 4: approved master')
      expect((await service.judgeImage(projectId, input)).id).toBe(result.id)
      expect(adapter.submitCount).toBe(1)
      await service.judgeImage(projectId, { ...input, force: true })
      const forcedUrls = visionInputs[1]!['image_urls'] as string[]
      expect(forcedUrls[3]).toBe(firstUrls[3])
      for (let index = 0; index < 3; index++) {
        expect(forcedUrls[index]).not.toBe(firstUrls[index])
      }
      await service.judgeImage(projectId, {
        ...input,
        candidateFrames: input.candidateFrames.map((frame, index) => ({
          ...frame,
          label: `${index + 2} seconds`
        }))
      })
      expect(adapter.submitCount).toBe(3)
    }
  )

  it('rejects empty or mismatched candidate frame keys before calling the provider', async () => {
    const input = {
      candidateRevisionId: 'first',
      brief: 'Video',
      referenceRevisionIds: [],
      rubricKind: 'clip-video' as const
    }
    await expect(service.judgeImage(projectId, { ...input, candidateFrames: [] })).rejects.toThrow(
      'Candidate video frames must be nonempty'
    )
    await expect(
      service.judgeImage(projectId, {
        ...input,
        candidateFrames: [{ revisionId: 'other', label: '1 second' }]
      })
    ).rejects.toThrow('start with candidateRevisionId')
    expect(adapter.submitCount).toBe(0)
  })

  it(
    'judges, persists, and emits with candidate-first image ordering',
    { timeout: 60_000 },
    async () => {
      const [candidate, reference] = await media.importFiles(projectId, [blueImage, redImage])
      const candidateRevisionId = candidate!.asset!.activeRevisionId
      const referenceRevisionId = reference!.asset!.activeRevisionId

      const judgement = await service.judgeImage(projectId, {
        candidateRevisionId,
        brief: 'A blue location master.',
        referenceRevisionIds: [referenceRevisionId],
        referenceRoles: { [referenceRevisionId]: 'style-anchor' },
        rubricKind: 'location-master',
        priorCritiques: []
      })

      expect(judgement).toMatchObject({
        status: 'judged',
        verdict: 'pass',
        score: 8,
        candidateRevisionId,
        referenceRevisionIds: [referenceRevisionId],
        promptVersion: expect.stringMatching(/^v2:/)
      })
      const row = projectDb
        .prepare(
          'SELECT status, verdict, score FROM image_judgements WHERE candidate_revision_id = ?'
        )
        .get<{ status: string; verdict: string; score: number }>(candidateRevisionId)
      expect(row).toMatchObject({ status: 'judged', verdict: 'pass', score: 8 })

      expect(visionInputs).toHaveLength(1)
      const urls = visionInputs[0]!['image_urls'] as string[]
      expect(urls).toHaveLength(2)
      expect(String(visionInputs[0]!['prompt'])).toContain('Image 1 is the CANDIDATE under review')
      expect(String(visionInputs[0]!['prompt'])).toContain('style-anchor')
      expect(events.map((event) => event.phase)).toEqual(['judging', 'judged'])
      expect(service.listJudgements(projectId, [candidateRevisionId])).toHaveLength(1)
    }
  )

  it(
    'serves the cache on repeat, re-judges on force, and reuses reference uploads',
    { timeout: 60_000 },
    async () => {
      const [candidateA, candidateB, reference] = await media.importFiles(projectId, [
        blueImage,
        redImage,
        blueImage
      ])
      const referenceRevisionId = reference!.asset!.activeRevisionId
      const base = {
        brief: 'b',
        referenceRevisionIds: [referenceRevisionId],
        rubricKind: 'coverage-view' as const,
        priorCritiques: []
      }

      const first = await service.judgeImage(projectId, {
        ...base,
        candidateRevisionId: candidateA!.asset!.activeRevisionId
      })
      expect(adapter.submitCount).toBe(1)
      const completedOperations = new ProductionOperationsService(session).list(projectId)
      expect(completedOperations).toHaveLength(1)
      expect(completedOperations[0]?.status).toBe('completed')

      const cached = await service.judgeImage(projectId, {
        ...base,
        candidateRevisionId: candidateA!.asset!.activeRevisionId
      })
      expect(cached.id).toBe(first.id)
      expect(adapter.submitCount).toBe(1)
      expect(new ProductionOperationsService(session).list(projectId)).toHaveLength(1)

      await service.judgeImage(projectId, {
        ...base,
        candidateRevisionId: candidateB!.asset!.activeRevisionId
      })
      expect(adapter.submitCount).toBe(2)
      const firstUrls = visionInputs[0]!['image_urls'] as string[]
      const secondUrls = visionInputs[1]!['image_urls'] as string[]
      expect(secondUrls[1]).toBe(firstUrls[1])
      expect(secondUrls[0]).not.toBe(firstUrls[0])

      const forced = await service.judgeImage(projectId, {
        ...base,
        candidateRevisionId: candidateA!.asset!.activeRevisionId,
        force: true
      })
      expect(adapter.submitCount).toBe(3)
      expect(forced.status).toBe('judged')
    }
  )

  it(
    'invalidates verdicts when the brief or reference roles change',
    { timeout: 60000 },
    async () => {
      const [candidate, reference] = await media.importFiles(projectId, [blueImage, redImage])
      const input = {
        candidateRevisionId: candidate!.asset!.activeRevisionId,
        referenceRevisionIds: [reference!.asset!.activeRevisionId],
        brief: 'Blue wall',
        rubricKind: 'location-master' as const
      }
      const first = await service.judgeImage(projectId, input)
      const changed = await service.judgeImage(projectId, { ...input, brief: 'Red wall' })
      const role = await service.judgeImage(projectId, {
        ...input,
        referenceRoles: { [input.referenceRevisionIds[0]!]: 'identity-anchor' }
      })
      expect(new Set([first.id, changed.id, role.id]).size).toBe(3)
      expect(visionInputs).toHaveLength(3)
    }
  )

  it(
    'persists unparseable output as a loud error and never caches it',
    { timeout: 60_000 },
    async () => {
      const [candidate] = await media.importFiles(projectId, [blueImage])
      const candidateRevisionId = candidate!.asset!.activeRevisionId
      visionOutputs = ['I refuse to answer in JSON.', PASS_VERDICT]

      const errored = await service.judgeImage(projectId, {
        candidateRevisionId,
        brief: 'b',
        referenceRevisionIds: [],
        rubricKind: 'character-sheet',
        priorCritiques: []
      })
      expect(errored).toMatchObject({ status: 'error', verdict: null, score: null })
      expect(errored.errorMessage).toContain('no JSON object')
      expect(events.map((event) => event.phase)).toEqual(['judging', 'judge-error'])

      const retried = await service.judgeImage(projectId, {
        candidateRevisionId,
        brief: 'b',
        referenceRevisionIds: [],
        rubricKind: 'character-sheet',
        priorCritiques: []
      })
      expect(adapter.submitCount).toBe(2)
      expect(retried).toMatchObject({ status: 'judged', verdict: 'pass' })
      expect(service.listJudgements(projectId, [candidateRevisionId])).toHaveLength(1)
    }
  )
})

async function makeImage(path: string, color: string): Promise<void> {
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:size=64x48`,
    '-frames:v',
    '1',
    '-threads',
    '1',
    path
  ])
}
