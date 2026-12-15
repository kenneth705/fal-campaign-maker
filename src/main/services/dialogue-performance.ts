import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  dialoguePerformanceSchema,
  performanceContentHash,
  referenceTiming,
  type DialoguePerformance
} from '@shared/domain/dialogue-performance'
import {
  isReservedSpeakerLabel,
  speakerMatchesCharacter,
  spokenLines
} from '@shared/domain/dialogue-text'
import { appliedSlotPromptDocument } from '@shared/domain/storyboard'
import { resolveEffectiveDefaults } from '@shared/domain/hierarchy'
import { cloneToSpeechFor } from '@shared/catalog/voice-cloning'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import type { GenerationQueue } from '../generation/queue'
import { probeMedia } from '../media/probe'
import { runFfmpeg } from '../media/ffmpeg'
import type { CatalogService } from './catalog'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'
import type { StoryboardService } from './storyboard'
import type { VoiceService } from './voices'
import type { VoiceoverService } from './voiceover'
import type { ProjectWorkService } from './project-work'

export type DialoguePerformanceResult =
  | { status: 'ready'; performance: DialoguePerformance; reason?: string }
  | { status: 'fallback' | 'skipped'; reason: string }

export interface DialoguePerformanceServiceOptions {
  session: ProjectSessionService
  media: MediaService
  voices: VoiceService
  voiceover: VoiceoverService
  catalog: CatalogService
  generation: GenerationQueue
  storyboard: StoryboardService
  logger: Logger
  work?: ProjectWorkService
}

/** Generation conditioning only: never places audio on an editor timeline. */
export class DialoguePerformanceService {
  private readonly inflight = new Map<string, Promise<DialoguePerformanceResult>>()

  constructor(private readonly options: DialoguePerformanceServiceOptions) {}

  prepareForClip(projectId: string, clipId: string): Promise<DialoguePerformanceResult> {
    const key = `${projectId}:${clipId}`
    const pending = this.inflight.get(key)
    if (pending) return pending
    const task = () => this.prepare(projectId, clipId)
    const promise = this.options.work ? this.options.work.run(projectId, task) : task()
    this.inflight.set(key, promise)
    const clear = () => {
      this.inflight.delete(key)
    }
    void promise.then(clear, clear)
    return promise
  }

