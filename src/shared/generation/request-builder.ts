import type { ProjectSnapshot, ClipSlot } from '@shared/domain/hierarchy'
import { documentIsEmpty, type MentionDocument } from '@shared/domain/mention-document'
import {
  isReservedSpeakerLabel,
  spokenLines,
  speakingCharacters
} from '@shared/domain/dialogue-text'
import type { DialoguePerformance } from '@shared/domain/dialogue-performance'
import type { EntityWithViews } from '@shared/domain/entities'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { referenceLabelStyle } from '@shared/catalog/reference-labels'
import { referenceAppendixLines } from '@shared/catalog/reference-appendix'
import { familyStyleTrigger } from '@shared/catalog/family-style'
import { loraExtraInputs } from '@shared/catalog/custom-lora'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import { createProviderInput, type MappingControl } from './provider-input'
import {
  candidatesFromLayers,
  mentionCandidateId,
  renderDocument,
  resolveEffectivePrompt,
  resolveEffectiveReferences,
  type EntityLookup,
  type PromptLayerInput
} from '@shared/prompting/resolve'
import {
  selectVoiceReferences,
  voiceReferenceInstruction,
  type SelectedVoiceReference,
  type VoiceSampleCandidate
} from '@shared/prompting/voice-references'

// Builds the durable generation request for a clip slot (spec §8.1):
// resolve inherited prompt layers + references, pick the endpoint by
// capability from available inputs, map to provider input, and carry full
// provenance. Pure — media URLs are resolved by the queue's upload step.

export interface BuildContext {
  snapshot: ProjectSnapshot
  entities: EntityWithViews[]
  family: FamilyWithEndpoints
  /** endpoint chosen by the main process (resolveEndpointForRequest) */
  endpoint: { endpointId: string; capability: string }
  /** control mapping for that endpoint (from getEndpointControls) */
  controls: MappingControl[]
  mediaKind: 'video' | 'image' | 'audio'
  slot: ClipSlot
  /** Bindings/mention refs unchecked in the composer — excluded from this
   *  generation only (mentions via mentionCandidateId). */
  excludedBindingIds?: ReadonlySet<string>
  /** Inherited prompt layers (project/act/scene ownerIds) toggled off for this
   *  generation — their text AND their mentions are dropped. Clip always sends. */
  excludedLayerOwnerIds?: ReadonlySet<string>
  /** 'clip' limits reference IMAGES to the clip's own bindings and the clip
   *  layer's mentions; inherited layers still contribute prompt text. Used by
   *  storyboard video gen, where project/act style boards confuse the model.
   *  Default 'all' (Gen Space composer behavior). */
  referenceScope?: 'all' | 'clip'
  /** Composer document; empty/null falls back to the slot's stored prompt. */
  userDocument: MentionDocument | null
  /** Voice-library samples by character id. An @mentioned character with a
   *  sample gets it attached as reference audio when the endpoint takes one
   *  (Minimax h3); omit to attach none. */
  voiceSamplesByCharacterId?: ReadonlyMap<
    string,
    { voiceName: string; revisionId: string; durationSeconds: number | null }
  >
  /** The clip's screenplay dialogue, when the caller knows it (storyboard video
   *  gen does; the Gen Space composer has no dialogue field, so speech is read
   *  out of the prompt prose instead). Gates voice references — see below. */
  dialogueText?: string | null
  /** Complete, ordered spoken performance prepared from the cast voices. */
  dialoguePerformance?: DialoguePerformance
  settings: {
    durationSeconds?: number
    resolution?: string
    aspectRatio?: string
    fps?: number
    seed?: number
  }
  projectName: string
}

export function entityLookupsFrom(entities: EntityWithViews[]): Map<string, EntityLookup> {
  return new Map(
    entities.map((e) => [
      e.entity.id,
      {
        id: e.entity.id,
        type: e.entity.type,
        name: e.entity.name,
        description: e.entity.description,
        defaultViewId: e.entity.defaultViewId,
        views: e.views.map((v) => ({
          id: v.id,
          label: v.label,
          activeRevisionId: v.activeRevisionId,
          metadata: v.metadata
        }))
      }
    ])
  )
}

