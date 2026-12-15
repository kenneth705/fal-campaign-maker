import { app, dialog, shell, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import {
  DEFAULT_SCREENWRITING_GUIDANCE,
  SCREENWRITING_GUIDANCE_SETTING
} from '@shared/domain/storyboard'
import type { GenerationJobState } from '@shared/domain/jobs'
import type { AppServices } from '../services/bootstrap'
import { ExportFileWriter } from '../export/file-writer'
import { RenderPipeService } from '../export/render-pipe'
import { runFfmpeg } from '../media/ffmpeg'
import { exportPremiereXml as exportPremiereXmlService } from '../services/premiere-export'
import { isAllowedExternalUrl } from './external-links'
import type { IpcHandlers } from './register'

export interface ExportSessionServices {
  exportFileWriter: ExportFileWriter
  renderPipe: RenderPipeService
}

export function createExportSessionServices(): ExportSessionServices {
  return {
    exportFileWriter: new ExportFileWriter(),
    renderPipe: new RenderPipeService()
  }
}

export function disposeExportSessions(
  exportSessions: ExportSessionServices,
  logger: Pick<AppServices['logger'], 'error'>,
  reason: string
): void {
  void Promise.all([
    exportSessions.renderPipe.disposeAll(),
    exportSessions.exportFileWriter.disposeAll()
  ]).catch((error) => {
    logger.error('Failed to dispose export sessions', {
      reason,
      cause: error instanceof Error ? error.message : String(error)
    })
  })
}

/** The app has one renderer window; any loss of it invalidates every export session. */
export function attachExportSessionCleanup(
  webContents: WebContents,
  exportSessions: ExportSessionServices,
  logger: Pick<AppServices['logger'], 'error'>
): void {
  webContents.on('render-process-gone', (_event, details) => {
    disposeExportSessions(exportSessions, logger, `render-process-gone:${details.reason}`)
  })
  webContents.once('destroyed', () => {
    disposeExportSessions(exportSessions, logger, 'webContents-destroyed')
  })
}

function projectContainedPath(services: AppServices, projectId: string, inputPath: string): string {
  const { projectPath } = services.projectSession.getOpenProjectContext(projectId)
  const absolutePath = resolve(inputPath)
  const relativePath = relative(projectPath, absolutePath)
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new AppError('UNAUTHORIZED_PATH', 'Path is outside the open project')
  }
  return services.pathAuthorizer.assertAuthorized(absolutePath)
}

function mimeTypeForPath(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase()
  return extension === 'srt'
    ? 'application/x-subrip'
    : extension === 'xml' || extension === 'fcpxml'
      ? 'application/xml'
      : extension === 'json'
        ? 'application/json'
        : extension === 'png'
          ? 'image/png'
          : extension === 'jpg' || extension === 'jpeg'
            ? 'image/jpeg'
            : 'application/octet-stream'
}

/** Shared body of uploadClipVideoTake / uploadClipVideoTakePath: import the
 *  file into Media (the normal library ingest — probe, thumbnail, revision),
 *  then attach the new revision as the slot's ACTIVE take. A non-video pick
 *  throws AFTER the import on purpose — the asset stays in Library → Media
 *  (non-destructive), and the message says so. */
async function importVideoTake(
  services: AppServices,
  projectId: string,
  clipSlotId: string,
  sourcePath: string
): Promise<{
  takeId: string
  assetId: string
  revisionId: string
  durationSeconds?: number
}> {
  const [item] = await services.media.importFiles(projectId, [sourcePath])
  if (!item?.ok || !item.asset) {
    // ImportResult.error is already an IpcErrorShape — rethrow it as-is.
    throw new AppError(
      item?.error?.code ?? 'INTERNAL',
      item?.error?.message ?? 'Media import failed',
      item?.error?.details
    )
  }
  const take = services.projectSession.attachVideoTake(
    projectId,
    clipSlotId,
    item.asset.activeRevisionId
  )
  return {
    takeId: take.id,
    assetId: item.asset.id,
    revisionId: take.assetRevisionId,
    ...(take.durationSeconds === undefined ? {} : { durationSeconds: take.durationSeconds })
  }
}

