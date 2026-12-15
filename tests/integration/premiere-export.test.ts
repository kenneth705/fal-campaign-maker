import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { ingestFile } from '@main/media/ingest'
import { SettingsRepository } from '@main/repositories/settings'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { performPremiereExport } from '@main/services/premiere-export'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { createEmptyDocument, type EditorDocument } from '@shared/editor/document'
import type { Fcp7MediaInfo } from '@shared/interchange/fcp7'

let fixtureRoot: string
let videoFixture: string
let audioFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-premiere-fixtures-'))
  videoFixture = join(fixtureRoot, 'premiere-video.mp4')
  audioFixture = join(fixtureRoot, 'premiere-audio.wav')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=1:size=160x90:rate=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    videoFixture
  ])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:duration=1',
    '-c:a',
    'pcm_s16le',
    audioFixture
  ])
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

describe('Premiere Pro export service', () => {
  let root: string
  let globalDb: Database
  let session: ProjectSessionService
  let media: MediaService
  let authorizer: PathAuthorizer
  let projectId: string
  let projectPath: string
  let exportDir: string
  let document: EditorDocument
  let sourceByRevision: Map<string, string>
  let mediaByRevision: Map<string, Fcp7MediaInfo>
  let videoRevisionId: string
  let audioRevisionId: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'falmm-premiere-export-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    authorizer = new PathAuthorizer()
    const logger = createLogger({ dir: workspace.logsDir, name: 'premiere-export-test' })
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer: authorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Premiere Project').id
    projectPath = projects.getPath(projectId)
    projects.open(projectId)
    session.open(projectId)
    media = new MediaService({ session, pathAuthorizer: authorizer, logger })
    const { db } = session.getOpenProjectContext(projectId)
    const importedVideo = await ingestFile(
      {},
      {
        projectId,
        projectDb: db,
        projectPath,
        sourcePath: videoFixture,
        origin: 'imported',
        displayName: 'Opening Shot'
      }
    )
    const importedAudio = await ingestFile(
      {},
      {
        projectId,
        projectDb: db,
        projectPath,
        sourcePath: audioFixture,
        origin: 'imported',
        displayName: 'Score'
      }
    )
    videoRevisionId = importedVideo.revision.id
    audioRevisionId = importedAudio.revision.id
    const videoSource = media.getRevisionFile(projectId, videoRevisionId).absolutePath
    const audioSource = media.getRevisionFile(projectId, audioRevisionId).absolutePath
    sourceByRevision = new Map([
      [videoRevisionId, videoSource],
      [audioRevisionId, audioSource]
    ])
    mediaByRevision = new Map([
      [
        videoRevisionId,
        {
          revisionId: videoRevisionId,
          displayName: importedVideo.asset.displayName,
          kind: importedVideo.asset.kind,
          durationSeconds: importedVideo.revision.durationSeconds,
          fps: importedVideo.revision.fps,
          hasAudio: importedVideo.revision.hasAudio,
          width: importedVideo.revision.width,
          height: importedVideo.revision.height
        }
      ],
      [
        audioRevisionId,
        {
          revisionId: audioRevisionId,
          displayName: importedAudio.asset.displayName,
          kind: importedAudio.asset.kind,
          durationSeconds: importedAudio.revision.durationSeconds,
          hasAudio: true
        }
      ]
    ])
    document = createEmptyDocument(projectId)
    document.timeline.clips = [
      {
        id: 'video',
        kind: 'video',
        trackId: 'track-v1',
        timelineStart: 0,
        linkId: 'av-link',
        slotId: null,
        source: { revisionId: videoRevisionId },
        sourceIn: 0,
        sourceOut: 1,
        speed: 1,
        videoFadeIn: 0,
        videoFadeOut: 0
      },
      {
        id: 'camera-audio',
        kind: 'audio',
        trackId: 'track-a1',
        timelineStart: 0,
        linkId: 'av-link',
        slotId: null,
        source: { revisionId: videoRevisionId },
        sourceIn: 0,
        sourceOut: 1,
        speed: 1,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: false
      },
      {
        id: 'score',
        kind: 'audio',
        trackId: 'track-a1',
        timelineStart: 1,
        linkId: null,
        slotId: null,
        source: { revisionId: audioRevisionId },
        sourceIn: 0,
        sourceOut: 1,
        speed: 1,
        volume: 0.5,
        fadeIn: 0,
        fadeOut: 0,
        muted: false
      }
    ]
    exportDir = join(root, 'exports')
    mkdirSync(exportDir)
    authorizer.addRoot(exportDir)
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function perform() {
    return performPremiereExport(
      { pathAuthorizer: authorizer },
      {
        chosenDir: exportDir,
        folderName: 'My-Movie',
        doc: document,
        sourceByRevision,
        mediaByRevision,
        sequenceName: 'My Movie',
        options: { placeholders: 'block' }
      }
    )
  }

  it('copies deduplicated media and writes resolvable absolute file URLs', async () => {
    const result = await perform()
    expect(result).toMatchObject({ copiedFiles: 2, warnings: [], failures: [] })
    expect(result.folderPath).toBe(join(exportDir, 'My-Movie'))
    expect(result.xmlPath).toBe(join(result.folderPath, 'My-Movie.xml'))
    const copiedVideo = join(
      result.folderPath,
      `media/Opening-Shot-${videoRevisionId.slice(0, 8)}.mp4`
    )
    const copiedAudio = join(result.folderPath, `media/Score-${audioRevisionId.slice(0, 8)}.wav`)
    expect(readFileSync(copiedVideo)).toEqual(readFileSync(sourceByRevision.get(videoRevisionId)!))
    expect(readFileSync(copiedAudio)).toEqual(readFileSync(sourceByRevision.get(audioRevisionId)!))
    expect(readdirSync(join(result.folderPath, 'media'))).toHaveLength(2)

    const xml = readFileSync(result.xmlPath, 'utf8')
    const urls = [...xml.matchAll(/<pathurl>([^<]+)<\/pathurl>/g)].map((match) => match[1]!)
    expect(urls).toHaveLength(2)
    for (const url of urls) {
      const path = decodeURI(url.replace('file://localhost', ''))
      expect(existsSync(path), `${basename(path)} should exist`).toBe(true)
    }
  })

  it('uses deterministic folder suffixes without overwriting', async () => {
    const first = await perform()
    const second = await perform()
    expect(first.folderPath).toBe(join(exportDir, 'My-Movie'))
    expect(second.folderPath).toBe(join(exportDir, 'My-Movie-2'))
    expect(second.xmlPath).toBe(join(second.folderPath, 'My-Movie-2.xml'))
  })

  it('continues after one copy fails and still writes the XML and other media', async () => {
    rmSync(sourceByRevision.get(videoRevisionId)!)
    const result = await perform()
    expect(result.copiedFiles).toBe(1)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toMatchObject({
      revisionId: videoRevisionId,
      targetRelativePath: `media/Opening-Shot-${videoRevisionId.slice(0, 8)}.mp4`
    })
    expect(existsSync(result.xmlPath)).toBe(true)
    expect(
      existsSync(join(result.folderPath, `media/Score-${audioRevisionId.slice(0, 8)}.wav`))
    ).toBe(true)
  })
})
