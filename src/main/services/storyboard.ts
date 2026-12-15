import type { Database } from '../db/driver'
import type { GenerationEvent, GenerationJob } from '@shared/domain/jobs'
import type { CropRect, SceneCard, SceneCardCommand, SceneSetup } from '@shared/domain/scene-card'
import type { CompletionEvent } from '../generation/queue'
import type { ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import type { CameraMoveId } from '@shared/domain/camera-moves'
import type {
  PlanningSession,
  StoryboardCommand,
  StoryboardDraft,
  StoryboardEntityTag
} from '@shared/domain/storyboard'
import { StoryboardBreakdown } from './storyboard/breakdown'
import { StoryboardDrafts, type StoryboardServiceOptions } from './storyboard/drafts'
import { StoryboardGeneration } from './storyboard/generation'
import { StoryboardLlm } from './storyboard/llm'
import { StoryboardPlanning } from './storyboard/planning'
import { SceneCardCoverage } from './storyboard/scene-cards'
import { matchRevisionClips, StoryboardSyncEngine } from './storyboard/sync-engine'

export type { StoryboardServiceOptions } from './storyboard/drafts'

/** Public storyboard facade. Callers keep the original service API while the
 * implementation is composed from focused modules. */
export class StoryboardService {
  /** Draft ids whose breakdown is running in THIS process right now. Opening a
   *  project sweeps leftover 'generating' rows to failed, and without this set
   *  that sweep also kills a breakdown that is merely still in flight — so
   *  clicking a project in the app would silently destroy a running breakdown. */
  private readonly inflightBreakdowns = new Set<string>()
  private readonly drafts: StoryboardDrafts
  private readonly llm: StoryboardLlm
  private readonly planning: StoryboardPlanning
  private readonly sync: StoryboardSyncEngine
  private readonly breakdown: StoryboardBreakdown
  private readonly generation: StoryboardGeneration
  private readonly coverage: SceneCardCoverage

  constructor(private readonly options: StoryboardServiceOptions) {
    this.llm = new StoryboardLlm(options)
    this.drafts = new StoryboardDrafts(
      options,
      this.inflightBreakdowns,
      matchRevisionClips,
      (projectId) => this.breakdown.entityRoster(projectId),
      (db: Database, projectId: string, draftId: string) =>
        this.planning.reactivatePlanningForFailedBreakdown(db, projectId, draftId)
    )
    this.planning = new StoryboardPlanning(options, this.llm, {
      validateStoryInput: (story, modelId) => this.breakdown.validateStoryInput(story, modelId),
      entityRoster: (projectId) => this.breakdown.entityRoster(projectId),
      promptGuidanceContext: (snapshot, picks) =>
        this.breakdown.promptGuidanceContext(snapshot, picks)
    })
    this.sync = new StoryboardSyncEngine(options, this.drafts)
    this.breakdown = new StoryboardBreakdown(
      options,
      this.drafts,
      this.llm,
      this.planning,
      this.inflightBreakdowns
    )
    this.generation = new StoryboardGeneration(
      options,
      this.drafts,
      this.sync,
      this.llm,
      (projectId) => this.breakdown.entityRoster(projectId),
      (snapshot, picks) => this.breakdown.promptGuidanceContext(snapshot, picks)
    )
    this.coverage = new SceneCardCoverage(
      options,
      this.sync,
      this.llm,
      (projectId) => this.breakdown.entityRoster(projectId),
      (snapshot, picks) => this.breakdown.promptGuidanceContext(snapshot, picks)
    )
  }

  private runWork<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    return this.options.work ? this.options.work.run(projectId, run) : run()
  }

  getDraft(projectId: string): StoryboardDraft | null {
    return this.drafts.getDraft(projectId)
  }

  storyboardCommand(projectId: string, input: StoryboardCommand): StoryboardDraft {
    return this.sync.storyboardCommand(projectId, input)
  }

  insertTransition(
    projectId: string,
    input: {
      fromClipId: string
      toClipId: string
      familyId: string
      cameraMove: CameraMoveId
    }
  ): Promise<{
    draft: StoryboardDraft
    clipId: string
    slotId: string
    durationSeconds: number
  }> {
    return this.runWork(projectId, () => this.generation.insertTransition(projectId, input))
  }

  updateTransition(
    projectId: string,
    input: { clipId: string; familyId: string; cameraMove: CameraMoveId }
  ): Promise<{ draft: StoryboardDraft; durationSeconds: number }> {
    return this.runWork(projectId, () => this.generation.updateTransition(projectId, input))
  }

  refreshTransitionFrames(
    projectId: string,
    clipId: string
  ): Promise<{ draft: StoryboardDraft; changed: boolean }> {
    return this.runWork(projectId, () => this.generation.refreshTransitionFrames(projectId, clipId))
  }

  enhanceVideoPrompt(
    projectId: string,
    prompt: string,
    videoFamilyId?: string | null
  ): Promise<{ text: string }> {
    return this.runWork(projectId, () =>
      this.generation.enhanceVideoPrompt(projectId, prompt, videoFamilyId)
    )
  }

  revisionPreview(projectId: string, draftId: string) {
    return this.drafts.revisionPreview(projectId, draftId)
  }

  confirmClipMedia(projectId: string, clipId: string, media: 'image' | 'video'): StoryboardDraft {
    return this.drafts.confirmClipMedia(projectId, clipId, media)
  }

  discard(projectId: string, draftId: string): void {
    this.drafts.discard(projectId, draftId)
  }

  listArchived(projectId: string): ReturnType<StoryboardDrafts['listArchived']> {
    return this.drafts.listArchived(projectId)
  }

  restore(projectId: string, draftId: string): StoryboardDraft {
    return this.drafts.restore(projectId, draftId)
  }

  getPlanning(projectId: string): PlanningSession | null {
    return this.planning.getPlanning(projectId)
  }

  startPlanning(
    projectId: string,
    story: string,
    modelId: string,
    opts: { videoFamilyId?: string; imageFamilyId?: string } = {}
  ): Promise<PlanningSession> {
    return this.runWork(projectId, () =>
      this.planning.startPlanning(projectId, story, modelId, opts)
    )
  }

  sendPlanningMessage(
    projectId: string,
    sessionId: string,
    message: string
  ): Promise<PlanningSession> {
    return this.runWork(projectId, () =>
      this.planning.sendPlanningMessage(projectId, sessionId, message)
    )
  }

  discardPlanning(projectId: string, sessionId: string): void {
    this.planning.discardPlanning(projectId, sessionId)
  }

  startBreakdown(
    projectId: string,
    story: string,
    modelId: string,
    opts: {
      planningSessionId?: string
      imageFamilyId?: string
      videoFamilyId?: string
      targetFilmDurationSeconds?: number
    } = {}
  ): { draftId: string } {
    return this.breakdown.startBreakdown(projectId, story, modelId, opts)
  }

  revise(
    projectId: string,
    draftId: string,
    feedback: string,
    actId?: string
  ): { draftId: string } {
    return this.breakdown.revise(projectId, draftId, feedback, actId)
  }

  expandBreakdownTowardTarget(
    projectId: string,
    targetFilmDurationSeconds?: number,
    actId?: string
  ): { draftId: string } {
    return this.breakdown.expandTowardTarget(projectId, targetFilmDurationSeconds, actId)
  }

  recoverProject(projectId: string): void {
    this.drafts.recoverProject(projectId)
    this.coverage.recoverProject(projectId)
  }

  generateImages(
    projectId: string,
    clipIds: string[],
    familyId?: string,
    opts?: { promptAddendum?: string; extraProvenance?: Record<string, unknown> }
  ): GenerationJob[] {
    return this.generation.generateImages(projectId, clipIds, familyId, opts)
  }

  editClipImage(
    projectId: string,
    clipId: string,
    instruction: string,
    familyId?: string
  ): GenerationJob {
    return this.generation.editClipImage(projectId, clipId, instruction, familyId)
  }

  restoreClipQcStill(
    projectId: string,
    clipId: string,
    expectedRevisionId: string,
    bestRevisionId: string
  ): boolean {
    return this.generation.restoreClipQcStill(projectId, clipId, expectedRevisionId, bestRevisionId)
  }

  onGenerationEvent(event: GenerationEvent): void {
    this.generation.onGenerationEvent(event)
    this.coverage.onGenerationEvent(event)
  }

  onSceneSetupStillCompletion(event: CompletionEvent): Promise<void> {
    return this.coverage.onGenerationCompletion(event)
  }

  getSceneCard(projectId: string, sceneId: string): SceneCard | null {
    return this.coverage.getCard(projectId, sceneId)
  }

  planSceneCoverage(projectId: string, sceneId: string, modelId?: string): { cardId: string } {
    return this.coverage.planCoverage(projectId, sceneId, modelId)
  }

  refreshSceneCoverage(projectId: string, sceneId: string, feedback?: string): { cardId: string } {
    return this.coverage.refreshCoverage(projectId, sceneId, feedback)
  }

  sceneCardCommand(projectId: string, command: SceneCardCommand): SceneCard {
    return this.coverage.sceneCardCommand(projectId, command)
  }

  generateSetupStill(
    projectId: string,
    setupId: string,
    feedback?: string,
    opts?: { extraProvenance?: Record<string, unknown> }
  ): GenerationJob {
    return this.coverage.generateSetupStill(projectId, setupId, feedback, opts)
  }

  continuityReferences(
    projectId: string,
    sceneId: string,
    entityTags: StoryboardEntityTag[]
  ): Array<{ revisionId: string; name: string }> {
    return this.coverage.continuityReferences(projectId, sceneId, entityTags)
  }

  cropSetupStill(projectId: string, setupId: string, rect: CropRect): Promise<SceneSetup> {
    return this.runWork(projectId, () => this.coverage.cropSetupStill(projectId, setupId, rect))
  }

  approveSetupStill(projectId: string, setupId: string, revisionId: string): SceneSetup {
    return this.coverage.approveSetupStill(projectId, setupId, revisionId)
  }

  stampSceneCoverage(projectId: string, sceneId: string, setupId?: string): { stamped: number } {
    return this.coverage.stampCoverage(projectId, sceneId, setupId)
  }

  removeSceneCoverage(
    projectId: string,
    sceneId: string,
    restorePrompts: boolean
  ): { warnings: string[] } {
    return this.coverage.removeCoverage(projectId, sceneId, restorePrompts)
  }

  apply(
    projectId: string,
    draftId: string,
    videoFamilyId?: string | null
  ): {
    snapshot: ProjectSnapshot
    forward: ProjectCommand[]
    inverse: ProjectCommand[]
    createdActIds: string[]
  } {
    return this.sync.apply(projectId, draftId, videoFamilyId)
  }
}
