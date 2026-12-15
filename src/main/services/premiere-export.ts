import { dialog } from 'electron'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import type { EditorDocument } from '@shared/editor/document'
import { isMediaClip } from '@shared/editor/document'
import { buildMediaCopyPlan, sanitizeFileStem } from '@shared/interchange/copy-plan'
import {
  analyzeFcp7ExportSupport,
  buildFcp7Xml,
  type Fcp7MediaInfo
} from '@shared/interchange/fcp7'
import { MediaRepository } from '../repositories/media'
import type { AppServices } from './bootstrap'

export interface PremiereExportResult {
  folderPath: string
  xmlPath: string
  copiedFiles: number
  warnings: string[]
  failures: Array<{ revisionId: string; targetRelativePath: string; error: string }>
}

type PathAuthorizerDependency = {
  assertAuthorized(path: string): string
}

type PremiereExportServices = Pick<
  AppServices,
  'media' | 'pathAuthorizer' | 'projects' | 'projectSession'
>

type PremiereExportResponse = Omit<PremiereExportResult, 'folderPath' | 'xmlPath'> & {
  folderPath: string | null
  xmlPath: string | null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function exportPremiereXml(
  services: PremiereExportServices,
  input: {
    projectId: string
    documentJson: EditorDocument
    sequenceName?: string
    options: { placeholders: 'block' | 'skip' }
  }
): Promise<PremiereExportResponse> {
  const { projectId, documentJson: document, sequenceName, options } = input
  if (document.projectId !== projectId) {
    throw new AppError(
      'INVALID_INPUT',
      `Editor document project ${document.projectId} does not match requested project ${projectId}`
    )
  }

  const analysis = analyzeFcp7ExportSupport(document)
  const blockingIssues = analysis.issues.filter(
    (issue) => options.placeholders === 'block' || !issue.reason.startsWith('Placeholder clips')
  )
  if (blockingIssues.length > 0) {
    throw new AppError(
      'INVALID_INPUT',
      `Premiere export is blocked: ${blockingIssues
        .map((issue) =>
          issue.clipIds.length > 0 ? `${issue.reason}: ${issue.clipIds.join(', ')}` : issue.reason
        )
        .join('; ')}`
    )
  }

  const project = services.projects.list().find(({ id }) => id === projectId)
  if (!project) {
    throw new AppError('NOT_FOUND', `Project ${projectId} is not in the project index`)
  }
  const resolvedSequenceName = sequenceName?.trim() || project.name
  const { db } = services.projectSession.getOpenProjectContext(projectId)
  const mediaRepository = new MediaRepository(db)
  const clipsByRevision = new Map<string, string[]>()
  for (const clip of document.timeline.clips.filter(isMediaClip)) {
    const ids = clipsByRevision.get(clip.source.revisionId) ?? []
    ids.push(clip.id)
    clipsByRevision.set(clip.source.revisionId, ids)
  }
  const sourceByRevision = new Map<string, string>()
  const mediaByRevision = new Map<string, Fcp7MediaInfo>()

  // Resolve every media reference before showing the folder dialog. A cancel must be a clean no-op.
  for (const [revisionId, clipIds] of clipsByRevision) {
    try {
      const revision = mediaRepository.getRevision(revisionId)
      const asset = revision ? mediaRepository.getAsset(revision.assetId) : undefined
      if (!revision || !asset || asset.projectId !== projectId) {
        throw new Error('metadata was not found')
      }
      const source = services.media.getRevisionFile(projectId, revisionId)
      sourceByRevision.set(revisionId, source.absolutePath)
      mediaByRevision.set(revisionId, {
        revisionId,
        displayName: asset.displayName,
        kind: asset.kind,
        ...(revision.durationSeconds === undefined
          ? {}
          : { durationSeconds: revision.durationSeconds }),
        ...(revision.fps === undefined ? {} : { fps: revision.fps }),
        ...(revision.hasAudio === undefined ? {} : { hasAudio: revision.hasAudio }),
        ...(revision.width === undefined ? {} : { width: revision.width }),
        ...(revision.height === undefined ? {} : { height: revision.height })
      })
    } catch (error) {
      throw new AppError(
        'NOT_FOUND',
        `Media revision ${revisionId} used by clips ${clipIds.join(', ')} is unavailable: ${errorMessage(error)}`
      )
    }
  }

  const result = await dialog.showOpenDialog({
    title: 'Choose a folder for Premiere Pro export',
    properties: ['openDirectory', 'createDirectory']
  })
  const chosenDir = result.canceled ? undefined : result.filePaths[0]
  if (!chosenDir) {
    return { folderPath: null, xmlPath: null, copiedFiles: 0, warnings: [], failures: [] }
  }
  services.pathAuthorizer.addRoot(chosenDir)
  return performPremiereExport(
    { pathAuthorizer: services.pathAuthorizer },
    {
      chosenDir,
      folderName: sanitizeFileStem(resolvedSequenceName),
      doc: document,
      sourceByRevision,
      mediaByRevision,
      sequenceName: resolvedSequenceName,
      options
    }
  )
}

async function createUniqueExportFolder(
  pathAuthorizer: PathAuthorizerDependency,
  chosenDir: string,
  folderName: string
): Promise<{ folderPath: string; finalName: string }> {
  for (let suffix = 1; ; suffix += 1) {
    // Never overwrite an earlier export; choose the first available deterministic suffix.
    const finalName = suffix === 1 ? folderName : `${folderName}-${suffix}`
    const folderPath = pathAuthorizer.assertAuthorized(join(chosenDir, finalName))
    try {
      await mkdir(folderPath)
      return { folderPath, finalName }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/** Performs the filesystem work after a directory dialog has been accepted. */
export async function performPremiereExport(
  deps: { pathAuthorizer: PathAuthorizerDependency },
  input: {
    chosenDir: string
    folderName: string
    doc: EditorDocument
    sourceByRevision: Map<string, string>
    mediaByRevision: Map<string, Fcp7MediaInfo>
    sequenceName: string
    options: { placeholders: 'block' | 'skip' }
  }
): Promise<PremiereExportResult> {
  if (input.options.placeholders === 'block') {
    const placeholderIssue = analyzeFcp7ExportSupport(input.doc).issues.find((issue) =>
      issue.reason.startsWith('Placeholder clips')
    )
    if (placeholderIssue) {
      throw new Error(
        `Premiere export is blocked: ${placeholderIssue.reason}: ${placeholderIssue.clipIds.join(', ')}`
      )
    }
  }
  const chosenDir = deps.pathAuthorizer.assertAuthorized(input.chosenDir)
  const { folderPath, finalName } = await createUniqueExportFolder(
    deps.pathAuthorizer,
    chosenDir,
    input.folderName
  )
  const mediaDir = deps.pathAuthorizer.assertAuthorized(join(folderPath, 'media'))
  await mkdir(mediaDir)

  const revisionIds = [
    ...new Set(input.doc.timeline.clips.filter(isMediaClip).map((clip) => clip.source.revisionId))
  ]
  const plan = buildMediaCopyPlan(
    revisionIds.map((revisionId) => {
      const sourcePath = input.sourceByRevision.get(revisionId)
      const info = input.mediaByRevision.get(revisionId)
      if (!sourcePath) throw new Error(`Missing source path for revision ${revisionId}`)
      if (!info) throw new Error(`Missing media metadata for revision ${revisionId}`)
      return {
        revisionId,
        displayName: info.displayName,
        extension: extname(sourcePath).replace(/^\./, '')
      }
    })
  )

  const filePathByRevision = new Map<string, string>()
  const failures: PremiereExportResult['failures'] = []
  let copiedFiles = 0
  for (const entry of plan) {
    const sourcePath = input.sourceByRevision.get(entry.revisionId)!
    const targetPath = deps.pathAuthorizer.assertAuthorized(
      join(folderPath, entry.targetRelativePath)
    )
    filePathByRevision.set(entry.revisionId, targetPath)
    try {
      await copyFile(sourcePath, targetPath)
      copiedFiles += 1
    } catch (error) {
      // Keep the XML and successfully copied media when an individual copy fails.
      failures.push({
        revisionId: entry.revisionId,
        targetRelativePath: entry.targetRelativePath,
        error: errorMessage(error)
      })
    }
  }

  const { xml, warnings } = buildFcp7Xml(input.doc, {
    sequenceName: input.sequenceName,
    mediaByRevision: input.mediaByRevision,
    filePathByRevision,
    options: input.options
  })
  const xmlPath = deps.pathAuthorizer.assertAuthorized(join(folderPath, `${finalName}.xml`))
  await writeFile(xmlPath, xml, 'utf8')

  return { folderPath, xmlPath, copiedFiles, warnings, failures }
}
