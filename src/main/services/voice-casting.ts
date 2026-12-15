import { onboardingStateSchema, type VoiceProfileHint } from '@shared/domain/onboarding'
import { isReservedSpeakerLabel, normalizeName, spokenLines } from '@shared/domain/dialogue-text'
import { DEFAULT_STORYBOARD_MODEL } from '@shared/domain/storyboard'
import {
  llmVoiceCastingSchema,
  type LlmVoiceCasting,
  type VoiceWithRevisions
} from '@shared/domain/voices'
import type { Logger } from './logger'
import type { ProjectSessionService } from './project-session'
import { parseJson, type StoryboardLlm } from './storyboard/llm'
import type { VoiceService } from './voices'
import type { GenerationQueue } from '../generation/queue'
import type { ProductionOperationsService } from './production-operations'
import { AppError } from '@shared/ipc/envelope'
import { defaultVoiceSampleText } from '@shared/domain/voices'

const STORY_PROMPT_LIMIT = 4_000

interface CharacterCandidate {
  id: string
  name: string
  description: string
  voiceProfile: VoiceProfileHint | null
}

interface CharacterRow {
  id: string
  name: string
  description: string
}

interface ClipSpeechRow {
  dialogue: string | null
  monologue: string | null
  video_prompt: string
}

interface OnboardingRow {
  story: string
  model_id: string
  state: string
}

interface StorySourceRow {
  story: string
  model_id: string
}

interface NamedItem {
  id: string
  name: string
}

export interface VoiceCastingPlanEntry {
  characterId: string
  characterName: string
  choice: 'existing' | 'design'
  voiceId?: string
  voiceName?: string
  designPrompt?: string
  rationale: string
}

export interface VoiceCastingSkippedEntry {
  characterName: string
  reason: string
}

export interface VoiceCastingResult {
  plan: VoiceCastingPlanEntry[]
  skipped: VoiceCastingSkippedEntry[]
}

interface VoiceCastingLlm {
  submitJsonWithRetry<T>(
    modelId: string,
    systemPrompt: string,
    userPrompt: string,
    parse: (raw: string) => { success: true; data: T } | { success: false; error: string },
    opts?: {
      temperature?: number
      maxTokens?: number
      timeoutMs?: number
      attempts?: number
      onSubmitted?: (requestId: string) => void
    }
  ): Promise<{
    data: T
    rawOutput: string
    usage: { inputTokens: number | null; outputTokens: number | null }
  }>
}

export interface VoiceCastingServiceOptions {
  session: ProjectSessionService
  voices: Pick<VoiceService, 'list'>
  llm: VoiceCastingLlm | StoryboardLlm
  logger: Pick<Logger, 'warn' | 'debug'>
  application?: {
    voices: VoiceService
    generation: GenerationQueue
    operations: ProductionOperationsService
  }
}

export interface ApplyVoiceCastingInput {
  projectId: string
  characterId: string
  choice: 'existing' | 'design'
  voiceId?: string
  voiceName?: string
  designPrompt?: string
  familyId?: string
  sampleText?: string
  rationale: string
}

export function resolveUniqueName<T extends NamedItem>(
  requestedName: string,
  items: readonly T[]
): { item: T | null; reason: string | null } {
  const requested = normalizeName(requestedName)
  if (!requested) return { item: null, reason: 'name is empty after normalization' }
  const exact = items.filter(({ name }) => normalizeName(name) === requested)
  if (exact.length === 1) return { item: exact[0]!, reason: null }
  if (exact.length > 1) return { item: null, reason: `name matches ${exact.length} items exactly` }
  const contained = items.filter(({ name }) => {
    const candidate = normalizeName(name)
    return candidate.length > 0 && (candidate.includes(requested) || requested.includes(candidate))
  })
  if (contained.length === 1) return { item: contained[0]!, reason: null }
  if (contained.length > 1) {
    return { item: null, reason: `name ambiguously matches ${contained.length} items` }
  }
  return { item: null, reason: 'name does not match any item' }
}

export function deriveSpeakingCharacterIds(
  characters: readonly NamedItem[],
  clips: readonly ClipSpeechRow[],
  approvedSpeakingEntityIds: ReadonlySet<string>
): Set<string> {
  const result = new Set(approvedSpeakingEntityIds)
  const resolveLabel = (label: string | null): void => {
    if (!label || isReservedSpeakerLabel(label)) return
    const resolved = resolveUniqueName(label, characters)
    if (resolved.item) result.add(resolved.item.id)
  }
  for (const clip of clips) {
    for (const line of spokenLines(clip.dialogue, clip.video_prompt, { quotedProse: 'reject' })) {
      resolveLabel(line.speaker)
    }
    const firstLine = clip.monologue?.trim().split('\n', 1)[0] ?? ''
    const monologueLine = spokenLines(firstLine, '', { quotedProse: 'reject' })[0]
    resolveLabel(monologueLine?.speaker ?? null)
  }
  return result
}