  private async prepare(projectId: string, clipId: string): Promise<DialoguePerformanceResult> {
    const notes: string[] = []
    const reasonWithNotes = (reason: string) => [reason, ...notes].join('; ')
    const fallback = (reason: string): DialoguePerformanceResult => {
      const message = reasonWithNotes(reason)
      this.options.logger.warn('Dialogue performance fallback', {
        projectId,
        clipId,
        reason: message
      })
      return { status: 'fallback', reason: message }
    }
    const clip = this.options.storyboard
      .getDraft(projectId)
      ?.acts.flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
      .find((item) => item.id === clipId)
    if (!clip) throw new Error(`Storyboard clip ${clipId} was not found`)
    if (!clip.dialogue?.trim()) return { status: 'skipped', reason: 'clip has no dialogue' }
    const parsed = spokenLines(clip.dialogue, clip.videoPrompt, { quotedProse: 'reject' })
    const reserved = parsed.filter((line) => line.speaker && isReservedSpeakerLabel(line.speaker))
    if (reserved.length)
      notes.push(`Excluded ${reserved.length} NARRATOR/V.O. line(s); these belong to Inner voice`)
    const spoken = parsed.filter((line) => !line.speaker || !isReservedSpeakerLabel(line.speaker))
    if (!spoken.length)
      return { status: 'skipped', reason: reasonWithNotes('no on-camera dialogue') }
    if (spoken.some((line) => !line.speaker)) return fallback('dialogue lines lack speaker labels')
    const snapshot = this.options.session.getSnapshot(projectId)
    const slot = snapshot.clipSlots.find((item) => item.id === clip.appliedSlotId)
    if (!slot) return fallback('clip is not applied to the board')
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const mentioned = new Set(
      appliedSlotPromptDocument(clip).nodes.flatMap((node) =>
        node.type === 'mention' && node.entityType === 'character' ? [node.entityId] : []
      )
    )
    const characters = db
      .prepare(
        "SELECT id, name FROM entities WHERE project_id = ? AND type = 'character' ORDER BY created_at, id"
      )
      .all<{ id: string; name: string }>(projectId)
      .filter((character) => mentioned.has(character.id))
    const samples = await this.options.voices.listCharacterVoiceSamples(projectId)
    const lines: Array<{
      speaker: string
      text: string
      voiceRevisionId: string
      sample: (typeof samples)[number]
    }> = []
    for (const line of spoken) {
      const matches = characters.filter((character) =>
        speakerMatchesCharacter(line.speaker!, character.name)
      )
      if (!matches.length) return fallback(`unmatched dialogue speaker ${line.speaker}`)
      if (matches.length > 1)
        return fallback(
          `dialogue speaker ${line.speaker} matches multiple characters; clarify the speaker label`
        )
      const character = matches[0]!
      const sample = samples.find((item) => item.characterId === character.id)
      if (!sample) return fallback(`${character.name} needs voice casting`)
      lines.push({
        speaker: line.speaker!,
        text: line.text.trim(),
        voiceRevisionId: sample.revisionId,
        sample
      })
    }
    const content = lines.map(({ speaker, text, voiceRevisionId }) => ({
      speaker,
      text,
      voiceRevisionId
    }))
    const jobId = `dialogue-performance-${clipId}-${performanceContentHash(content)}`
    const existing = this.options.media.findGeneratedRevisionByJobId(projectId, jobId)
    if (existing) {
      this.options.media.getRevisionFile(projectId, existing.id)
      const performance = dialoguePerformanceSchema.parse({
        ...(existing.provenance?.timing as Record<string, unknown>),
        revisionId: existing.id
      })
      const savedNotes = existing.provenance?.notes
      if (Array.isArray(savedNotes))
        for (const note of savedNotes)
          if (typeof note === 'string' && !notes.includes(note)) notes.push(note)
      return { status: 'ready', performance, ...(notes.length ? { reason: notes.join('; ') } : {}) }
    }
    const profiles = this.options.voices.list(projectId)
    const routes = new Map<string, { familyId: string; voiceId?: string; presetVoice?: string }>()
    // Resolve every voice before spending on any line.
    for (const { sample, speaker } of lines) {
      if (routes.has(sample.voiceId)) continue
      const profile = profiles.find((item) => item.voice.id === sample.voiceId)
      if (!profile) return fallback(`${speaker} needs voice casting`)
      const route = this.speechRoute(profile, sample.durationSeconds)
      if (!route) return fallback(`no enabled speech model can use ${speaker}'s assigned voice`)
      if (route.note) notes.push(`${speaker}: ${route.note}`)
      routes.set(sample.voiceId, route)
    }
    // TTS resolves voiceId lazily; changing casting mid-performance must never
    // save mixed voices under the content hash captured above.
    const assertCurrentVoices = async () => {
      const currentSamples = await this.options.voices.listCharacterVoiceSamples(projectId)
      const currentProfiles = this.options.voices.list(projectId)
      for (const { sample, speaker } of lines) {
        const current = currentSamples.find((item) => item.characterId === sample.characterId)
        const expectedProfile = profiles.find((item) => item.voice.id === sample.voiceId)
        const currentProfile = currentProfiles.find((item) => item.voice.id === sample.voiceId)
        if (
          current?.voiceId !== sample.voiceId ||
          current?.revisionId !== sample.revisionId ||
          currentProfile?.voice.activeRevisionId !== expectedProfile?.voice.activeRevisionId
        )
          throw new Error(
            `${speaker}'s assigned voice changed during dialogue preparation; no video was generated. Retry with the current casting.`
          )
      }
    }
    const cloneArtifacts = new Map<string, Promise<string>>()
    const segments: Array<{
      speaker: string
      text: string
      durationSeconds: number
      revisionId: string
      path: string
    }> = []
    for (const [index, line] of lines.entries()) {
      await assertCurrentVoices()
      const request = await this.options.voiceover.buildTtsRequest({
        projectId,
        text: line.text,
        ...routes.get(line.sample.voiceId)!,
        cloneArtifacts,
        normalizedSettings: {
          dialoguePerformanceClipId: clipId,
          dialoguePerformanceLine: index,
          voiceId: line.sample.voiceId
        },
        displayName: `${clip.title} — dialogue ${index + 1} (${line.speaker})`
      })
      await assertCurrentVoices()
      const revisionId = await this.submitAndWait(projectId, request)
      const path = this.options.media.getRevisionFile(projectId, revisionId).absolutePath
      const measured = await probeMedia(path)
      if (
        measured.kind !== 'audio' ||
        !measured.durationSeconds ||
        !Number.isFinite(measured.durationSeconds)
      )
        throw new Error(`Unmeasurable audio for dialogue line ${index + 1} (${line.speaker})`)
      segments.push({
        speaker: line.speaker,
        text: line.text,
        durationSeconds: measured.durationSeconds,
        revisionId,
        path
      })
    }
    const scene = snapshot.scenes.find((item) => item.id === slot.sceneId)
    const act = snapshot.acts.find((item) => item.id === scene?.actId)
    const defaults = resolveEffectiveDefaults([
      snapshot.project.defaultSettings,
      act?.defaultSettings ?? {},
      scene?.defaultSettings ?? {},
      slot.defaultSettings
    ])
    let timing: ReturnType<typeof referenceTiming>
    try {
      timing = referenceTiming(Math.max(5, defaults.durationSeconds ?? 5), segments)
    } catch (error) {
      if (error instanceof Error && error.message.includes('exceeds 15 seconds'))
        return fallback(error.message)
      throw error
    }
    const tempRoot = join(projectPath, 'temp')
    await mkdir(tempRoot, { recursive: true })
    const temp = await mkdtemp(join(tempRoot, 'dialogue-performance-'))
    try {
      const output = join(temp, 'performance.wav')
      const filters = timing.intervals.map(
        (line, index) =>
          `[${index}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,adelay=${Math.round(line.startSeconds * 1000)}:all=1[a${index}]`
      )
      filters.push(
        timing.intervals.map((_, index) => `[a${index}]`).join('') +
          `amix=inputs=${segments.length}:normalize=0,apad=whole_dur=${timing.durationSeconds}[out]`
      )
      await runFfmpeg([
        '-v',
        'error',
        '-y',
        ...segments.flatMap((segment) => ['-i', segment.path]),
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[out]',
        '-c:a',
        'pcm_s16le',
        output
      ])
      await assertCurrentVoices()
      const ingested = await this.options.media.ingestGenerated(
        projectId,
        output,
        `${clip.title} — dialogue performance`,
        {
          jobId,
          kind: 'dialogue-performance',
          clipId,
          timing,
          sourceRevisionIds: segments.map((segment) => segment.revisionId),
          lines: content,
          notes
        }
      )
      if (notes.length)
        this.options.logger.warn('Dialogue performance preparation notes', {
          projectId,
          clipId,
          notes
        })
      return {
        status: 'ready',
        performance: dialoguePerformanceSchema.parse({
          revisionId: ingested.revision.id,
          ...timing
        }),
        ...(notes.length ? { reason: notes.join('; ') } : {})
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  private speechRoute(
    profile: VoiceWithRevisions,
    sampleSeconds: number | null
  ): { familyId: string; voiceId?: string; presetVoice?: string; note?: string } | null {
    const revision = profile.revisions.find((item) => item.id === profile.voice.activeRevisionId)
    if (!revision) return null
    const families = this.options.catalog
      .listFamilies()
      .filter((family) => family.enabled)
      .sort(
        (a, b) =>
          Number(b.id === revision.modelFamilyId) - Number(a.id === revision.modelFamilyId) ||
          a.key.localeCompare(b.key)
      )
    for (const family of families) {
      const endpoint = family.endpoints.find(
        (item) => item.capability === 'text-to-speech' && item.status === 'active'
      )
      if (!endpoint) continue
      const { controls } = this.options.catalog.getEndpointMapping(endpoint.endpointId)
      if (!controls.some((item) => item.control === 'text' || item.control === 'prompt')) continue
      if (
        revision.source === 'preset' &&
        family.id === revision.modelFamilyId &&
        revision.providerVoiceId &&
        controls.some((item) => item.control === 'voicePreset')
      )
        return { familyId: family.id, presetVoice: revision.providerVoiceId }
      const clone = cloneToSpeechFor(endpoint.endpointId)
      if (
        clone?.minSampleSeconds &&
        (sampleSeconds === null || sampleSeconds < clone.minSampleSeconds)
      )
        continue
      if (!clone && !controls.some((item) => item.control === 'voiceSample')) continue
      return {
        familyId: family.id,
        voiceId: profile.voice.id,
        ...(family.id !== revision.modelFamilyId
          ? {
              note: `using ${family.displayName} to speak the assigned voice sample${revision.modelFamilyId ? ' (the original voice model cannot synthesize this sample)' : ''}`
            }
          : {})
      }
    }
    return null
  }

  private async submitAndWait(
    projectId: string,
    request: SubmitGenerationRequest
  ): Promise<string> {
    const job = this.options.generation.submit(request)
    while (true) {
      const current = this.options.generation.get(projectId, job.id)
      if (current.state === 'failed' || current.state === 'cancelled')
        throw new Error(`Dialogue TTS ${current.state}: ${current.errorMessage ?? job.id}`)
      if (current.state === 'succeeded') {
        const revision = this.options.media.findGeneratedRevisionByJobId(projectId, job.id)
        if (!revision) throw new Error(`Dialogue TTS job ${job.id} has no generated audio revision`)
        return revision.id
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
}