export function buildGenerationRequest(ctx: BuildContext): {
  request: SubmitGenerationRequest
  omittedReferences: number
  /** Attached voice samples, and the ones that could not travel (with reasons). */
  voiceReferences: ReturnType<typeof selectVoiceReferences>
  /** Locations whose view image the clip's own still stood in for. Reported,
   *  never silently dropped (spec §12). */
  supersededLocations: string[]
  performanceAttached: boolean
  performanceWarnings: string[]
  raisedDurations: Array<{ fromSeconds: number | null; toSeconds: number }>
} {
  const { snapshot, slot } = ctx
  const scene = snapshot.scenes.find((s) => s.id === slot.sceneId)
  const act = scene ? snapshot.acts.find((a) => a.id === scene.actId) : undefined
  const lookups = entityLookupsFrom(ctx.entities)
  const clipDocument =
    ctx.userDocument && !documentIsEmpty(ctx.userDocument) ? ctx.userDocument : slot.promptDocument
  const clipOnlyReferences = ctx.referenceScope === 'clip'

  // Prompt layers: project → act → scene → clip for the composer; clip scope
  // (storyboard video gen) sends only project style + the clip itself — act
  // and scene synopses are narration, not visual direction, and derail the
  // video model.
  // Style-LoRA families replace the project's prose style with the trained
  // trigger phrase — prose + LoRA double-applies the look (family-style.ts).
  // Custom LoRA families carry their trigger in DB config; shipped style
  // families (if any return) keep the static registry.
  const styleTrigger = ctx.family.loraConfig?.triggerPhrase ?? familyStyleTrigger(ctx.family.key)
  const layers: PromptLayerInput[] = [
    {
      ownerType: 'project',
      ownerId: snapshot.project.id,
      label: 'Project',
      document: styleTrigger
        ? { version: 1, nodes: [{ type: 'text', text: styleTrigger }] }
        : snapshot.project.promptDocument
    },
    ...(act && !clipOnlyReferences
      ? [
          {
            ownerType: 'act' as const,
            ownerId: act.id,
            label: act.name,
            document: act.promptDocument
          }
        ]
      : []),
    ...(scene && !clipOnlyReferences
      ? [
          {
            ownerType: 'scene' as const,
            ownerId: scene.id,
            label: scene.name,
            document: scene.promptDocument
          }
        ]
      : []),
    {
      ownerType: 'clip',
      ownerId: slot.id,
      label: slot.name || 'Clip',
      document: clipDocument
    }
  ]
  const activeLayers = layers.filter(
    (l) => l.ownerType === 'clip' || !ctx.excludedLayerOwnerIds?.has(l.ownerId)
  )
  const resolved = resolveEffectivePrompt(activeLayers, lookups)

  // References: explicit bindings per level + mention-derived refs.
  const bindingsFor = (ownerType: 'project' | 'act' | 'scene' | 'clip', ownerId: string) => ({
    ownerType,
    bindings: snapshot.referenceBindings.filter(
      (b) => b.ownerId === ownerId && !ctx.excludedBindingIds?.has(b.id)
    )
  })
  const mentionSource = clipOnlyReferences
    ? renderDocument(clipDocument, lookups).mentions
    : resolved.mentions

  // A LOCATION's view image earns its place when generating the clip's still —
  // that is where the place and the style get established. Once that still
  // exists it IS the location, in-scene and in-style, and shipping the location
  // view alongside it to the video model sends a second, competing look (the
  // shop's exterior "Main" view against an interior counter two-shot). Drop it
  // from video references, but only when the clip actually has its own
  // first-frame still to stand in for it — with no still, that view is the only
  // visual anchor the place has. The name still renders as prose either way.
  const hasClipFirstFrame = snapshot.referenceBindings.some(
    (b) => b.ownerId === slot.id && b.role === 'first-frame' && !ctx.excludedBindingIds?.has(b.id)
  )
  const supersededLocations: string[] = []
  const mentionRefs = mentionSource
    .filter((m) => m.revisionId !== null)
    .filter((m) => !ctx.excludedBindingIds?.has(mentionCandidateId(m.entityId, m.viewId)))
    .filter((m) => {
      if (!clipOnlyReferences || !hasClipFirstFrame || m.entityType !== 'location') return true
      if (!supersededLocations.includes(m.entityName)) supersededLocations.push(m.entityName)
      return false
    })
    .map((m) => ({
      ownerType: 'clip' as const,
      entityType: m.entityType,
      entityId: m.entityId,
      viewId: m.viewId,
      revisionId: m.revisionId as string
    }))
  const candidates = candidatesFromLayers({
    bindingsByOwner: clipOnlyReferences
      ? [bindingsFor('clip', slot.id)]
      : [
          bindingsFor('clip', slot.id),
          ...(scene ? [bindingsFor('scene', scene.id)] : []),
          ...(act ? [bindingsFor('act', act.id)] : []),
          bindingsFor('project', snapshot.project.id)
        ],
    mentionRefs
  })

  const builder = createProviderInput(
    ctx.controls,
    ctx.endpoint.endpointId,
    ctx.family.loraConfig ? loraExtraInputs(ctx.family.loraConfig) : undefined
  )
  const { controlFor } = builder
  const refControl = controlFor('referenceImages')
  const supportsFirstFrame = Boolean(controlFor('firstFrameImage'))

  // Reference-to-video endpoints (e.g. Seedance) take ALL images in one array
  // and no dedicated first-frame input. Rather than dropping the storyboard
  // first-frame there, demote it to the FIRST reference image and tell the
  // model to open on it.
  let demotedFirstFrameRevisionId: string | null = null
  const effectiveCandidates =
    clipOnlyReferences && !supportsFirstFrame && refControl?.schemaType === 'array'
      ? candidates.map((c) => {
          if (c.binding.role !== 'first-frame' || c.binding.ownerType !== 'clip') return c
          demotedFirstFrameRevisionId = c.binding.assetRevisionId
          return { ...c, binding: { ...c.binding, role: 'general' as const } }
        })
      : candidates
  const references = resolveEffectiveReferences(effectiveCandidates, {
    maxReferences: refControl ? (refControl.maxItems ?? 8) : 0,
    supportsFirstFrame,
    supportsLastFrame: Boolean(controlFor('lastFrameImage')),
    supportsSourceVideo: Boolean(controlFor('referenceVideo')),
    supportsSourceAudio: Boolean(controlFor('sourceAudio')),
    unsupportedRoles: refControl ? [] : ['style', 'character', 'location', 'general']
  })

  // The submitted general references (in image-array upload order) get stable
  // 1-based numbers so the prompt can address them by index. The token syntax
  // is per-family (referenceLabelStyle): Seedance wants #ImageN, MiniMax H3
  // wants "Image N". Mentions whose view image is uploaded render as
  // "Name (<token>)" instead of prose; their description travels once via the
  // reference appendix rather than repeating inline.
  const dedicated = new Set(
    [references.firstFrame, references.lastFrame, references.sourceVideo, references.sourceAudio]
      .filter(Boolean)
      .map((r) => r as NonNullable<typeof r>)
  )
  const imageArrayRefs = references.submitted.filter((r) => !dedicated.has(r))
  const imageIndexByRevision = new Map<string, number>()
  if (refControl?.schemaType === 'array') {
    imageArrayRefs.forEach((r, i) => {
      if (!imageIndexByRevision.has(r.binding.assetRevisionId)) {
        imageIndexByRevision.set(r.binding.assetRevisionId, i + 1)
      }
    })
  }
  // A LoRA family only restyles its base model — prompt conventions
  // (#ImageN vs Image N) follow the BASE's key.
  const labelStyle = referenceLabelStyle(ctx.family.loraConfig?.labelKey ?? ctx.family.key)

  // Voice references: @mentioned CHARACTERS that have a voice sample, in mention
  // order — but ONLY on a clip that actually speaks.
  //
  // A voice sample is not passive metadata: to the video model it is an
  // instruction, so attaching one to a silent shot makes the character talk.
  // Field hit: a dolly-zoom onto a face with no dialogue had the character start
  // speaking, purely because he was @mentioned. Speech is read from the clip's
  // dialogue column or <d> spans in the prose. Quoted prose is too ambiguous:
  // signs and titles otherwise make silent clips carry voices.
  const audioControl = controlFor('referenceAudio')
  const performance = audioControl ? ctx.dialoguePerformance : undefined
  const performanceWarnings =
    ctx.dialoguePerformance && !audioControl
      ? [
          'Complete dialogue performance could not attach: this endpoint takes no reference audio; using per-voice samples where supported.'
        ]
      : []
  const raisedDurations: Array<{ fromSeconds: number | null; toSeconds: number }> = []
  const settings = { ...ctx.settings }
  if (performance) {
    const durationControl = controlFor('durationSeconds')
    if (!durationControl) {
      throw Error(
        'Complete dialogue performance requires an endpoint with a duration control to preserve the full recording'
      )
    }
    const originalDuration = settings.durationSeconds
    let duration = Math.max(
      originalDuration ?? 0,
      performance.durationSeconds,
      durationControl.minimum ?? 0
    )
    if (durationControl.maximum !== undefined)
      duration = Math.min(duration, durationControl.maximum)
    if (durationControl.enumValues?.length) {
      const allowed = durationControl.enumValues
        .map(Number)
        .filter(
          (value) =>
            Number.isFinite(value) &&
            value >= performance.durationSeconds &&
            (durationControl.minimum === undefined || value >= durationControl.minimum) &&
            (durationControl.maximum === undefined || value <= durationControl.maximum)
        )
        .sort((a, b) => a - b)
      duration = allowed.find((value) => value >= duration) ?? allowed.at(-1) ?? Number.NaN
    }
    if (!Number.isFinite(duration) || duration < performance.durationSeconds) {
      throw Error(
        `Complete dialogue performance needs ${performance.durationSeconds} seconds, exceeding this endpoint's supported duration; the full recording cannot be preserved`
      )
    }
    if (originalDuration === undefined || duration > originalDuration) {
      raisedDurations.push({ fromSeconds: originalDuration ?? null, toSeconds: duration })
    } else if (duration < originalDuration) {
      performanceWarnings.push(
        `Requested duration fitted from ${originalDuration} to ${duration} seconds for this endpoint; the complete ${performance.durationSeconds}-second dialogue performance is preserved.`
      )
    }
    settings.durationSeconds = duration
  }
  const clipProse = renderDocument(clipDocument, lookups).text
  const detectedSpeech = spokenLines(ctx.dialogueText ?? null, clipProse, {
    quotedProse: 'reject'
  })
  const speech = detectedSpeech.filter(
    (line) => !line.speaker || !isReservedSpeakerLabel(line.speaker)
  )
  const reservedSpeechOnly = detectedSpeech.length > 0 && speech.length === 0
  const quotedProseOnly =
    detectedSpeech.length === 0 && spokenLines(ctx.dialogueText ?? null, clipProse).length > 0
  const mentionedCharacterNames = mentionSource
    .filter((m) => m.entityType === 'character')
    .map((m) => m.entityName)
  // Null = "cannot tell who speaks" (no labels, or none match a mentioned
  // character) ⇒ send every mentioned character rather than guess them all away.
  const speakers = speakingCharacters(
    ctx.dialogueText ?? null,
    clipProse,
    mentionedCharacterNames,
    { quotedProse: 'reject' }
  )
  const voiceCandidates: VoiceSampleCandidate[] = []
  const silentDrops: Array<{ candidate: VoiceSampleCandidate; reason: string }> = []
  if (!performance && ctx.voiceSamplesByCharacterId?.size) {
    const seenCharacters = new Set<string>()
    for (const mention of mentionSource) {
      if (mention.entityType !== 'character' || seenCharacters.has(mention.entityId)) continue
      const sample = ctx.voiceSamplesByCharacterId.get(mention.entityId)
      if (!sample) continue
      seenCharacters.add(mention.entityId)
      const candidate: VoiceSampleCandidate = {
        characterId: mention.entityId,
        characterName: mention.entityName,
        voiceName: sample.voiceName,
        revisionId: sample.revisionId,
        durationSeconds: sample.durationSeconds
      }
      if (speech.length === 0) {
        silentDrops.push({
          candidate,
          reason: reservedSpeechOnly
            ? "NARRATOR/V.O. lines are not on-camera speech — move them to the clip's Inner voice field"
            : quotedProseOnly
              ? 'only quoted prose was found — add a dialogue line or <d>…</d> span to attach voices'
              : 'nothing is spoken in this clip, so a voice would only make them talk'
        })
        continue
      }
      if (speakers && !speakers.has(mention.entityName)) {
        silentDrops.push({
          candidate,
          reason: 'they have no dialogue line in this clip'
        })
        continue
      }
      voiceCandidates.push(candidate)
    }
  }
  const selection = performance
    ? { selected: [], dropped: [] }
    : selectVoiceReferences(voiceCandidates, {
        supported: Boolean(audioControl),
        hasVisualReference:
          imageArrayRefs.length > 0 ||
          Boolean(references.firstFrame) ||
          Boolean(references.sourceVideo),
        ...(audioControl?.maxItems !== undefined
          ? { limits: { maxClips: audioControl.maxItems } }
          : {})
      })
  // Merged so a skipped voice is always reported, never silently absent.
  const voices = {
    selected: selection.selected,
    dropped: [...silentDrops, ...selection.dropped]
  }
  const voiceByCharacterId = new Map<string, SelectedVoiceReference>(
    voices.selected.map((item) => [item.characterId, item])
  )

  const labeler =
    imageIndexByRevision.size > 0 || voiceByCharacterId.size > 0
      ? (m: { entityId: string; revisionId: string | null; entityName: string }) => {
          const tokens: string[] = []
          const imageIndex = m.revisionId ? imageIndexByRevision.get(m.revisionId) : undefined
          if (imageIndex !== undefined) tokens.push(labelStyle.token(imageIndex))
          const voice = voiceByCharacterId.get(m.entityId)
          if (voice) tokens.push(labelStyle.audioToken(voice.index))
          return tokens.length > 0 ? `${m.entityName} (${tokens.join(', ')})` : undefined
        }
      : undefined
  const finalResolved = labeler ? resolveEffectivePrompt(activeLayers, lookups, labeler) : resolved
  const mentionedRevisionIds = new Set(
    mentionSource.flatMap((mention) => (mention.revisionId ? [mention.revisionId] : []))
  )
  const entityNameById = new Map(ctx.entities.map(({ entity }) => [entity.id, entity.name]))
  const entityDescriptionById = new Map(
    ctx.entities.map(({ entity }) => [entity.id, entity.description])
  )
  const demotedFirstFrameIndex = demotedFirstFrameRevisionId
    ? imageIndexByRevision.get(demotedFirstFrameRevisionId)
    : undefined
  const performanceTrailers = performance
    ? [
        `${labelStyle.audioToken(1)} is the COMPLETE spoken dialogue performance for this shot, in order. It is not an unrelated voice audition. Audio treatment: audio reuse. ${labelStyle.audioToken(1)}: fully_copy — reproduce its entire spoken performance once, preserving each voice's identity, words, pronunciation, pace, inflection, pauses, and timing of the original recording. Begin the recording at the start of this shot.`,
        ...performance.intervals.map(
          (interval) =>
            `From ${interval.startSeconds.toFixed(3)} to ${interval.endSeconds.toFixed(3)} seconds ${interval.speaker} says exactly: <d>[English] ${interval.text}</d>.`
        ),
        `From ${(performance.intervals.at(-1)?.endSeconds ?? 0).toFixed(3)} seconds to the end, all mouths stay closed while the characters hold the scene. No additional speech, no repetition, no narrator, no inner monologue, no other speaker, and no subtitles. Preserve the supplied audio and silence.`
      ]
    : []
  const trailers = [
    ...performanceTrailers,
    ...(demotedFirstFrameIndex !== undefined
      ? [labelStyle.firstFrameInstruction(demotedFirstFrameIndex)]
      : []),
    ...(voices.selected.length > 0
      ? [voiceReferenceInstruction(voices.selected, labelStyle.audioToken)]
      : []),
    ...referenceAppendixLines({
      // The demoted first frame already has its own dedicated trailer above.
      candidates: imageArrayRefs.filter(
        (c) => c.binding.assetRevisionId !== demotedFirstFrameRevisionId
      ),
      imageIndexByRevision,
      labelStyle,
      entityNameById,
      entityDescriptionById,
      mentionedRevisionIds
    })
  ]
  const effectivePrompt = [finalResolved.effectivePrompt, ...trailers].join('\n\n')

  // Provider input skeleton from mapped controls + uploads for local media.
  // Endpoint extras go FIRST so a real mapped control always wins (they carry
  // REQUIRED inputs the control model can't express — e.g. the h3 LoRA weights).
  const promptControl = controlFor('prompt') ?? controlFor('text')
  if (promptControl) builder.setControl(promptControl.control, effectivePrompt)
  // Coerce values to the endpoint's declared schema type — a string-enum
  // duration must be sent as "5", not 5, or fal rejects with a 422.
  builder.setControl('durationSeconds', settings.durationSeconds)
  builder.setControl('resolution', ctx.settings.resolution)
  builder.setControl('aspectRatio', ctx.settings.aspectRatio)
  builder.setControl('fps', ctx.settings.fps)
  builder.setControl('seed', ctx.settings.seed)

  // Uploads reference revisions by id — the queue resolves local paths in main
  // (the sandboxed renderer never sees absolute filesystem paths). Array-typed
  // controls take `path[]` append semantics; scalar controls a single set.
  if (references.firstFrame)
    builder.pushUpload('firstFrameImage', references.firstFrame.binding.assetRevisionId)
  if (references.lastFrame)
    builder.pushUpload('lastFrameImage', references.lastFrame.binding.assetRevisionId)
  if (references.sourceVideo)
    builder.pushUpload('referenceVideo', references.sourceVideo.binding.assetRevisionId)
  if (references.sourceAudio)
    builder.pushUpload('sourceAudio', references.sourceAudio.binding.assetRevisionId)
  for (const ref of references.submitted) {
    if (
      ref === references.firstFrame ||
      ref === references.lastFrame ||
      ref === references.sourceVideo ||
      ref === references.sourceAudio
    )
      continue
    builder.pushUpload('referenceImages', ref.binding.assetRevisionId)
  }
  // Reference audio goes last so its upload order matches the Audio N indices
  // the prompt was just labeled with.
  if (performance) builder.pushUpload('referenceAudio', performance.revisionId)
  for (const voice of voices.selected) builder.pushUpload('referenceAudio', voice.revisionId)

  const clipLabel = renderDocument(clipDocument, lookups).text

  const request: SubmitGenerationRequest = {
    projectId: snapshot.project.id,
    ownerType: 'clip',
    ownerId: slot.id,
    mediaKind: ctx.mediaKind,
    familyId: ctx.family.id,
    endpointId: ctx.endpoint.endpointId,
    capability: ctx.endpoint.capability,
    providerInput: builder.input,
    uploads: builder.uploads,
    provenance: {
      promptLayers: finalResolved.layers,
      effectivePrompt,
      referenceRevisionIds: [
        ...references.submitted.map((r) => r.binding.assetRevisionId),
        ...voices.selected.map((v) => v.revisionId),
        ...(performance ? [performance.revisionId] : [])
      ],
      normalizedSettings: {
        ...settings,
        mediaKind: ctx.mediaKind,
        ...(performance
          ? {
              dialoguePerformance: {
                revisionId: performance.revisionId,
                durationSeconds: performance.durationSeconds
              }
            }
          : {})
      },
      ...(ctx.settings.seed !== undefined ? { seed: ctx.settings.seed } : {})
    },
    displayName: `${ctx.projectName} — ${clipLabel.slice(0, 60) || slot.name || 'clip'}`,
    attachToSlot: true
  }

  return {
    request,
    omittedReferences: references.omitted.length,
    voiceReferences: voices,
    supersededLocations,
    performanceAttached: Boolean(performance),
    performanceWarnings,
    raisedDurations
  }
}