export function selectVoiceCastingCandidates(
  characters: readonly CharacterCandidate[],
  speakingIds: ReadonlySet<string>,
  assignedIds: ReadonlySet<string>,
  explicitIds?: readonly string[]
): { candidates: CharacterCandidate[]; skipped: VoiceCastingSkippedEntry[] } {
  const byId = new Map(characters.map((character) => [character.id, character]))
  const requested = explicitIds
    ? [...new Set(explicitIds)].map((id) => ({ id, character: byId.get(id) ?? null }))
    : characters
        .filter(({ id }) => speakingIds.has(id))
        .map((character) => ({
          id: character.id,
          character
        }))
  const skipped: VoiceCastingSkippedEntry[] = []
  const candidates: CharacterCandidate[] = []
  for (const { id, character } of requested) {
    if (!character) {
      skipped.push({ characterName: id, reason: 'character was not found in this project' })
    } else if (assignedIds.has(character.id)) {
      if (explicitIds) {
        skipped.push({ characterName: character.name, reason: 'already has a voice' })
      }
    } else {
      candidates.push(character)
    }
  }
  return { candidates, skipped }
}

export function resolveVoiceCastingPlan(
  characters: readonly CharacterCandidate[],
  voices: readonly VoiceWithRevisions[],
  response: LlmVoiceCasting,
  initialSkipped: readonly VoiceCastingSkippedEntry[] = []
): VoiceCastingResult {
  const plan: VoiceCastingPlanEntry[] = []
  const skipped = [...initialSkipped]
  const resolvedCharacterIds = new Set<string>()
  const currentlyAssignedIds = new Set(voices.flatMap(({ voice }) => voice.assignedCharacterIds))
  const namedVoices = voices.map(({ voice }) => ({ id: voice.id, name: voice.name }))
  for (const casting of response.castings) {
    const characterMatch = resolveUniqueName(casting.characterName, characters)
    if (!characterMatch.item) {
      skipped.push({
        characterName: casting.characterName,
        reason: `could not resolve character: ${characterMatch.reason}`
      })
      continue
    }
    const character = characterMatch.item
    if (resolvedCharacterIds.has(character.id)) {
      skipped.push({ characterName: character.name, reason: 'LLM returned a duplicate casting' })
      continue
    }
    resolvedCharacterIds.add(character.id)
    if (currentlyAssignedIds.has(character.id)) {
      skipped.push({ characterName: character.name, reason: 'already has a voice' })
      continue
    }
    if (casting.choice === 'existing') {
      const voiceMatch = resolveUniqueName(casting.voiceName ?? '', namedVoices)
      if (!voiceMatch.item) {
        skipped.push({
          characterName: character.name,
          reason: `could not resolve voice "${casting.voiceName ?? ''}": ${voiceMatch.reason}`
        })
        continue
      }
      plan.push({
        characterId: character.id,
        characterName: character.name,
        choice: 'existing',
        voiceId: voiceMatch.item.id,
        voiceName: voiceMatch.item.name,
        rationale: casting.rationale.trim()
      })
    } else {
      plan.push({
        characterId: character.id,
        characterName: character.name,
        choice: 'design',
        designPrompt: casting.designPrompt!.trim(),
        rationale: casting.rationale.trim()
      })
    }
  }
  for (const character of characters) {
    if (!resolvedCharacterIds.has(character.id)) {
      skipped.push({ characterName: character.name, reason: 'LLM returned no casting' })
    }
  }
  return { plan, skipped }
}

export class VoiceCastingService {
  constructor(private readonly options: VoiceCastingServiceOptions) {}