export function createIpcHandlers(
  services: AppServices,
  exportSessions: ExportSessionServices = createExportSessionServices()
): IpcHandlers {
  const { exportFileWriter, renderPipe } = exportSessions
  // No orphaned ffmpeg (or half-written temps) past app shutdown.
  app.once('will-quit', () => {
    disposeExportSessions(exportSessions, services.logger, 'app-will-quit')
  })
  let transition: Promise<unknown> = Promise.resolve()
  const serializeTransition = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = transition.then(fn, fn)
    transition = next.catch(() => undefined)
    return next
  }
  const openProjectTransition = (projectId: string) =>
    serializeTransition(async () => {
      const previousId = services.projectSession.openProjectId()
      if (previousId === projectId) {
        return {
          project: services.projects.open(projectId),
          snapshot: services.projectSession.getSnapshot(projectId)
        }
      }
      if (previousId) {
        await services.work.suspendAndDrain(previousId)
        await services.characterSheet.drainProject(previousId)
        await services.generation.suspendAndDrain(previousId)
        await services.work.drainProject(previousId)
      }
      try {
        const project = services.projects.open(projectId)
        const snapshot = services.projectSession.open(projectId)
        services.operations.recover(projectId)
        services.clipQc.recoverProject(projectId)
        services.cropUpscale.recover(projectId)
        await services.generation.recover(projectId)
        services.generation.resume(projectId)
        services.work.resume(projectId)
        services.storyboard.recoverProject(projectId)
        services.audioDisassembly.recoverProject(projectId)
        services.audioRedub.recoverProject(projectId)
        services.audioDenoise.recoverProject(projectId)
        return { project, snapshot }
      } catch (error) {
        if (previousId && services.projectSession.openProjectId() === previousId) {
          services.generation.resume(previousId)
          services.work.resume(previousId)
        }
        throw error
      }
    })
  // Optional: IPC tests build handlers over partial service doubles.
  services.campaigns?.setProjectOpener(async (projectId) => {
    await openProjectTransition(projectId)
  })

  return {
    // --- Campaign Maker -------------------------------------------------------
    campaignList: () => ({ campaigns: services.campaigns.list() }),
    campaignCreate: (input) => services.campaigns.create(input),
    campaignOpen: ({ projectId }) => services.campaigns.open(projectId),
    campaignState: ({ projectId }) => services.campaigns.state(projectId),
    campaignGetDocument: ({ projectId, documentId, revision }) => {
      const { store } = services.campaigns.context(projectId)
      const found = revision === undefined ? store.getDocument(documentId) : store.getDocumentRevision(documentId, revision)
      return { doc: found.doc, revision: found.revision, contentHash: found.contentHash }
    },
    campaignSendMessage: ({ projectId, text, selection, attachments }) =>
      services.campaigns.sendMessage(projectId, text, selection, attachments),
    campaignQcSubmit: async ({ projectId, documentId, revision, images }) => {
      const result = await services.campaigns.runQc(projectId, { documentId, revision, images })
      return { status: result.status, verdict: result.check?.verdict ?? null }
    },
    campaignUpdateBrief: ({ projectId, brief, expectedRevision }) =>
      services.campaigns.updateBrief(projectId, brief, expectedRevision),
    campaignEditConcept: ({ projectId, conceptId, patch }) => services.campaigns.editConcept(projectId, conceptId, patch),
    campaignProposeConcepts: ({ projectId, count }) => services.campaigns.proposeConcepts(projectId, count),
    campaignSelectConcept: ({ projectId, conceptId }) => services.campaigns.selectConcept(projectId, conceptId),
    campaignProduceMasters: ({ projectId, conceptId, again }) => services.campaigns.produceMasters(projectId, conceptId, again),
    campaignApprove: ({ projectId, ...input }) => services.campaigns.approve(projectId, input),
    campaignBuildDeliverables: ({ projectId, ...input }) => services.campaigns.buildDeliverables(projectId, input),
    campaignRefreshStale: ({ projectId, deliverableIds }) => services.campaigns.refreshStale(projectId, deliverableIds),
    campaignApplyEdit: ({ projectId, ...input }) => services.campaigns.applyEdit(projectId, input),
    campaignApplyDesignOps: async ({ projectId, ...input }) => {
      // Video assets on overlay layers become transparent video layers (keyed / alpha WebM) first.
      const prepared = await services.campaigns.prepareDesignOps(projectId, input.documentId, input.ops)
      const state = services.campaigns.applyDesignOps(projectId, { ...input, ops: prepared.ops })
      if (prepared.note) services.campaigns.notifyUser(projectId, prepared.note)
      return state
    },
    campaignUndo: ({ projectId, changeSetId }) => services.campaigns.undo(projectId, changeSetId),
    campaignImportAssets: async ({ projectId, role, scope, paths }) => {
      if (paths?.length) {
        // Canonicalize first: an authorized-looking symlink must not smuggle
        // files from outside the authorized roots (e.g. credential files).
        const authorized = paths.map((path) => services.pathAuthorizer.assertAuthorized(realpathSync(path)))
        if (role === 'brief') await services.campaigns.importPaths(projectId, authorized)
        else await services.campaigns.importAssets(projectId, role, scope, authorized)
        return services.campaigns.state(projectId)
      }
      const filters: Record<string, Array<{ name: string; extensions: string[] }>> = {
        logo: [{ name: 'Logo (PNG with transparency, plus the SVG original)', extensions: ['png', 'svg', 'webp'] }],
        product: [{ name: 'Product art', extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg', 'psd'] }],
        background: [{ name: 'Images or video', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mov'] }],
        footage: [{ name: 'Footage clips (gameplay, b-roll, demos)', extensions: ['mp4', 'mov', 'webm'] }],
        character: [{ name: 'Character art (PNG with transparency) or a talking clip (transparent WebM, or green-screen MP4/MOV)', extensions: ['png', 'webp', 'webm', 'mp4', 'mov'] }],
        ornament: [{ name: 'Artwork', extensions: ['png', 'webp', 'svg'] }],
        audio: [{ name: 'Audio', extensions: ['wav', 'mp3', 'm4a'] }],
        reference: [{ name: 'References', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mov', 'webm', 'pdf'] }],
        font: [{ name: 'Fonts', extensions: ['ttf', 'otf'] }],
        guide: [{ name: 'Brand guide', extensions: ['pdf'] }],
        brief: [{ name: 'Brief', extensions: ['txt', 'md', 'pdf'] }]
      }
      const result = await dialog.showOpenDialog({
        title: `Import ${role}`,
        properties: ['openFile', 'multiSelections'],
        filters: filters[role] ?? []
      })
      if (!result.canceled && result.filePaths.length) {
        result.filePaths = result.filePaths.map((path) => realpathSync(path))
        for (const path of result.filePaths) services.pathAuthorizer.addRoot(dirname(path))
        if (role === 'brief') await services.campaigns.importPaths(projectId, result.filePaths)
        else {
          await services.campaigns.importAssets(projectId, role, scope, result.filePaths)
        }
      }
      return services.campaigns.state(projectId)
    },
    campaignImportPaths: async ({ projectId, paths }) => {
      let authorized: string[]
      if (paths !== undefined) {
        authorized = paths.map((path) => services.pathAuthorizer.assertAuthorized(realpathSync(path)))
      } else {
        const result = await dialog.showOpenDialog({
          title: 'Add files or folders',
          properties: ['openFile', 'openDirectory', 'multiSelections']
        })
        if (result.canceled || !result.filePaths.length) return services.campaigns.state(projectId)
        authorized = result.filePaths.map((selected) => realpathSync(selected))
        for (const path of authorized) services.pathAuthorizer.addRoot(statSync(path).isDirectory() ? path : dirname(path))
      }
      await services.campaigns.importPaths(projectId, authorized)
      return services.campaigns.state(projectId)
    },
    campaignRemoveAssets: ({ projectId, items }) => services.campaigns.removeAssets(projectId, items),
    campaignSetAssetRole: ({ projectId, assetId, role }) => services.campaigns.setAssetRole(projectId, assetId, role),
    campaignCancelJob: ({ projectId, jobId }) => services.campaigns.cancelJob(projectId, jobId),
    campaignRetryJob: ({ projectId, jobId }) => services.campaigns.retryJob(projectId, jobId),
    campaignExportBegin: ({ projectId, deliverableIds, prefer }) =>
      services.campaignExports.begin(projectId, deliverableIds, prefer),
    campaignExportWriteFile: async ({ exportId, relPath, bytes }) => {
      // (projectId in the input keeps this call inside project work tracking.)
      const record = await services.campaignExports.writeFile(exportId, relPath, bytes)
      return { sha256: record.sha256, bytes: record.bytes }
    },
    campaignExportWritePsd: async ({ exportId, relPath, psd }) => {
      const record = await services.campaignExports.writePsd(exportId, relPath, psd)
      return { sha256: record.sha256, bytes: record.bytes, warnings: record.warnings }
    },
    campaignExportFinish: ({ exportId, aeComps, notes, cancelled }) =>
      cancelled
        ? services.campaignExports.abort(exportId, 'Cancelled by the user').then(() => {
            throw new AppError('CONFLICT', 'Export cancelled')
          })
        : services.campaignExports.finish(exportId, aeComps, notes),
    campaignExportAbort: async ({ exportId, reason }) => {
      await services.campaignExports.abort(exportId, reason)
      return {}
    },
    campaignExportDesignItem: ({ exportId, deliverableId }) =>
      services.designExports.exportItem(exportId, deliverableId),
    campaignDesignThumbnail: ({ projectId, documentId, revision, family, maxEdge }) =>
      services.designThumbnails.get({ projectId, documentId, revision, maxEdge, ...(family ? { family } : {}) }),
    campaignRevealExport: ({ path }) => {
      const root = resolve(services.workspace.root)
      const target = resolve(path)
      if (!target.startsWith(root + sep)) throw new AppError('INVALID_INPUT', 'Export path is outside the workspace')
      shell.showItemInFolder(target)
      return {}
    },

    resolveCloseRequest: ({ requestId, saved }) => {
      services.closeRequests.resolve(requestId, saved)
      return {}
    },
    listProductionOperations: ({ projectId }) => ({
      operations: services.operations.list(projectId)
    }),
    getSpeechPreferences: ({ projectId }) => ({
      preferences: services.voiceover.getSpeechPreferences(projectId)
    }),
    setSpeechPreferences: ({ projectId, patch }) => ({
      preferences: services.voiceover.setSpeechPreferences(projectId, patch)
    }),
    getProductionBudget: ({ campaignId }) => ({ budget: services.budget.getSnapshot(campaignId) }),
    configureProductionBudget: (input) => ({ budget: services.budget.configure(input) }),
    reconcileProductionBudget: async ({ campaignId }) => {
      await services.budgetPricing.reconcile(services.budget, campaignId)
      return { budget: services.budget.getSnapshot(campaignId) }
    },
    runClipQc: ({ projectId, ...input }) => services.clipQc.runManual(projectId, input),
    listClipQcResults: ({ projectId, ...input }) => ({
      results: services.clipQc.listResults(projectId, input)
    }),
    getClipQcPreferences: ({ projectId }) => ({
      preferences: services.clipQc.getPreferences(projectId)
    }),
    setClipQcPreferences: ({ projectId, preferences }) => ({
      preferences: services.clipQc.setPreferences(projectId, preferences)
    }),
    reviewSceneQuality: ({ projectId, sceneIds }) =>
      services.sceneQuality.sweep(projectId, sceneIds),
    compareVisualIdentity: ({ projectId, ...input }) =>
      services.visualIdentity.compare(projectId, input),
    listVisualIdentityReviews: ({ projectId }) => ({
      reviews: services.visualIdentity.list(projectId)
    }),
    getVisualIdentityModelInfo: () => services.visualIdentity.modelInfo(),
    applyVoiceCasting: (input) => services.voiceCasting.applyCasting(input),
    prepareVoicePresetJob: ({ projectId, voiceId, familyId, presetVoice, sampleText }) => ({
      request: services.voices.preparePresetJob(
        projectId,
        voiceId,
        familyId,
        presetVoice,
        sampleText
      )
    }),
    upscaleSceneCrop: ({ projectId, ...input }) => services.cropUpscale.upscale(projectId, input),
    getAppInfo: () => ({
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform as 'darwin' | 'win32' | 'linux'
    }),

    getFalKeyStatus: () => ({ source: services.credentials.getFalKey().source }),

    setFalKey: ({ value }) => {
      services.credentials.setFalKey(value)
      return {}
    },

    deleteFalKey: () => {
      services.credentials.deleteFalKey()
      return {}
    },

    testFalKey: () => services.credentials.testFalKey(),

    getWorkspaceInfo: () => ({
      root: services.workspace.root,
      isOverride: Boolean(services.settings.get<string>('workspace_root_override')?.trim())
    }),

    chooseWorkspaceRoot: async () => {
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory']
      })
      const root = result.canceled ? undefined : result.filePaths[0]
      if (!root) return { root: null }

      // Applies to new projects immediately; the app database stays put and all
      // workspace paths are fully re-resolved on restart.
      services.settings.set('workspace_root_override', root)
      services.pathAuthorizer.addRoot(root)
      return { root }
    },

    revealWorkspace: () => {
      shell.showItemInFolder(services.workspace.root)
      return {}
    },

    listProjects: () => ({ projects: services.projects.list() }),

    createProject: ({ name }) => ({ project: services.projects.create(name) }),

    openProject: ({ projectId }) => openProjectTransition(projectId),

    getProjectSnapshot: ({ projectId }) => ({
      snapshot: services.projectSession.getSnapshot(projectId)
    }),

    projectCommand: ({ projectId, command }) => ({
      snapshot: services.projectSession.execute(projectId, command)
    }),

    projectCommandBatch: ({ projectId, commands }) => ({
      snapshot: services.projectSession.executeBatch(projectId, commands)
    }),

    getStoryboard: ({ projectId }) => ({ draft: services.storyboard.getDraft(projectId) }),

    startStoryboardBreakdown: ({
      projectId,
      story,
      modelId,
      planningSessionId,
      imageFamilyId,
      videoFamilyId,
      targetFilmDurationSeconds
    }) =>
      services.storyboard.startBreakdown(projectId, story, modelId, {
        ...(planningSessionId ? { planningSessionId } : {}),
        ...(imageFamilyId ? { imageFamilyId } : {}),
        ...(videoFamilyId ? { videoFamilyId } : {}),
        ...(targetFilmDurationSeconds ? { targetFilmDurationSeconds } : {})
      }),

    getStoryboardPlanning: ({ projectId }) => ({
      session: services.storyboard.getPlanning(projectId)
    }),

    startStoryboardPlanning: async ({
      projectId,
      story,
      modelId,
      videoFamilyId,
      imageFamilyId
    }) => ({
      session: await services.storyboard.startPlanning(projectId, story, modelId, {
        ...(videoFamilyId ? { videoFamilyId } : {}),
        ...(imageFamilyId ? { imageFamilyId } : {})
      })
    }),

    sendStoryboardPlanningMessage: async ({ projectId, sessionId, message }) => ({
      session: await services.storyboard.sendPlanningMessage(projectId, sessionId, message)
    }),

    discardStoryboardPlanning: ({ projectId, sessionId }) => {
      services.storyboard.discardPlanning(projectId, sessionId)
      return {}
    },

    getOnboarding: ({ projectId }) => ({ session: services.onboarding.get(projectId) }),

    startOnboarding: async ({ projectId, story, modelId }) => ({
      session: await services.onboarding.start(projectId, {
        story,
        ...(modelId !== undefined ? { modelId } : {})
      })
    }),

    sendOnboardingMessage: async ({ projectId, sessionId, message }) => ({
      session: await services.onboarding.sendMessage(projectId, sessionId, message)
    }),

    finishOnboardingInterview: async ({ projectId, sessionId }) => ({
      session: await services.onboarding.finishInterview(projectId, sessionId)
    }),

    completeOnboarding: async ({ projectId, sessionId, videoFamilyId }) =>
      services.onboarding.completeOnboarding(projectId, sessionId, {
        ...(videoFamilyId !== undefined ? { videoFamilyId } : {})
      }),

    consumeOnboardingAutoVoiceover: ({ projectId, acknowledge }) =>
      services.onboarding.consumeAutoVoiceover(projectId, acknowledge),

    applyOnboardingFilmBible: async ({ projectId, sessionId, overwriteStyle }) => ({
      session: await services.onboarding.applyFilmBible(projectId, sessionId, {
        overwriteStyle
      })
    }),

    proposeOnboardingEntities: async ({ projectId, sessionId, kind }) => ({
      session: await services.onboarding.proposeEntities(projectId, sessionId, kind)
    }),

    approveOnboardingProposal: ({ projectId, sessionId, kind, key }) => ({
      session: services.onboarding.approveProposal(projectId, sessionId, kind, key)
    }),

    generateOnboardingSheet: ({
      projectId,
      sessionId,
      kind,
      key,
      critique,
      mode,
      sourceRevisionId
    }) => ({
      session: services.onboarding.generateSheet(projectId, sessionId, kind, key, {
        ...(critique !== undefined ? { critique } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(sourceRevisionId !== undefined ? { sourceRevisionId } : {})
      })
    }),

    reviewOnboardingSheet: async ({
      projectId,
      sessionId,
      kind,
      key,
      verdict,
      autoBuildSheet,
      revisionId,
      sourceRevisionId,
      critique,
      mode
    }) => ({
      session: await services.onboarding.reviewSheet(projectId, sessionId, kind, key, {
        verdict,
        ...(revisionId !== undefined ? { revisionId } : {}),
        ...(autoBuildSheet !== undefined ? { autoBuildSheet } : {}),
        ...(critique !== undefined ? { critique } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(sourceRevisionId !== undefined ? { sourceRevisionId } : {})
      })
    }),

    addOnboardingLocationCoverage: ({ projectId, sessionId, key, labels }) => ({
      session: services.onboarding.addLocationCoverage(projectId, sessionId, key, labels)
    }),

    generateOnboardingCoverage: async ({ projectId, sessionId, key, viewLabel }) => ({
      session: await services.onboarding.generateCoverage(projectId, sessionId, key, viewLabel)
    }),

    reviewOnboardingCoverage: ({ projectId, sessionId, key, viewLabel, verdict, revisionId }) => ({
      session: services.onboarding.reviewCoverage(projectId, sessionId, key, viewLabel, {
        revisionId,
        verdict
      })
    }),

    onboardingCommand: ({ projectId, sessionId, command }) => ({
      session: services.onboarding.command(projectId, sessionId, command)
    }),

    judgeOnboardingImage: async ({ projectId, sessionId, kind, key, revisionId }) => ({
      session: await services.onboarding.judgeImage(projectId, sessionId, kind, key, revisionId)
    }),

    discardOnboarding: ({ projectId, sessionId }) => {
      services.onboarding.discard(projectId, sessionId)
      return { ok: true }
    },

    enhanceVideoPrompt: ({ projectId, text, videoFamilyId }) =>
      services.storyboard.enhanceVideoPrompt(projectId, text, videoFamilyId),

    reviseStoryboard: ({ projectId, draftId, feedback, actId }) =>
      services.storyboard.revise(projectId, draftId, feedback, actId),

    expandStoryboardTowardTarget: ({ projectId, targetFilmDurationSeconds, actId }) =>
      services.storyboard.expandBreakdownTowardTarget(projectId, targetFilmDurationSeconds, actId),

    storyboardCommand: ({ projectId, command }) => ({
      draft: services.storyboard.storyboardCommand(projectId, command)
    }),

    confirmStoryboardClipMedia: ({ projectId, clipId, media }) => ({
      draft: services.storyboard.confirmClipMedia(projectId, clipId, media)
    }),

    insertStoryboardTransition: (input) =>
      services.storyboard.insertTransition(input.projectId, input),

    updateStoryboardTransition: (input) =>
      services.storyboard.updateTransition(input.projectId, input),

    refreshStoryboardTransitionFrames: ({ projectId, clipId }) =>
      services.storyboard.refreshTransitionFrames(projectId, clipId),

    listTransitionVideoFamilies: () => ({
      families: services.catalog.listTransitionVideoFamilies()
    }),

    generateStoryboardImages: ({ projectId, clipIds, familyId }) => ({
      jobs: services.storyboard.generateImages(projectId, clipIds, familyId)
    }),

    editStoryboardClipImage: ({ projectId, clipId, instruction, familyId }) => ({
      job: services.storyboard.editClipImage(projectId, clipId, instruction, familyId)
    }),

    getSceneCard: ({ projectId, sceneId }) => ({
      card: services.storyboard.getSceneCard(projectId, sceneId)
    }),

    planSceneCoverage: ({ projectId, sceneId, modelId }) =>
      services.storyboard.planSceneCoverage(projectId, sceneId, modelId),

    refreshSceneCoverage: ({ projectId, sceneId, feedback }) =>
      services.storyboard.refreshSceneCoverage(projectId, sceneId, feedback),

    sceneCardCommand: ({ projectId, command }) => ({
      card: services.storyboard.sceneCardCommand(projectId, command)
    }),

    generateSetupStill: ({ projectId, setupId, feedback }) => ({
      job: services.storyboard.generateSetupStill(projectId, setupId, feedback)
    }),

    cropSetupStill: async ({ projectId, setupId, rect }) => ({
      setup: await services.storyboard.cropSetupStill(projectId, setupId, rect)
    }),

    approveSetupStill: ({ projectId, setupId, revisionId }) => ({
      setup: services.storyboard.approveSetupStill(projectId, setupId, revisionId)
    }),

    stampSceneCoverage: ({ projectId, sceneId, setupId }) =>
      services.storyboard.stampSceneCoverage(projectId, sceneId, setupId),

    removeSceneCoverage: ({ projectId, sceneId, restorePrompts }) =>
      services.storyboard.removeSceneCoverage(projectId, sceneId, restorePrompts),

    applyStoryboard: ({ projectId, draftId, videoFamilyId }) =>
      services.storyboard.apply(projectId, draftId, videoFamilyId),

    discardStoryboard: ({ projectId, draftId }) => {
      services.storyboard.discard(projectId, draftId)
      return {}
    },

    listArchivedStoryboardDrafts: ({ projectId }) => ({
      drafts: services.storyboard.listArchived(projectId)
    }),

    restoreStoryboardDraft: ({ projectId, draftId }) => ({
      draft: services.storyboard.restore(projectId, draftId)
    }),

    storyboardRevisionPreview: ({ projectId, draftId }) => ({
      preview: services.storyboard.revisionPreview(projectId, draftId)
    }),

    startAudioDisassembly: ({ projectId, revisionId, clipSlotId, rerun }) =>
      services.audioDisassembly.start(projectId, {
        revisionId,
        ...(clipSlotId !== undefined ? { clipSlotId } : {}),
        ...(rerun !== undefined ? { rerun } : {})
      }),

    getAudioDisassembly: ({ projectId, revisionId, segmentId }) =>
      services.audioDisassembly.get(projectId, {
        ...(revisionId ? { revisionId } : {}),
        ...(segmentId ? { segmentId } : {})
      }),

    listAudioDisassemblies: ({ projectId }) => ({
      disassemblies: services.audioDisassembly.list(projectId)
    }),

    listDialogueSegmentTags: ({ projectId }) => ({
      segments: services.audioDisassembly.listSegmentTags(projectId)
    }),

    markAudioDisassemblyPlaced: ({ projectId, disassemblyId }) => {
      services.audioDisassembly.markPlaced(projectId, disassemblyId)
      return {}
    },

    startAudioRedub: ({
      projectId,
      characterId,
      engine,
      voiceRevisionId,
      elVoice,
      segmentIds,
      redo
    }) =>
      services.audioRedub.start(projectId, {
        characterId,
        engine,
        segmentIds,
        redo,
        ...(voiceRevisionId ? { voiceRevisionId } : {}),
        ...(elVoice ? { elVoice } : {})
      }),

    listAudioRedubs: ({ projectId, characterId, voiceRevisionId }) => ({
      redubs: services.audioRedub.list(projectId, {
        ...(characterId ? { characterId } : {}),
        ...(voiceRevisionId ? { voiceRevisionId } : {})
      }),
      knownResultRevisionIds: services.audioRedub.listKnownResultRevisionIds(projectId)
    }),

    markAudioRedubsPlaced: ({ projectId, redubIds }) => {
      services.audioRedub.markPlaced(projectId, redubIds)
      return {}
    },

    resetAudioRedubPlacement: ({ projectId, redubIds }) => {
      services.audioRedub.resetPlacement(projectId, redubIds)
      return {}
    },

    startAudioDenoise: ({
      projectId,
      editorDocumentId,
      timelineClipId,
      revisionId,
      sourceInSeconds,
      sourceOutSeconds
    }) =>
      services.audioDenoise.start(projectId, {
        editorDocumentId,
        timelineClipId,
        revisionId,
        sourceInSeconds,
        sourceOutSeconds
      }),

    listAudioDenoiseRuns: ({ projectId }) => ({
      runs: services.audioDenoise.list(projectId)
    }),

    markAudioDenoisePlaced: ({ projectId, runId }) => {
      services.audioDenoise.markPlaced(projectId, runId)
      return {}
    },

    listTakeIdentityScores: ({ projectId, clipSlotId }) => ({
      scores: services.identityQc.listScoresForSlot(projectId, clipSlotId)
    }),

    scoreClipTakes: ({ projectId, clipSlotId, rescore }) =>
      services.identityQc.scoreSlotTakes(projectId, clipSlotId, rescore),

    listImageJudgements: ({ projectId, revisionIds }) => ({
      judgements: services.imageJudge.listJudgements(projectId, revisionIds)
    }),

    reviewCharacterSheet: ({ projectId, ...input }) =>
      services.characterSheet.reviewSheet(projectId, input),

    listMissingCharacterSheets: ({ projectId }) =>
      services.characterSheet.listMissingSheets(projectId),

    buildCharacterSheet: (input) =>
      services.characterSheet.buildSheet(input.projectId, {
        entityId: input.entityId,
        sheetType: input.sheetType,
        stylePreset: input.stylePreset,
        portraitRevisionId: input.portraitRevisionId,
        mode: input.mode
      }),

    renameProject: ({ projectId, name }) => ({
      project: services.projects.rename(projectId, name)
    }),

    duplicateProject: ({ projectId }) => ({
      project: services.projects.duplicate(projectId)
    }),

    listProjectCoverCandidates: ({ projectId }) => ({
      candidates: services.projects.listCoverCandidates(projectId)
    }),

    setProjectThumbnailFromRevision: ({ projectId, revisionId }) => ({
      project: services.projects.setThumbnailFromRevision(projectId, revisionId)
    }),

    setProjectThumbnailFromFile: async ({ projectId }) => {
      const result = await dialog.showOpenDialog({
        title: 'Choose a project thumbnail',
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
      })
      const [sourcePath] = result.filePaths
      if (result.canceled || !sourcePath) return { project: null }
      return { project: services.projects.setThumbnailFromFile(projectId, sourcePath) }
    },

    clearProjectThumbnail: ({ projectId }) => ({
      project: services.projects.clearThumbnail(projectId)
    }),

    archiveProject: ({ projectId }) => ({
      project: services.projects.archive(projectId)
    }),

    unarchiveProject: ({ projectId }) => ({
      project: services.projects.unarchive(projectId)
    }),

    exportProjectPackage: async ({ projectId, includeRenders }) => {
      const project = services.projects.list().find(({ id }) => id === projectId)
      if (!project)
        throw new AppError('NOT_FOUND', `Project ${projectId} is not in the project index`)
      const defaultName = `${project.name.replace(/[\\/:*?"<>|]/g, '-')}.falmm`
      const result = await dialog.showSaveDialog({
        title: 'Export project package',
        defaultPath: defaultName,
        filters: [{ name: 'fal Movie Maker Package', extensions: ['falmm'] }]
      })
      if (result.canceled || !result.filePath) return { path: null }
      services.pathAuthorizer.addRoot(dirname(result.filePath))
      const outputPath = services.pathAuthorizer.assertAuthorized(result.filePath)
      return {
        path: await services.packageService.exportPackage(projectId, {
          outputPath,
          includeRenders
        })
      }
    },

    importProjectPackageDialog: async () => {
      const result = await dialog.showOpenDialog({
        title: 'Import project package',
        properties: ['openFile'],
        filters: [{ name: 'fal Movie Maker Package', extensions: ['falmm'] }]
      })
      const path = result.canceled ? undefined : result.filePaths[0]
      if (!path) return { project: null }
      services.pathAuthorizer.addRoot(path)
      return { project: await services.packageService.importPackage(path) }
    },

    importProjectPackagePath: async ({ path }) => ({
      project: await services.packageService.importPackage(path)
    }),

    exportActPackage: async ({ projectId, storyboardActId, outputPath: explicitPath }) => {
      let selectedPath: string
      if (explicitPath !== null) {
        // Explicit-path contract (exportFileOpen): skips the dialog but must
        // already be authorized.
        selectedPath = services.pathAuthorizer.assertAuthorized(explicitPath)
      } else {
        const result = await dialog.showSaveDialog({
          title: 'Export act package',
          defaultPath: 'Act.falmmact',
          filters: [{ name: 'fal Movie Maker Act', extensions: ['falmmact'] }]
        })
        if (result.canceled || !result.filePath) return { path: null, title: null }
        services.pathAuthorizer.addRoot(dirname(result.filePath))
        selectedPath = services.pathAuthorizer.assertAuthorized(result.filePath)
      }
      const exported = await services.contentPackages.exportAct(
        projectId,
        storyboardActId,
        selectedPath
      )
      return { path: exported.path, title: exported.title }
    },

    exportLibraryPackage: async ({ projectId, outputPath: explicitPath }) => {
      let selectedPath: string
      if (explicitPath !== null) {
        selectedPath = services.pathAuthorizer.assertAuthorized(explicitPath)
      } else {
        const result = await dialog.showSaveDialog({
          title: 'Export library package',
          defaultPath: 'Library.falmmlib',
          filters: [{ name: 'fal Movie Maker Library', extensions: ['falmmlib'] }]
        })
        if (result.canceled || !result.filePath) return { path: null }
        services.pathAuthorizer.addRoot(dirname(result.filePath))
        selectedPath = services.pathAuthorizer.assertAuthorized(result.filePath)
      }
      const exported = await services.contentPackages.exportLibrary(projectId, selectedPath)
      return { path: exported.path }
    },

    importContentPackage: async ({ projectId, inputPath: explicitPath }) => {
      let selectedPath: string
      if (explicitPath !== null) {
        selectedPath = services.pathAuthorizer.assertAuthorized(explicitPath)
      } else {
        const result = await dialog.showOpenDialog({
          title: 'Import act or library package',
          properties: ['openFile'],
          filters: [{ name: 'fal Movie Maker Packages', extensions: ['falmmact', 'falmmlib'] }]
        })
        const path = result.canceled ? undefined : result.filePaths[0]
        if (!path) return { summary: null }
        services.pathAuthorizer.addRoot(path)
        selectedPath = services.pathAuthorizer.assertAuthorized(path)
      }
      return { summary: await services.contentPackages.import(projectId, selectedPath) }
    },

    moveProjectToTrash: ({ projectId }) =>
      serializeTransition(async () => {
        if (services.projectSession.openProjectId() === projectId) {
          await services.work.suspendAndDrain(projectId)
          await services.characterSheet.drainProject(projectId)
          await services.generation.cancelAllForOpenProject(projectId)
          await services.generation.suspendAndDrain(projectId)
          await services.work.drainProject(projectId)
          services.projectSession.close()
        }
        services.projects.moveToTrash(projectId)
        return {}
      }),

    listTrash: () => ({ entries: services.projects.listTrash() }),

    restoreProject: ({ projectId }) => ({
      project: services.projects.restore(projectId)
    }),

    permanentlyDeleteProject: ({ projectId }) => {
      services.projects.permanentlyDelete(projectId)
      return {}
    },

    revealProject: ({ projectId }) => {
      shell.showItemInFolder(services.projects.getPath(projectId))
      return {}
    },

    listEditorDocuments: ({ projectId }) => ({
      documents: services.projectSession.listEditorDocuments(projectId)
    }),

    createEditorDocument: ({ projectId, name, body, scopeType }) =>
      services.projectSession.createEditorDocument(projectId, name, body, { type: scopeType }),

    renameEditorDocument: ({ projectId, documentId, name }) =>
      services.projectSession.renameEditorDocument(projectId, documentId, name),

    deleteEditorDocument: ({ projectId, documentId }) => {
      services.projectSession.deleteEditorDocument(projectId, documentId)
      return {}
    },

    getEditorDocumentById: ({ projectId, documentId }) =>
      services.projectSession.getEditorDocumentById(projectId, documentId),

    saveEditorDocumentById: ({ projectId, documentId, body, expectedRevision }) =>
      services.projectSession.saveEditorDocumentById(projectId, documentId, body, expectedRevision),

    saveEditorDocumentWithProjectCommandBatch: ({
      projectId,
      documentId,
      body,
      expectedRevision,
      commands
    }) =>
      services.projectSession.saveEditorDocumentWithProjectCommandBatch(
        projectId,
        documentId,
        body,
        expectedRevision,
        commands
      ),

    listClipTakes: ({ projectId, clipSlotId }) => ({
      takes: services.projectSession.listClipTakes(projectId, clipSlotId)
    }),

    exportFileOpen: async ({ defaultName, format, outputPath: explicitPath }) => {
      const extension = format
      let selectedPath: string
      if (explicitPath !== null) {
        // Explicit-path contract: it skips the dialog but
        // must already be authorized (workspace/project or a prior dialog).
        selectedPath = explicitPath
      } else {
        const safeName = defaultName
          .replace(/[\\/:*?"<>|]/g, '-')
          .replace(new RegExp(`\\.${extension}$`, 'i'), '')
        const result = await dialog.showSaveDialog({
          title: 'Export video',
          defaultPath: `${safeName}.${extension}`,
          filters: [
            format === 'mp4'
              ? { name: 'MP4 Video', extensions: ['mp4'] }
              : { name: 'WebM Video', extensions: ['webm'] }
          ]
        })
        if (result.canceled || !result.filePath) return { exportId: null, outputPath: null }
        selectedPath = new RegExp(`\\.${extension}$`, 'i').test(result.filePath)
          ? result.filePath
          : `${result.filePath}.${extension}`
        services.pathAuthorizer.addRoot(dirname(selectedPath))
      }
      const outputPath = services.pathAuthorizer.assertAuthorized(selectedPath)
      const { exportId } = await exportFileWriter.open(outputPath)
      return { exportId, outputPath }
    },

    exportFileWrite: async ({ exportId, position, bytes }) => {
      await exportFileWriter.write(exportId, position, bytes)
      return {}
    },

    exportFileCommit: ({ exportId }) => exportFileWriter.commit(exportId),

    exportFileAbort: ({ exportId }) => exportFileWriter.abort(exportId),

    renderPipeOpen: async ({ defaultName, outputPath: explicitPath, video }) => {
      let selectedPath: string
      if (explicitPath !== null) {
        // Same contract as exportFileOpen: an explicit path skips
        // the dialog but must already be authorized.
        selectedPath = explicitPath
      } else {
        const safeName = defaultName.replace(/[\\/:*?"<>|]/g, '-').replace(/\.mov$/i, '')
        const result = await dialog.showSaveDialog({
          title: 'Export video',
          defaultPath: `${safeName}.mov`,
          filters: [{ name: 'QuickTime Movie', extensions: ['mov'] }]
        })
        if (result.canceled || !result.filePath) return { pipeId: null, outputPath: null }
        selectedPath = /\.mov$/i.test(result.filePath) ? result.filePath : `${result.filePath}.mov`
        services.pathAuthorizer.addRoot(dirname(selectedPath))
      }
      const outputPath = services.pathAuthorizer.assertAuthorized(selectedPath)
      const { pipeId } = await renderPipe.open(outputPath, video)
      return { pipeId, outputPath }
    },

    renderPipeWriteAudio: async ({ pipeId, bytes }) => {
      await renderPipe.writeAudio(pipeId, bytes)
      return {}
    },

    renderPipeStart: async ({ pipeId }) => {
      await renderPipe.start(pipeId)
      return {}
    },

    renderPipeWriteFrame: async ({ pipeId, bytes }) => {
      await renderPipe.writeFrame(pipeId, bytes)
      return {}
    },

    renderPipeCommit: ({ pipeId }) => renderPipe.commit(pipeId),

    renderPipeAbort: async ({ pipeId }) => {
      await renderPipe.abort(pipeId)
      return {}
    },

    exportPremiereXml: (input) => exportPremiereXmlService(services, input),

    getRevisionExportPath: ({ projectId, revisionId }) => ({
      // MediaService verifies project ownership and project containment.
      absolutePath: services.media.getRevisionFile(projectId, revisionId).absolutePath
    }),

    registerDroppedPaths: ({ paths }) => {
      // This is defense in depth, not a hard renderer boundary: a compromised
      // renderer could invoke the channel directly. In the normal flow these
      // values come from Electron webUtils after an OS file drop (spec §11).
      for (const path of paths) services.pathAuthorizer.addRoot(realpathSync(path))
      return {}
    },

    importMediaPaths: async ({ projectId, paths }) => {
      const imported = await services.media.importFiles(projectId, paths)
      return {
        results: imported.map((item) => ({
          ok: item.ok,
          ...(item.asset ? { assetId: item.asset.id } : {}),
          ...(item.error ? { error: item.error } : {})
        }))
      }
    },

    importMediaDialog: async ({ projectId }) => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'Media',
            extensions: [
              'mp4',
              'mov',
              'm4v',
              'webm',
              'avi',
              'png',
              'jpg',
              'jpeg',
              'webp',
              'gif',
              'wav',
              'mp3',
              'm4a',
              'aac',
              'flac',
              'ogg'
            ]
          }
        ]
      })
      if (result.canceled) return { results: [] }
      for (const path of result.filePaths) services.pathAuthorizer.addRoot(path)
      const imported = await services.media.importFiles(projectId, result.filePaths)
      return {
        results: imported.map((item) => ({
          ok: item.ok,
          ...(item.asset ? { assetId: item.asset.id } : {}),
          ...(item.error ? { error: item.error } : {})
        }))
      }
    },

    uploadClipVideoTake: async ({ projectId, clipSlotId }) => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Videos', extensions: ['mp4', 'mov', 'm4v', 'webm', 'avi'] }]
      })
      const sourcePath = result.canceled ? undefined : result.filePaths[0]
      if (!sourcePath) return { imported: false }
      services.pathAuthorizer.addRoot(sourcePath)
      return {
        imported: true,
        ...(await importVideoTake(services, projectId, clipSlotId, sourcePath))
      }
    },

    uploadClipVideoTakePath: ({ projectId, clipSlotId, path }) =>
      importVideoTake(services, projectId, clipSlotId, path),

    listAssets: ({ projectId }) => ({ assets: services.media.listAssets(projectId) }),

    resolvePlaybackUrl: ({ projectId, revisionId }) => ({
      url: services.media.resolvePlaybackUrl(projectId, revisionId)
    }),

    readRevisionBase64: async ({ projectId, revisionId }) => {
      const file = services.media.getRevisionFile(projectId, revisionId)
      return {
        data: (await readFile(file.absolutePath)).toString('base64'),
        mimeType: file.mimeType
      }
    },

    exportRevisionDialog: async ({ projectId, revisionId, suggestedName }) => {
      const file = services.media.getRevisionFile(projectId, revisionId)
      const extension = extname(file.absolutePath).replace(/^\./, '') || 'png'
      const safeName = suggestedName
        .replace(/[\\/:*?"<>|]/g, '-')
        // display names often carry the extension already — avoid "clip.mp4.mp4"
        .replace(new RegExp(`\\.${extension}$`, 'i'), '')
      const kind = file.mimeType.startsWith('video/')
        ? 'video'
        : file.mimeType.startsWith('audio/')
          ? 'audio'
          : 'image'
      const result = await dialog.showSaveDialog({
        title: `Save ${kind}`,
        defaultPath: `${safeName}.${extension}`,
        filters: [{ name: extension.toUpperCase(), extensions: [extension] }]
      })
      if (result.canceled || !result.filePath) return { path: null }
      services.pathAuthorizer.addRoot(dirname(result.filePath))
      const outputPath = services.pathAuthorizer.assertAuthorized(result.filePath)
      await copyFile(file.absolutePath, outputPath)
      return { path: outputPath }
    },

    deleteAsset: async ({ projectId, assetId }) => {
      await services.media.permanentlyDeleteAsset(projectId, assetId)
      return {}
    },

    listAssetReferences: ({ projectId, assetId }) => ({
      references: services.media.listReferences(projectId, assetId)
    }),

    getFilmstrip: ({ projectId, revisionId }) =>
      services.media.ensureFilmstrip(projectId, revisionId),

    extractFrame: async ({ projectId, revisionId, seconds }) => {
      const { asset, revision } = await services.media.extractFrame(projectId, revisionId, seconds)
      return { assetId: asset.id, revisionId: revision.id }
    },

    renameAsset: ({ projectId, assetId, displayName }) => {
      services.media.renameAsset(projectId, assetId, displayName)
      return {}
    },

    saveTextFileDialog: async ({ title, defaultName, filters, data }) => {
      const result = await dialog.showSaveDialog({
        ...(title ? { title } : {}),
        ...(defaultName ? { defaultPath: defaultName } : {}),
        ...(filters ? { filters } : {})
      })
      if (result.canceled || !result.filePath) return { path: null }
      services.pathAuthorizer.addRoot(dirname(result.filePath))
      await writeFile(result.filePath, data, 'utf8')
      return { path: result.filePath }
    },

    writeTextFile: async ({ path, data }) => {
      const authorizedPath = services.pathAuthorizer.assertAuthorized(path)
      await writeFile(authorizedPath, data, 'utf8')
      return {}
    },

    openTextFileDialog: async ({ title, filters }) => {
      const result = await dialog.showOpenDialog({
        ...(title ? { title } : {}),
        ...(filters ? { filters } : {}),
        properties: ['openFile']
      })
      const path = result.filePaths[0]
      if (result.canceled || !path) return { file: null }
      const stats = await stat(path)
      if (stats.size > 10_000_000) {
        throw new AppError('INVALID_INPUT', 'File is too large for a text import (max 10MB)')
      }
      return {
        file: { path, name: basename(path), data: await readFile(path, 'utf8') }
      }
    },

    openFilePathsDialog: async ({ title, filters, multi }) => {
      const result = await dialog.showOpenDialog({
        ...(title ? { title } : {}),
        ...(filters ? { filters } : {}),
        properties: multi ? ['openFile', 'multiSelections'] : ['openFile']
      })
      if (result.canceled) return { paths: null }
      for (const path of result.filePaths) services.pathAuthorizer.addRoot(path)
      return { paths: result.filePaths }
    },

    readProjectFileBase64: async ({ projectId, path }) => {
      const authorizedPath = projectContainedPath(services, projectId, path)
      return {
        data: (await readFile(authorizedPath)).toString('base64'),
        mimeType: mimeTypeForPath(authorizedPath)
      }
    },

    extractFrameByPath: async ({ projectId, path, seconds }) => {
      const sourcePath = projectContainedPath(services, projectId, path)
      const { projectPath } = services.projectSession.getOpenProjectContext(projectId)
      const tempDir = join(projectPath, 'temp')
      await mkdir(tempDir, { recursive: true })
      const framePath = join(tempDir, `${randomUUID()}.png`)
      await runFfmpeg([
        '-y',
        '-ss',
        seconds.toFixed(3),
        '-i',
        sourcePath,
        '-frames:v',
        '1',
        framePath
      ])
      return { path: framePath }
    },

    revealPath: ({ path }) => {
      const authorizedPath = services.pathAuthorizer.assertAuthorized(path)
      shell.showItemInFolder(authorizedPath)
      return {}
    },

    listEntities: ({ projectId, type }) => ({
      entities: services.entities.list(projectId, type)
    }),

    createEntity: ({ projectId, type, name, description }) => ({
      entity: services.entities.create(projectId, type, name, description)
    }),

    renameEntity: ({ projectId, entityId, name }) => {
      services.entities.rename(projectId, entityId, name)
      return {}
    },

    setEntityDescription: ({ projectId, entityId, description }) => {
      services.entities.setDescription(projectId, entityId, description)
      return {}
    },

    setEntityColor: ({ projectId, entityId, color }) => {
      services.entities.setColor(projectId, entityId, color)
      return {}
    },

    deleteEntity: ({ projectId, entityId }) => {
      services.entities.delete(projectId, entityId)
      return {}
    },

    addEntityView: ({ projectId, entityId, label }) => ({
      view: services.entities.addView(projectId, entityId, label)
    }),

    renameEntityView: ({ projectId, viewId, label }) => {
      services.entities.renameView(projectId, viewId, label)
      return {}
    },

    moveEntityView: ({ projectId, viewId, orderKey }) => {
      services.entities.moveView(projectId, viewId, orderKey)
      return {}
    },

    setDefaultEntityView: ({ projectId, entityId, viewId }) => {
      services.entities.setDefaultView(projectId, entityId, viewId)
      return {}
    },

    deleteEntityView: ({ projectId, viewId }) => {
      services.entities.deleteView(projectId, viewId)
      return {}
    },

    uploadEntityViewImage: async ({ projectId, viewId }) => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
      })
      const sourcePath = result.canceled ? undefined : result.filePaths[0]
      if (!sourcePath) return { imported: false }
      services.pathAuthorizer.addRoot(sourcePath)
      const uploaded = await services.entities.uploadViewImage(projectId, viewId, sourcePath)
      return { imported: true, viewId: uploaded.view.id }
    },

    uploadEntityViewImagePath: async ({ projectId, viewId, path }) => ({
      view: (
        await services.entities.uploadViewImage(
          projectId,
          viewId,
          services.pathAuthorizer.assertAuthorized(path)
        )
      ).view
    }),

    setEntityViewImageFromMedia: async ({ projectId, viewId, revisionId }) => ({
      view: (await services.entities.adoptViewImageFromMedia(projectId, viewId, revisionId)).view
    }),

    setEntityViewActiveRevision: ({ projectId, viewId, revisionId }) => {
      services.entities.setViewActiveRevision(projectId, viewId, revisionId)
      return {}
    },

    generateEntityViewImage: ({ projectId, viewId, ...input }) => ({
      job: services.entityViewGeneration.generateViewImage(projectId, { viewId, ...input })
    }),

    listVoices: ({ projectId }) => ({ voices: services.voices.list(projectId) }),

    proposeVoiceCasting: ({ projectId, characterIds }) =>
      services.voiceCasting.proposeVoiceCasting(projectId, characterIds),

    createVoice: ({ projectId, name, description }) => ({
      voice: services.voices.create(projectId, name, description)
    }),

    renameVoice: ({ projectId, voiceId, name }) => {
      services.voices.rename(projectId, voiceId, name)
      return {}
    },

    setVoiceDescription: ({ projectId, voiceId, description }) => {
      services.voices.setDescription(projectId, voiceId, description)
      return {}
    },

    deleteVoice: ({ projectId, voiceId }) => {
      services.voices.delete(projectId, voiceId)
      return {}
    },

    assignVoiceCharacter: ({ projectId, voiceId, characterId }) => {
      services.voices.assignCharacter(projectId, voiceId, characterId)
      return {}
    },

    unassignVoiceCharacter: ({ projectId, voiceId, characterId }) => {
      services.voices.unassignCharacter(projectId, voiceId, characterId)
      return {}
    },

    importVoiceAudioDialog: async ({ projectId, voiceId }) => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [
          { name: 'Audio', extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'webm'] }
        ]
      })
      const sourcePath = result.canceled ? undefined : result.filePaths[0]
      if (!sourcePath) return { imported: false }
      services.pathAuthorizer.addRoot(sourcePath)
      await services.voices.addImportedRevision(projectId, voiceId, sourcePath)
      return { imported: true }
    },

    importVoiceAudioPath: async ({ projectId, voiceId, path }) => {
      await services.voices.addImportedRevision(projectId, voiceId, path)
      return {}
    },

    createVoiceRevisionFromMedia: async ({
      projectId,
      voiceId,
      revisionId,
      spanStart,
      spanEnd
    }) => ({
      revision: await services.voices.addRevisionFromProjectMedia(projectId, voiceId, {
        revisionId,
        spanStart,
        spanEnd
      })
    }),

    saveRecordedVoiceAudio: async ({ projectId, voiceId, base64, mimeType }) => {
      await services.voices.addRecordedRevision(
        projectId,
        voiceId,
        Buffer.from(base64, 'base64'),
        mimeType
      )
      return {}
    },

    setActiveVoiceRevision: ({ projectId, voiceId, revisionId }) => {
      services.voices.setActiveRevision(projectId, voiceId, revisionId)
      return {}
    },

    prepareVoiceCloneJob: ({
      projectId,
      voiceId,
      familyId,
      sourceAudioRevisionId,
      sampleText
    }) => ({
      request: services.voices.prepareCloneJob(
        projectId,
        voiceId,
        familyId,
        sourceAudioRevisionId,
        sampleText
      )
    }),

    prepareDialoguePerformance: async ({ projectId, clipId }) => ({
      result: await services.dialoguePerformance.prepareForClip(projectId, clipId)
    }),

    voiceoverChat: ({ projectId, actId, messages }) =>
      services.voiceover.chat(projectId, actId, messages),

    draftActNarration: ({ projectId, actId }) =>
      services.voiceover.draftNarration(projectId, actId),

    getNarrationSession: ({ projectId, actId }) => ({
      session: services.voiceover.getNarrationSession(projectId, actId)
    }),

    saveNarrationSession: ({ projectId, actId, transcript, narration }) => {
      services.voiceover.saveNarrationSession(projectId, actId, transcript, narration)
      return {}
    },

    prepareVoiceoverJob: async ({ projectId, actId, text, familyId, voiceId, presetVoice }) => ({
      request: await services.voiceover.prepareJob({
        projectId,
        actId,
        text,
        familyId,
        ...(voiceId ? { voiceId } : {}),
        ...(presetVoice ? { presetVoice } : {})
      })
    }),

    prepareMonologueJobs: async (input) => {
      const prepared = await services.voiceover.prepareMonologueJobs(input)
      const submitted =
        prepared.requests.length > 0
          ? services.generation.submitBatch(prepared.requests.map(({ request }) => request))
          : []
      return {
        jobs: submitted.map((job, index) => ({
          clipId: prepared.requests[index]!.clipId,
          slotId: prepared.requests[index]!.slotId,
          jobId: job.id
        })),
        resolutions: prepared.resolutions,
        skipped: prepared.skipped
      }
    },

    listNarrationJobs: ({ projectId }) => {
      const { db } = services.projectSession.getOpenProjectContext(projectId)
      const rows = db
        .prepare(
          `SELECT id,state,provenance_json,result_asset_id FROM generation_jobs
        WHERE project_id=? ORDER BY created_at DESC,rowid DESC`
        )
        .all<{
          id: string
          state: GenerationJobState
          provenance_json: string
          result_asset_id: string | null
        }>(projectId)
      return {
        jobs: rows.flatMap((row) => {
          try {
            const provenance = JSON.parse(row.provenance_json)
            const actId = provenance?.normalizedSettings?.voiceoverActId
            return typeof actId === 'string'
              ? [{ jobId: row.id, state: row.state, resultAssetId: row.result_asset_id, actId }]
              : []
          } catch {
            return []
          }
        })
      }
    },

    listMonologueJobs: ({ projectId }) => {
      const { db } = services.projectSession.getOpenProjectContext(projectId)
      const rows = db
        .prepare(
          `SELECT id, state, provenance_json, result_asset_id
           FROM generation_jobs
           WHERE project_id = ?
           ORDER BY created_at DESC, rowid DESC`
        )
        .all<{
          id: string
          state: GenerationJobState
          provenance_json: string
          result_asset_id: string | null
        }>(projectId)
      return {
        jobs: rows.flatMap((row) => {
          const settings = monologueSettings(row.provenance_json)
          return settings
            ? [
                {
                  jobId: row.id,
                  state: row.state,
                  ...settings,
                  resultAssetId: row.result_asset_id
                }
              ]
            : []
        })
      }
    },

    prepareVoiceDesignJob: ({ projectId, voiceId, familyId, designPrompt, sampleText }) => ({
      request: services.voices.prepareDesignJob(
        projectId,
        voiceId,
        familyId,
        designPrompt,
        sampleText
      )
    }),

    getCharacterVoiceSample: ({ projectId, characterId }) => ({
      sample: services.voices.getVoiceSampleRevision(projectId, characterId)
    }),

    listCharacterVoiceSamples: async ({ projectId }) => ({
      samples: await services.voices.listCharacterVoiceSamples(projectId)
    }),

    prepareDialogueGeneration: ({ projectId, scriptId, familyId }) =>
      services.dialogue.prepareDialogueJobs(projectId, scriptId, familyId),

    listModelFamilies: () => ({ families: services.catalog.listFamilies() }),

    setFamilyEnabled: ({ familyId, enabled }) => {
      services.catalog.setFamilyEnabled(familyId, enabled)
      return {}
    },

    setFamilyFavorite: ({ familyId, favorite }) => {
      services.catalog.setFamilyFavorite(familyId, favorite)
      return {}
    },

    setFamilyConcurrency: ({ familyId, concurrency }) => {
      services.catalog.setFamilyConcurrency(familyId, concurrency)
      return {}
    },

    listLoraTargets: () => ({ targets: services.catalog.listLoraTargets() }),

    addCustomLora: (input) => services.catalog.addCustomLora(input),

    removeCustomLora: ({ familyId }) => {
      services.catalog.removeCustomLora(familyId)
      return {}
    },

    setFamilyPromptGuide: ({ familyId, guide }) => {
      services.catalog.setFamilyPromptGuide(familyId, guide)
      return {}
    },

    getScreenwritingGuidance: () => {
      const stored = services.settings.get<string>(SCREENWRITING_GUIDANCE_SETTING)
      return { guidance: stored ?? DEFAULT_SCREENWRITING_GUIDANCE, isCustom: stored !== undefined }
    },

    setScreenwritingGuidance: ({ guidance }) => {
      if (guidance === null) services.settings.delete(SCREENWRITING_GUIDANCE_SETTING)
      else services.settings.set(SCREENWRITING_GUIDANCE_SETTING, guidance)
      return {}
    },

    getEndpointSchema: ({ endpointId }) => ({
      schemaJson: JSON.stringify(services.catalog.getEndpointSchema(endpointId))
    }),

    refreshEndpoint: async ({ endpointId }) => ({
      diff: await services.catalog.refreshEndpoint(endpointId)
    }),

    saveEndpointMapping: ({ endpointId, manualOverridesJson }) => {
      services.catalog.saveEndpointMapping(endpointId, manualOverridesJson)
      return {}
    },

    resolveGenerationEndpoint: ({ projectId, familyId, mediaMode, inputs }) => {
      services.projectSession.getOpenProjectContext(projectId) // session guard
      return services.catalog.resolveEndpointForRequest(familyId, mediaMode, inputs)
    },

    getEndpointControls: ({ endpointId }) => {
      const mapping = services.catalog.getEndpointMapping(endpointId)
      return {
        controls: mapping.controls.map((c) => ({
          control: c.control,
          path: c.path,
          schemaType: c.schemaType,
          required: c.required,
          ...(c.enumValues ? { enumValues: c.enumValues } : {}),
          ...(c.minimum !== undefined ? { minimum: c.minimum } : {}),
          ...(c.maximum !== undefined ? { maximum: c.maximum } : {}),
          ...(c.maxItems !== undefined ? { maxItems: c.maxItems } : {})
        }))
      }
    },

    submitGeneration: ({ request }) => ({ job: services.generation.submit(request) }),

    submitGenerationBatch: ({ requests }) => ({ jobs: services.generation.submitBatch(requests) }),

    cancelGeneration: async ({ jobId }) => {
      await services.generation.cancel(jobId)
      return {}
    },

    retryGeneration: ({ jobId }) => ({ job: services.generation.retry(jobId) }),

    reorderGenerationJob: ({ jobId, targetJobId, side }) =>
      services.generation.reorder(jobId, targetJobId, side),

    listGenerationJobs: ({ projectId }) => ({
      jobs: services.generation.list(projectId)
    }),

    getGenerationConcurrency: () => ({ limit: services.generation.getConcurrency() }),

    setGenerationConcurrency: ({ limit }) => {
      services.generation.setConcurrency(limit)
      return {}
    },

    openExternalUrl: async ({ url }) => {
      if (!isAllowedExternalUrl(url)) {
        throw new AppError('UNAUTHORIZED_PATH', 'URL is not in the external link allowlist')
      }
      await shell.openExternal(url)
      return {}
    }
  }
}

function monologueSettings(provenanceJson: string): {
  monologueClipId: string
  monologueSlotId: string
  monologueActId: string
} | null {
  try {
    const provenance = JSON.parse(provenanceJson) as Record<string, unknown>
    const normalizedSettings = provenance['normalizedSettings']
    if (!normalizedSettings || typeof normalizedSettings !== 'object') return null
    const settings = normalizedSettings as Record<string, unknown>
    if (
      typeof settings['monologueClipId'] !== 'string' ||
      typeof settings['monologueSlotId'] !== 'string' ||
      typeof settings['monologueActId'] !== 'string'
    ) {
      return null
    }
    return {
      monologueClipId: settings['monologueClipId'],
      monologueSlotId: settings['monologueSlotId'],
      monologueActId: settings['monologueActId']
    }
  } catch {
    return null
  }
}
