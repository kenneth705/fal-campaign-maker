import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import type { ImageJudgement } from '@shared/domain/image-judgement'
import { AppError } from '@shared/ipc/envelope'
import { runFfmpeg } from '../media/ffmpeg'
import { probeMedia } from '../media/probe'
import type { MediaService } from './media'
import type { StoryboardService } from './storyboard'
import type { EntityService } from './entities'
import type { ImageJudgeService } from './image-judge'
import type { ProjectSessionService } from './project-session'
import type { ProductionOperationsService } from './production-operations'

export interface SceneQualityResult {
  advisory: true
  evidence: Array<{
    sceneId: string
    clipId: string
    sourceRevisionId: string
    sampleSeconds: number | null
    judgement: ImageJudgement
  }>
  skipped: Array<{ clipId: string; reason: string }>
}

/** Review exact immutable media. A sweep never replaces or regenerates a take. */
export class SceneQualityService {
  constructor(
    private readonly options: {
      session: ProjectSessionService
      storyboard: StoryboardService
      entities: EntityService
      media: MediaService
      imageJudge: ImageJudgeService
      operations: ProductionOperationsService
    }
  ) {}

  async sweep(projectId: string, sceneIds: string[]): Promise<SceneQualityResult> {
    sceneIds = [...new Set(sceneIds)]
    if (!sceneIds.length) throw new AppError('INVALID_INPUT', 'Select at least one scene to review')
    const draft = structuredClone(this.options.storyboard.getDraft(projectId))
    const scenes =
      draft?.acts.flatMap((act) => act.scenes).filter((scene) => sceneIds.includes(scene.id)) ?? []
    if (new Set(sceneIds).size !== scenes.length)
      throw new AppError('NOT_FOUND', 'A selected scene is no longer in this storyboard')
    const snapshot = structuredClone(this.options.session.getSnapshot(projectId))
    const slots = new Map(snapshot.clipSlots.map((slot) => [slot.id, slot]))
    const entities = ['character', 'location', 'prop'].flatMap((kind) =>
      this.options.entities.list(projectId, kind as 'character' | 'location' | 'prop')
    )
    const { projectPath } = this.options.session.getOpenProjectContext(projectId)
    const { id } = this.options.operations.start(projectId, {
      kind: 'scene-quality',
      targetId: [...sceneIds].sort().join(','),
      input: { scenes, slots: snapshot.clipSlots, sampling: [0.1, 0.5, 0.9] }
    })
    const result: SceneQualityResult = { advisory: true, evidence: [], skipped: [] }
    this.options.operations.update(projectId, id, { status: 'running' })
    try {
      for (const scene of scenes) {
        let previousImage: string | undefined
        for (const clip of scene.clips) {
          const videoRevision = clip.appliedSlotId
            ? slots.get(clip.appliedSlotId)?.activeAssetRevisionId
            : null
          const revisionId = videoRevision ?? clip.imageAssetRevisionId
          if (!revisionId) {
            result.skipped.push({ clipId: clip.id, reason: 'No image or video to review' })
            continue
          }
          const file = this.options.media.getRevisionFile(projectId, revisionId)
          const previousShotReference = previousImage
          const references = [
            ...new Set(
              clip.entityTags
                .flatMap((tag) => {
                  const entity = entities.find((entry) => entry.entity.id === tag.entityId)
                  const view =
                    entity?.views.find(
                      (candidate) =>
                        candidate.activeRevisionId && /portrait|master|front/i.test(candidate.label)
                    ) ?? entity?.views.find((candidate) => candidate.activeRevisionId)
                  return view?.activeRevisionId ? [view.activeRevisionId] : []
                })
                .concat(previousShotReference ? [previousShotReference] : [])
            )
          ].slice(0, 6)
          const probe = await probeMedia(file.absolutePath)
          const times =
            videoRevision && probe.durationSeconds
              ? [0.1, 0.5, 0.9].map((fraction) => probe.durationSeconds! * fraction)
              : [null]
          for (const sampleSeconds of times) {
            let candidateRevisionId = revisionId
            if (sampleSeconds !== null) {
              const temporary = join(projectPath, 'temp', `quality-${randomUUID()}.png`)
              try {
                await mkdir(join(projectPath, 'temp'), { recursive: true })
                await runFfmpeg([
                  '-y',
                  '-ss',
                  String(sampleSeconds),
                  '-i',
                  file.absolutePath,
                  '-frames:v',
                  '1',
                  temporary
                ])
                const imported = await this.options.media.ingestGenerated(
                  projectId,
                  temporary,
                  `${clip.title} — review frame ${sampleSeconds.toFixed(3)}s`,
                  {
                    kind: 'scene-quality-frame',
                    sourceRevisionId: revisionId,
                    sampleSeconds,
                    sceneId: scene.id,
                    clipId: clip.id,
                    operationId: id
                  }
                )
                candidateRevisionId = imported.revision.id
              } finally {
                await rm(temporary, { force: true })
              }
            }
            const judgement = await this.options.imageJudge.judgeImage(projectId, {
              candidateRevisionId,
              referenceRevisionIds: references,
              referenceRoles:
                previousShotReference && references.includes(previousShotReference)
                  ? { [previousShotReference]: 'previous-shot continuity reference' }
                  : {},
              rubricKind: 'setup-still',
              brief: `Advisory scene continuity, identity and coverage review.\nScene: ${scene.title}: ${scene.description}\nShot: ${clip.title}\nExpected: ${clip.videoPrompt}\n${sampleSeconds === null ? 'Storyboard image' : `Video frame at ${sampleSeconds.toFixed(3)} seconds of immutable revision ${revisionId}`}. Cite visible evidence; do not claim unseen motion or audio. Flag uncertainty explicitly.`
            })
            result.evidence.push({
              sceneId: scene.id,
              clipId: clip.id,
              sourceRevisionId: revisionId,
              sampleSeconds,
              judgement
            })
            previousImage = candidateRevisionId
            this.options.operations.update(projectId, id, { result: { ...result } })
          }
        }
      }
      const failedReviews = result.evidence.filter(
        (item) => item.judgement.status === 'error'
      ).length
      this.options.operations.update(projectId, id, {
        status: failedReviews ? 'failed' : 'completed',
        result: { ...result },
        error: failedReviews
          ? `${failedReviews} sampled review(s) failed; completed evidence was preserved.`
          : null
      })
      return result
    } catch (error) {
      this.options.operations.update(projectId, id, {
        status: 'failed',
        result: { ...result },
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
  }
}