  applyCasting(input: ApplyVoiceCastingInput): { voiceId: string; jobId: string | null } {
    const application = this.options.application
    if (!application) throw new AppError('CONFLICT', 'Voice casting application is unavailable')
    const { projectId, characterId } = input
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const character = db
      .prepare("SELECT name FROM entities WHERE id = ? AND project_id = ? AND type = 'character'")
      .get<{ name: string }>(characterId, projectId)
    if (!character) throw new AppError('NOT_FOUND', 'The character is no longer in this project')
    const normalized = {
      characterId,
      choice: input.choice,
      voiceId: input.voiceId ?? null,
      designPrompt: input.designPrompt?.trim() ?? null,
      familyId: input.familyId ?? null,
      sampleText: input.sampleText?.trim() ?? defaultVoiceSampleText(character.name),
      rationale: input.rationale.trim()
    }
    const previous = application.operations
      .list(projectId)
      .find(
        (operation) =>
          operation.kind === 'voice-casting-apply' &&
          operation.targetId === characterId &&
          operation.status === 'ready' &&
          JSON.stringify(operation.input) === JSON.stringify(normalized)
      )
    const assigned = this.options.voices
      .list(projectId)
      .find(({ voice }) => voice.assignedCharacterIds.includes(characterId))
    if (previous && assigned && assigned.voice.id === previous.result['voiceId']) {
      return {
        voiceId: assigned.voice.id,
        jobId: typeof previous.result['jobId'] === 'string' ? previous.result['jobId'] : null
      }
    }
    if (assigned)
      throw new AppError(
        'CONFLICT',
        'This character already has a voice. Review the current assignment before applying an older casting.'
      )
    if (!normalized.rationale)
      throw new AppError('INVALID_INPUT', 'A casting rationale is required')
    const operation = application.operations.start(projectId, {
      kind: 'voice-casting-apply',
      targetId: characterId,
      input: normalized
    })
    try {
      return db.transaction(() => {
        let voiceId = input.voiceId
        let jobId: string | null = null
        if (input.choice === 'design') {
          if (!input.familyId || !normalized.designPrompt)
            throw new AppError(
              'INVALID_INPUT',
              'Choose a voice-design model and describe the voice'
            )
          voiceId = application.voices.create(
            projectId,
            `${character.name} (auto)`,
            normalized.designPrompt
          ).voice.id
          const request = application.voices.prepareDesignJob(
            projectId,
            voiceId,
            input.familyId,
            normalized.designPrompt,
            normalized.sampleText
          )
          jobId = application.generation.submit(request).id
        } else if (!voiceId) throw new AppError('INVALID_INPUT', 'Choose an existing voice')
        application.voices.assignCharacter(projectId, voiceId!, characterId)
        const result = { voiceId: voiceId!, jobId }
        application.operations.update(projectId, operation.id, {
          status: 'ready',
          result: { ...result, rationale: normalized.rationale },
          jobIds: jobId ? [jobId] : []
        })
        return result
      })
    } catch (error) {
      application.operations.update(projectId, operation.id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
  }

  async proposeVoiceCasting(
    projectId: string,
    characterIds?: readonly string[]
  ): Promise<VoiceCastingResult> {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const characters = db
      .prepare(
        `SELECT id, name, description FROM entities
         WHERE project_id = ? AND type = 'character' ORDER BY created_at, id`
      )
      .all<CharacterRow>(projectId)
    const onboarding = db
      .prepare(
        `SELECT story, model_id, state FROM onboarding_sessions
         WHERE project_id = ?
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, id DESC
         LIMIT 1`
      )
      .get<OnboardingRow>(projectId)
    const proposalHints = new Map<string, VoiceProfileHint | null>()
    const approvedSpeakingIds = new Set<string>()
    let filmBible: unknown = null
    if (onboarding) {
      const parsed = onboardingStateSchema.safeParse(this.parseJson(onboarding.state))
      if (parsed.success) {
        filmBible = parsed.data.filmBible
        for (const proposal of parsed.data.characters) {
          if (proposal.status !== 'approved' || !proposal.entityId) continue
          proposalHints.set(proposal.entityId, proposal.voiceProfile)
          if (proposal.speaks) approvedSpeakingIds.add(proposal.entityId)
        }
      } else {
        this.options.logger.warn('Ignoring corrupt onboarding state while casting voices', {
          projectId,
          error: parsed.error.message
        })
      }
    }
    const enrichedCharacters: CharacterCandidate[] = characters.map((character) => ({
      ...character,
      voiceProfile: proposalHints.get(character.id) ?? null
    }))
    const voices = this.options.voices.list(projectId)
    const assignedIds = new Set(voices.flatMap(({ voice }) => voice.assignedCharacterIds))
    let speakingIds = approvedSpeakingIds
    if (!characterIds) {
      const clips = db
        .prepare(
          `SELECT c.dialogue, c.monologue, c.video_prompt
           FROM storyboard_clips c
           JOIN storyboard_scenes s ON s.id = c.scene_id
           JOIN storyboard_acts a ON a.id = s.act_id
           JOIN storyboard_drafts d ON d.id = a.draft_id
           WHERE d.project_id = ? AND d.status != 'archived'
           ORDER BY a.order_key, s.order_key, c.order_key, c.id`
        )
        .all<ClipSpeechRow>(projectId)
      speakingIds = deriveSpeakingCharacterIds(enrichedCharacters, clips, approvedSpeakingIds)
    }
    const selected = selectVoiceCastingCandidates(
      enrichedCharacters,
      speakingIds,
      assignedIds,
      characterIds
    )
    if (selected.candidates.length === 0) return { plan: [], skipped: selected.skipped }

    const storySource = this.storySource(db, projectId, onboarding)
    const prompt = this.buildPrompt(
      storySource.story,
      filmBible,
      selected.candidates,
      voices,
      characters
    )
    const operations = this.options.application?.operations
    const operation = operations?.start(projectId, {
      kind: 'voice-casting',
      targetId: (characterIds ?? []).slice().sort().join(',') || 'all',
      input: {
        modelId: storySource.modelId,
        ...prompt,
        characterIds: selected.candidates.map((character) => character.id)
      }
    })
    const rawOutputs: string[] = []
    const requestIds: string[] = []
    try {
      const response = await this.options.llm.submitJsonWithRetry<LlmVoiceCasting>(
        storySource.modelId,
        prompt.systemPrompt,
        prompt.userPrompt,
        (raw) => {
          rawOutputs.push(raw)
          if (operation) operations!.update(projectId, operation.id, { result: { rawOutputs } })
          return parseJson(raw, llmVoiceCastingSchema)
        },
        {
          temperature: 0.3,
          maxTokens: 4_000,
          onSubmitted: (requestId) => {
            requestIds.push(requestId)
            if (operation)
              operations!.update(projectId, operation.id, {
                status: 'running',
                jobIds: [...requestIds]
              })
          }
        }
      )
      // The LLM call can take minutes. Re-read before resolving so a manual pick made
      // while it was in flight cannot return as a stale auto-cast proposal.
      const currentVoices = this.options.voices.list(projectId)
      const result = resolveVoiceCastingPlan(
        selected.candidates,
        currentVoices,
        response.data,
        selected.skipped
      )
      this.options.logger.debug('Voice casting proposal resolved', {
        projectId,
        plannedCount: result.plan.length,
        skippedCount: result.skipped.length
      })
      if (operation)
        operations!.update(projectId, operation.id, {
          status: 'ready',
          result: { ...result, rawOutputs }
        })
      return result
    } catch (error) {
      if (operation)
        operations!.update(projectId, operation.id, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
          result: { rawOutputs }
        })
      throw error
    }
  }

  private storySource(
    db: ReturnType<ProjectSessionService['getOpenProjectContext']>['db'],
    projectId: string,
    onboarding: OnboardingRow | undefined
  ): { story: string; modelId: string } {
    if (onboarding) return { story: onboarding.story, modelId: onboarding.model_id }
    const draft = db
      .prepare(
        `SELECT source_story AS story, model_id FROM storyboard_drafts
         WHERE project_id = ? AND status != 'archived' ORDER BY updated_at DESC, id DESC LIMIT 1`
      )
      .get<StorySourceRow>(projectId)
    if (draft) return { story: draft.story, modelId: draft.model_id }
    const planning = db
      .prepare(
        `SELECT story, model_id FROM storyboard_planning_sessions
         WHERE project_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`
      )
      .get<StorySourceRow>(projectId)
    return {
      story: planning?.story ?? '',
      modelId: planning?.model_id ?? DEFAULT_STORYBOARD_MODEL
    }
  }

  private buildPrompt(
    story: string,
    filmBible: unknown,
    characters: readonly CharacterCandidate[],
    voices: readonly VoiceWithRevisions[],
    allCharacters: readonly CharacterRow[]
  ): { systemPrompt: string; userPrompt: string } {
    const characterNames = new Map(allCharacters.map(({ id, name }) => [id, name]))
    const availableVoices = voices.map(({ voice }) => ({
      name: voice.name,
      description: voice.description,
      assignedTo: voice.assignedCharacterIds.map((id) => characterNames.get(id) ?? id)
    }))
    const systemPrompt = `You are a film voice casting director. Return only JSON matching this shape:
{"castings":[{"characterName":"string","choice":"existing|design","voiceName":"string when existing","designPrompt":"string when design","rationale":"one sentence"}]}

Cast exactly one voice for every requested character. Use choice "existing" only when a genuinely fitting voice appears in the available voices list, copying its name exactly. A voice already assigned to another character may be reused only when it is clearly right, and the rationale must say that it is being reused. Otherwise choose "design" and write a production-ready voice-design prompt covering vocal qualities, age, gender presentation, accent, and energy. A design prompt must not contain the character's name. Every rationale must be one sentence tying the voice to the character's story role. Do not add characters or voices.`
    const storyContext = story.trim().slice(0, STORY_PROMPT_LIMIT)
    const userPrompt = `## Story synopsis / source
${storyContext || '(No story text is available; use the supplied character descriptions.)'}

## Film bible
${filmBible ? JSON.stringify(filmBible) : '(none)'}

## Requested characters
${JSON.stringify(
  characters.map(({ name, description, voiceProfile }) => ({
    name,
    description,
    voiceProfile
  }))
)}

## Available voices
${JSON.stringify(availableVoices)}

Return one casting entry per requested character and no others.`
    return { systemPrompt, userPrompt }
  }

  private parseJson(value: string): unknown {
    try {
      return JSON.parse(value) as unknown
    } catch {
      return null
    }
  }
}
