import { DialoguePerformanceService } from './dialogue-performance'
import { ClipQcService } from './clip-qc'
import { CropUpscaleService } from './crop-upscale'
import { VisualIdentityService } from './visual-identity'
import { ProductionBudgetService } from './production-budget'
import { createBudgetAdapter, FalBudgetPricingClient } from '../generation/budget-adapter'
import { SceneQualityService } from './scene-quality'
import { dialog, type SafeStorage } from 'electron'
import { join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { openDatabase, type Database } from '../db/driver'
import { globalMigrations } from '../db/global'
import { runMigrations } from '../db/migrations'
import { PathAuthorizer } from '../ipc/path-authorization'
import { configureFfmpeg } from '../media/ffmpeg'
import { runFfmpeg } from '../media/ffmpeg'
import { createFakeAdapter, createFalAdapter } from '../generation/adapter'
import { GenerationQueue } from '../generation/queue'
import { emitIpcEvent } from '../ipc/register'
import type { MediaKind } from '@shared/domain/media'
import { SettingsRepository } from '../repositories/settings'
import { SecureCredentialService } from './credentials'
import { CatalogService } from './catalog'
import { EntityService } from './entities'
import { createLogger, type Logger } from './logger'
import { MediaService } from './media'
import { ProjectWorkService } from './project-work'
import { CloseRequestService } from './close-request'
import { ProductionOperationsService } from './production-operations'
import { ProjectSessionService } from './project-session'
import { ProjectService } from './projects'
import { VoiceService } from './voices'
import { VoiceCastingService } from './voice-casting'
import { DialogueService } from './dialogue'
import { FontService } from './fonts'
import { VoiceoverService } from './voiceover'
import { AudioDisassemblyService } from './audio-disassembly'
import { AudioRedubService } from './audio-redub'
import { AudioDenoiseService } from './audio-denoise'
import { IdentityQcService } from './identity-qc'
import { ImageJudgeService } from './image-judge'
import { CharacterSheetService } from './character-sheet'
import { JudgedGenerationRunner } from './judged-generation-runner'
import { EntityViewGenerationService } from './entity-view-generation'
import { StoryboardService } from './storyboard'
import { OnboardingService } from './onboarding/service'
import { StoryboardLlm } from './storyboard/llm'
import { CampaignService } from './campaign/service'
import { LibraryService } from './campaign/library'
import { CampaignExportService } from '../export/campaign/bundle'
import { HtmlCaptureService } from '../export/campaign/html-capture'
import { DesignExportService } from '../export/campaign/design-export'
import { DesignThumbnailService } from '../export/campaign/design-thumbnails'
import { sweepTempDirs } from './temp-sweep'
import { ensureWorkspaceDirs, resolveWorkspacePaths, type WorkspacePaths } from './workspace'
import { PackageService } from '../package'
import { ContentPackageService } from '../package/content-service'
import packageMetadata from '../../../package.json'

export interface AppServices {
  workspace: WorkspacePaths
  db: Database
  settings: SettingsRepository
  credentials: SecureCredentialService
  catalog: CatalogService
  logger: Logger
  pathAuthorizer: PathAuthorizer
  projects: ProjectService
  projectSession: ProjectSessionService
  operations: ProductionOperationsService
  work: ProjectWorkService
  closeRequests: CloseRequestService
  media: MediaService
  entities: EntityService
  voices: VoiceService
  voiceCasting: VoiceCastingService
  dialogue: DialogueService
  budget: ProductionBudgetService
  budgetPricing: FalBudgetPricingClient
  cropUpscale: CropUpscaleService
  clipQc: ClipQcService
  sceneQuality: SceneQualityService
  generation: GenerationQueue
  storyboard: StoryboardService
  onboarding: OnboardingService
  dialoguePerformance: DialoguePerformanceService
  voiceover: VoiceoverService
  audioDisassembly: AudioDisassemblyService
  audioRedub: AudioRedubService
  audioDenoise: AudioDenoiseService
  visualIdentity: VisualIdentityService
  identityQc: IdentityQcService
  imageJudge: ImageJudgeService
  characterSheet: CharacterSheetService
  entityViewGeneration: EntityViewGenerationService
  packageService: PackageService
  contentPackages: ContentPackageService
  fonts: FontService
  library: LibraryService
  campaigns: CampaignService
  campaignExports: CampaignExportService
  /** HyperFrames design documents: hidden-window capture, export, thumbnails. */
  htmlCapture: HtmlCaptureService
  designExports: DesignExportService
  designThumbnails: DesignThumbnailService
}

export function bootstrapApp(opts: {
  isPackaged: boolean
  repoRoot: string
  resourcesPath?: string
  workspaceRoot?: string
  fixturesDir?: string
  safeStorage: Pick<SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>
}): AppServices {
  configureFfmpeg({
    isPackaged: opts.isPackaged,
    resourcesPath: opts.resourcesPath ?? opts.repoRoot
  })
  const defaultPaths = resolveWorkspacePaths({
    isPackaged: opts.isPackaged,
    repoRoot: opts.repoRoot,
    settingsOverride: opts.workspaceRoot
  })
  const db = openDatabase(defaultPaths.globalDbPath)
  runMigrations(db, globalMigrations)
  const settings = new SettingsRepository(db)
  const override = settings.get<string>('workspace_root_override')?.trim()
  const overrideRoot = override ? resolve(override) : undefined

  // Workspace overrides affect projects and trash only. The global app directory,
  // database, logs, and cache remain at their default location so changing the
  // project workspace cannot make the setting that locates it disappear.
  const workspace: WorkspacePaths =
    overrideRoot && overrideRoot !== defaultPaths.root
      ? {
          ...defaultPaths,
          root: overrideRoot,
          trashDir: resolve(overrideRoot, '.trash')
        }
      : defaultPaths

  ensureWorkspaceDirs(workspace)
  const logger = createLogger({ dir: workspace.logsDir })
  const sweep = sweepTempDirs([workspace.cacheDir])
  logger.info('Startup temp sweep complete', { removedCount: sweep.removed.length })

  const credentials = new SecureCredentialService({
    settings,
    safeStorage: opts.safeStorage,
    logger
  })
  const catalog = new CatalogService({ db, settings, logger, credentials })
  const fixturesDir =
    opts.fixturesDir ??
    resolve(
      opts.isPackaged ? (opts.resourcesPath ?? opts.repoRoot) : opts.repoRoot,
      'resources/catalog-seed'
    )
  catalog.seedFromFixtures(fixturesDir)
  // Same packaging layout as catalog-seed: extraResources land the curated
  // set at <resourcesPath>/resources/fonts in the packaged app.
  const fonts = new FontService({
    fontsDir: resolve(
      opts.isPackaged ? (opts.resourcesPath ?? opts.repoRoot) : opts.repoRoot,
      'resources/fonts'
    )
  })
  const pathAuthorizer = new PathAuthorizer()
  pathAuthorizer.addRoot(workspace.root)
  pathAuthorizer.addRoot(workspace.trashDir)
  const projects = new ProjectService({
    workspace,
    db,
    settings,
    logger,
    pathAuthorizer
  })
  const packageService = new PackageService({
    workspace,
    db,
    projects,
    pathAuthorizer,
    logger,
    licensesPath: resolve(
      opts.isPackaged ? (opts.resourcesPath ?? opts.repoRoot) : resolve(opts.repoRoot, 'resources'),
      'licenses'
    ),
    appVersion: packageMetadata.version
  })
  const projectSession = new ProjectSessionService({ projects, logger })
  const work = new ProjectWorkService()
  const contentPackages = new ContentPackageService({
    session: projectSession,
    projects,
    workspaceRoot: workspace.root,
    appVersion: packageMetadata.version,
    logger
  })
  const media = new MediaService({ session: projectSession, pathAuthorizer, logger })
  const visualIdentity = new VisualIdentityService({
    session: projectSession,
    media,
    logger,
    modelsDir: resolve(
      opts.isPackaged ? (opts.resourcesPath ?? opts.repoRoot) : opts.repoRoot,
      'resources/models/identity'
    )
  })
  const identityQc = new IdentityQcService({
    work,
    session: projectSession,
    media,
    logger,
    emit: (event) => emitIpcEvent('identityQcEvent', event),
    modelsDir: resolve(
      opts.isPackaged ? (opts.resourcesPath ?? opts.repoRoot) : opts.repoRoot,
      'resources/models/identity'
    )
  })
  const entities = new EntityService({ session: projectSession, media, logger })
  const voices = new VoiceService({ session: projectSession, media, catalog, logger })
  const dialogue = new DialogueService({ session: projectSession, voices, catalog, logger })
  const fixturePromises = new Map<MediaKind, Promise<string>>()
  const fixtureFor = (kind: MediaKind): Promise<string> => {
    const existing = fixturePromises.get(kind)
    if (existing) return existing
    const extension = kind === 'video' ? 'mp4' : kind === 'image' ? 'png' : 'wav'
    const path = resolve(workspace.cacheDir, `fake-generation.${extension}`)
    const creating = (async () => {
      if (existsSync(path)) return path
      await mkdir(workspace.cacheDir, { recursive: true })
      if (kind === 'video') {
        await runFfmpeg([
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=size=160x90:rate=12',
          '-t',
          '1',
          '-pix_fmt',
          'yuv420p',
          path
        ])
      } else if (kind === 'image') {
        await runFfmpeg([
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=blue:s=160x90',
          '-frames:v',
          '1',
          path
        ])
      } else {
        await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', path])
      }
      return path
    })()
    fixturePromises.set(kind, creating)
    return creating
  }
  const rawAdapter =
    process.env['FAL_FAKE'] === '1'
      ? createFakeAdapter({ fixtureFor })
      : createFalAdapter(() => credentials.getFalKey().value)
  const budget = new ProductionBudgetService(db)
  const budgetPricing = new FalBudgetPricingClient({ getKey: () => credentials.getFalKey().value })
  const adapter = createBudgetAdapter(rawAdapter, {
    budget,
    getProjectId: () => projectSession.openProjectId(),
    getKey: () => credentials.getFalKey().value
  })
  const operations = new ProductionOperationsService(projectSession)
  const imageJudge = new ImageJudgeService({
    session: projectSession,
    media,
    adapter,
    operations,
    logger,
    emit: (event) => emitIpcEvent('imageJudgementEvent', event)
  })
  const judgedRunner = new JudgedGenerationRunner({ judge: imageJudge, logger })
  // Assigned after queue construction so the emit closure can forward queue events.
  // eslint-disable-next-line prefer-const
  let storyboardService: StoryboardService | undefined
  // eslint-disable-next-line prefer-const
  let entityViewGenerationService: EntityViewGenerationService | undefined
  // eslint-disable-next-line prefer-const
  let onboardingService: OnboardingService | undefined
  // eslint-disable-next-line prefer-const
  let clipQc: ClipQcService | undefined
  const generation = new GenerationQueue({
    session: projectSession,
    media,
    catalog,
    settings,
    adapter,
    logger,
    emit: (event) => {
      emitIpcEvent('generationEvent', event)
      storyboardService?.onGenerationEvent(event)
      clipQc?.onGenerationEvent(event)
      entityViewGenerationService?.onGenerationEvent(event)
    }
  })
  entityViewGenerationService = new EntityViewGenerationService({
    session: projectSession,
    entities,
    catalog,
    generation,
    logger,
    onOutcome: (outcome) => onboardingService?.handleViewGenerationOutcome(outcome)
  })
  generation.registerCompletionHandler('voice', (event) => voices.onGenerationCompletion(event))
  generation.registerCompletionHandler('dialogue', (event) =>
    dialogue.onGenerationCompletion(event)
  )
  generation.registerCompletionHandler('clip', (event) => {
    identityQc.onGenerationCompletion(event)
    clipQc?.onClipVideoCompletion(event)
  })
  generation.registerCompletionHandler('storyboard-clip', (event) =>
    clipQc?.onClipStillCompletion(event)
  )
  generation.registerCompletionHandler('entity-view', (event) =>
    entityViewGenerationService?.onGenerationCompletion(event)
  )
  const closeRequests = new CloseRequestService()
  const voiceCasting = new VoiceCastingService({
    application: { voices, generation, operations },
    session: projectSession,
    voices,
    llm: new StoryboardLlm({ adapter, logger }),
    logger
  })

  storyboardService = new StoryboardService({
    onSetupStillJudged: (info) => clipQc?.onSetupStillJudged(info),
    work,
    operations,
    session: projectSession,
    entities,
    catalog,
    media,
    generation,
    imageJudge,
    adapter,
    settings,
    logger,
    emit: (event) => emitIpcEvent('storyboardEvent', event)
  })
  clipQc = new ClipQcService({
    llm: new StoryboardLlm({ adapter, logger }),
    session: projectSession,
    media,
    entities,
    catalog,
    generation,
    voices,
    storyboard: storyboardService,
    imageJudge,
    operations,
    work,
    logger,
    emit: (event) => emitIpcEvent('clipQcEvent', event)
  })
  generation.registerCompletionHandler('scene-setup', (event) =>
    storyboardService?.onSceneSetupStillCompletion(event)
  )
  const onboarding = new OnboardingService({
    work,
    session: projectSession,
    storyboard: storyboardService,
    catalog,
    entities,
    settings,
    adapter,
    logger,
    entityViewGeneration: entityViewGenerationService,
    imageJudge,
    judgedRunner,
    emit: (event) => emitIpcEvent('onboardingEvent', event)
  })
  onboardingService = onboarding
  const characterSheet = new CharacterSheetService({
    imageJudge,
    operations,
    session: projectSession,
    entities,
    media,
    adapter,
    judgedRunner,
    identityQc,
    onboarding,
    logger,
    emit: (event) => emitIpcEvent('characterSheetEvent', event)
  })
  onboarding.setCharacterSheetService(characterSheet)
  const voiceover = new VoiceoverService({
    operations,
    session: projectSession,
    catalog,
    media,
    voices,
    adapter,
    logger
  })
  const dialoguePerformance = new DialoguePerformanceService({
    session: projectSession,
    media,
    voices,
    voiceover,
    catalog,
    generation,
    storyboard: storyboardService,
    logger,
    work
  })
  const audioDisassembly = new AudioDisassemblyService({
    work,
    session: projectSession,
    media,
    adapter,
    logger,
    emit: (event) => emitIpcEvent('audioDisassemblyEvent', event)
  })
  const audioRedub = new AudioRedubService({
    work,
    session: projectSession,
    media,
    adapter,
    logger,
    emit: (event) => emitIpcEvent('audioRedubEvent', event)
  })
  const audioDenoise = new AudioDenoiseService({
    work,
    session: projectSession,
    media,
    adapter,
    logger,
    emit: (event) => emitIpcEvent('audioDenoiseEvent', event)
  })
  const cropUpscale = new CropUpscaleService({
    session: projectSession,
    media,
    adapter,
    operations,
    storyboard: storyboardService,
    logger
  })
  const sceneQuality = new SceneQualityService({
    session: projectSession,
    storyboard: storyboardService,
    entities,
    media,
    imageJudge,
    operations
  })
  // Campaign Maker: global brand library + per-project campaign orchestration.
  const library = new LibraryService(db, join(workspace.appDir, 'library'))
  const campaigns = new CampaignService({
    session: projectSession,
    projects,
    media,
    generation,
    catalog,
    adapter,
    llm: new StoryboardLlm({ adapter, logger }),
    library,
    pathAuthorizer,
    confirmImport: async (paths) => {
      const result = await dialog.showMessageBox({
        type: 'question',
        buttons: ['Import', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: `Import ${paths.length} items into this campaign?`,
        detail: paths.slice(0, 10).join('\n') + (paths.length > 10 ? `\n…and ${paths.length - 10} more` : '')
      })
      return result.response === 0
    },
    settings,
    logger,
    emit: (projectId, reason) => emitIpcEvent('campaignChanged', { projectId, reason })
  })
  const campaignExports = new CampaignExportService({
    campaigns,
    media,
    projectPath: (projectId) => projects.getPath(projectId)
  })
  const htmlCapture = new HtmlCaptureService()
  const designExports = new DesignExportService({
    capture: htmlCapture,
    exports: campaignExports,
    campaigns,
    media,
    hyperframesDir: join(opts.isPackaged ? (opts.resourcesPath ?? opts.repoRoot) : opts.repoRoot, 'resources/hyperframes'),
    progress: (p) => emitIpcEvent('campaignExportProgress', p)
  })
  const designThumbnails = new DesignThumbnailService(htmlCapture)
  logger.info('Application services started', {
    workspaceRoot: workspace.root,
    workspaceOverride: Boolean(overrideRoot)
  })

  return {
    clipQc,
    cropUpscale,
    visualIdentity,
    budget,
    budgetPricing,
    sceneQuality,
    operations,
    work,
    closeRequests,
    workspace,
    db,
    settings,
    credentials,
    catalog,
    logger,
    pathAuthorizer,
    projects,
    projectSession,
    media,
    entities,
    voices,
    voiceCasting,
    dialogue,
    generation,
    storyboard: storyboardService,
    onboarding,
    dialoguePerformance,
    voiceover,
    audioDisassembly,
    audioRedub,
    audioDenoise,
    identityQc,
    imageJudge,
    characterSheet,
    entityViewGeneration: entityViewGenerationService,
    packageService,
    contentPackages,
    fonts,
    library,
    campaigns,
    campaignExports,
    htmlCapture,
    designExports,
    designThumbnails
  }
}
