import type { ClipSlot, ProjectSnapshot } from '@shared/domain/hierarchy'
import { resolveEffectiveDefaults } from '@shared/domain/hierarchy'
import type { EntityWithViews } from '@shared/domain/entities'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { DialoguePerformance } from '@shared/domain/dialogue-performance'
import { appliedSlotPromptDocument, type StoryboardEntityTag } from '@shared/domain/storyboard'
import { renderDocument } from '@shared/prompting/resolve'
import { ipc } from '../../lib/ipc'
import type { IpcClient } from '@shared/ipc/schema'
import { buildGenerationRequest, entityLookupsFrom } from '@shared/generation/request-builder'

// Post-apply "generate video(s)" for storyboard-created slots: the exact
// Gen Space per-slot flow (effective defaults → endpoint resolution →
// buildGenerationRequest), looped with a controls cache. Slots without a
// resolvable video model are reported, never silently defaulted (spec §12).

/** Narrowed to what the drift check reads; StoryboardDraft satisfies it. */
interface DriftDraft {
  acts: Array<{
    scenes: Array<{
      clips: Array<{
        id: string
        title: string
        appliedSlotId: string | null
        videoPromptDocument: MentionDocument
        entityTags: StoryboardEntityTag[]
      }>
    }>
  }>
}

/**
 * Clips whose live slot does not hold what the board shows.
 *
 * The prompt that reaches fal is `slot.promptDocument`, several async hops
 * downstream of a keystroke (editor commit → clip.update → syncAppliedSlot →
 * snapshot refetch). This is the last line of defence before submitting: if a
 * clip we JUST committed still disagrees, the generation would run text the user
 * had already replaced — report it instead of generating (spec §12).
 *
 * `ownerIds` scopes the check to the clips this action committed. Unscoped it
 * would fire on legitimate divergence: the Gen Space inspector edits a slot's
 * prompt document directly and never touches the draft clip.
 */
export function findPromptDrift(input: {
  draft: DriftDraft
  slotById: Map<string, { promptDocument: MentionDocument }>
  ownerIds: string[]
}): Array<{ slotId: string; clipTitle: string }> {
  if (input.ownerIds.length === 0) return []
  const scope = new Set(input.ownerIds)
  const drifted: Array<{ slotId: string; clipTitle: string }> = []
  for (const act of input.draft.acts) {
    for (const scene of act.scenes) {
      for (const clip of scene.clips) {
        if (!scope.has(clip.id) || !clip.appliedSlotId) continue
        const slot = input.slotById.get(clip.appliedSlotId)
        if (!slot) continue
        const expected = JSON.stringify(appliedSlotPromptDocument(clip))
        if (JSON.stringify(slot.promptDocument) !== expected) {
          drifted.push({ slotId: clip.appliedSlotId, clipTitle: clip.title })
        }
      }
    }
  }
  return drifted
}

export interface VideoRequestOutcome {
  requests: SubmitGenerationRequest[]
  /** Slots that could not be built, with the visible reason. */
  skipped: Array<{ slotId: string; slotName: string; reason: string }>
  omittedReferences: number
  /** Character names whose voice sample rode along, and those that could not
   *  (deduped, with the reason) — reported, never silently dropped. */
  voicesAttached: string[]
  voicesDropped: Array<{ characterName: string; reason: string }>
  /** Locations whose view image was left out because the clip's own still
   *  already establishes the place and the look. */
  supersededLocations: string[]
  performanceAttachedCount: number
  /** Per-clip performance downgrades and duration changes, always surfaced. */
  performanceNotices: string[]
}

export async function buildVideoRequestsForSlots(
  input: {
    snapshot: ProjectSnapshot
    entities: EntityWithViews[]
    families: FamilyWithEndpoints[]
    slots: ClipSlot[]
    /** Screenplay dialogue per slot, from the board's draft clips. Dialogue is not
     *  mirrored onto slots, so it has to travel separately — and without it a
     *  silent clip would still ship its characters' voice samples and make them
     *  talk. Absent = treated as no dialogue, with speech then read from the prose. */
    dialogueBySlotId?: ReadonlyMap<string, string | null>
    performanceBySlotId?: ReadonlyMap<string, DialoguePerformance>
    /** Extra operation metadata stamped into the normalized settings for a slot. */
    extraProvenanceBySlotId?: ReadonlyMap<string, Record<string, unknown>>
  },
  client: Pick<
    IpcClient,
    'listCharacterVoiceSamples' | 'resolveGenerationEndpoint' | 'getEndpointControls'
  > = ipc
): Promise<VideoRequestOutcome> {
  const { snapshot, entities, families, slots } = input
  const lookups = entityLookupsFrom(entities)
  const requests: SubmitGenerationRequest[] = []
  const skipped: VideoRequestOutcome['skipped'] = []
  let omittedReferences = 0
  // Voice samples of @mentioned characters travel with the clip so the model
  // hears who is speaking. Fetched once for the whole batch.
  const voiceSamplesByCharacterId = new Map<
    string,
    { voiceName: string; revisionId: string; durationSeconds: number | null }
  >(
    (await client.listCharacterVoiceSamples({ projectId: snapshot.project.id })).samples.map(
      (s) => [
        s.characterId,
        { voiceName: s.voiceName, revisionId: s.revisionId, durationSeconds: s.durationSeconds }
      ]
    )
  )
  const voicesAttached = new Set<string>()
  const voicesDropped = new Map<string, string>()
  const supersededLocations = new Set<string>()
  let performanceAttachedCount = 0
  const performanceNotices: string[] = []
  const controlsCache = new Map<
    string,
    Awaited<ReturnType<typeof ipc.getEndpointControls>>['controls']
  >()

  for (const slot of slots) {
    const scene = snapshot.scenes.find((s) => s.id === slot.sceneId)
    const act = scene ? snapshot.acts.find((a) => a.id === scene.actId) : undefined
    const defaults = resolveEffectiveDefaults([
      snapshot.project.defaultSettings,
      act?.defaultSettings ?? {},
      scene?.defaultSettings ?? {},
      slot.defaultSettings
    ])
    const familyId = defaults.videoModelFamilyId ?? null
    const family = familyId ? families.find((f) => f.id === familyId) : undefined
    if (!family) {
      skipped.push({
        slotId: slot.id,
        slotName: slot.name || 'Clip',
        reason: familyId
          ? 'Video model not found or disabled'
          : 'No video model set (project/act/scene/clip defaults)'
      })
      continue
    }

    // Capability inputs from the clip's OWN bindings only: storyboard video
    // gen sends just the clip's attachments (storyboard image + its mentions'
    // view images) — inherited project/act/scene style images confuse video
    // models, so style direction travels as prompt text instead
    // (referenceScope: 'clip' below).
    const slotBindings = snapshot.referenceBindings.filter((b) => b.ownerId === slot.id)
    const hasFirstFrame = slotBindings.some((b) => b.role === 'first-frame')
    const boundRefCount = slotBindings.filter((b) =>
      ['style', 'character', 'location', 'general'].includes(b.role)
    ).length
    // @mentions in the clip's prompt carry view images. Once a clip has its own
    // first-frame still, that still already embodies a mentioned location, so
    // the request builder drops location views from the video reference set.
    // Count the same effective set here; character views remain references.
    const mentionRefCount = new Set(
      renderDocument(slot.promptDocument, lookups)
        .mentions.filter(
          (m) => m.revisionId !== null && !(hasFirstFrame && m.entityType === 'location')
        )
        .map((m) => `${m.entityId}:${m.viewId ?? 'default'}`)
    ).size
    const totalRefs = boundRefCount + mentionRefCount
    // Report the clip's actual attachments. Endpoint preference and any
    // capability fallback belong to the catalog, which knows what the family
    // can carry; the request builder reports references the chosen row omits.
    const inputs = {
      hasFirstFrame,
      hasLastFrame: slotBindings.some((b) => b.role === 'last-frame'),
      referenceImageCount: totalRefs,
      hasReferenceVideo: slotBindings.some((b) => b.role === 'source-video'),
      hasSourceAudio: slotBindings.some((b) => b.role === 'audio-sample')
    }

    try {
      const endpoint = await client.resolveGenerationEndpoint({
        projectId: snapshot.project.id,
        familyId: family.id,
        mediaMode: 'video',
        inputs
      })
      let controls = controlsCache.get(endpoint.endpointId)
      if (!controls) {
        controls = (await client.getEndpointControls({ endpointId: endpoint.endpointId })).controls
        controlsCache.set(endpoint.endpointId, controls)
      }
      if (inputs.hasLastFrame && !controls.some(({ control }) => control === 'lastFrameImage')) {
        skipped.push({
          slotId: slot.id,
          slotName: slot.name || 'Clip',
          reason: `has a last-frame image but the resolved endpoint ${endpoint.endpointId} cannot take one — nothing was generated`
        })
        continue
      }
      const built = buildGenerationRequest({
        snapshot,
        entities,
        family,
        endpoint,
        controls,
        mediaKind: 'video',
        slot,
        referenceScope: 'clip',
        userDocument: null,
        voiceSamplesByCharacterId,
        dialogueText: input.dialogueBySlotId?.get(slot.id) ?? null,
        dialoguePerformance: input.performanceBySlotId?.get(slot.id),
        settings: {
          ...(defaults.durationSeconds != null
            ? { durationSeconds: defaults.durationSeconds }
            : {}),
          ...(defaults.resolution != null ? { resolution: defaults.resolution } : {}),
          ...(defaults.aspectRatio != null ? { aspectRatio: defaults.aspectRatio } : {}),
          ...(defaults.fps != null ? { fps: defaults.fps } : {}),
          ...(defaults.seedMode === 'fixed' && defaults.seed != null ? { seed: defaults.seed } : {})
        },
        projectName: snapshot.project.name
      })
      const extraProvenance = input.extraProvenanceBySlotId?.get(slot.id)
      if (extraProvenance) {
        Object.assign(built.request.provenance.normalizedSettings, extraProvenance)
      }
      requests.push(built.request)
      // resolveEffectiveReferences separates capacity omissions from roles the
      // endpoint cannot carry at all. Surface both through this batch outcome:
      // on an i2v-only row every truthful general reference is unsupported,
      // while its dedicated first frame still submits normally.
      const unsupportedReferences = controls.some(({ control }) => control === 'referenceImages')
        ? 0
        : totalRefs
      omittedReferences += built.omittedReferences + unsupportedReferences
      for (const name of built.supersededLocations) supersededLocations.add(name)
      if (built.performanceAttached) performanceAttachedCount += 1
      for (const warning of built.performanceWarnings) {
        performanceNotices.push(`${slot.name || 'Clip'}: ${warning}`)
      }
      for (const raised of built.raisedDurations) {
        performanceNotices.push(
          `${slot.name || 'Clip'}: duration ${raised.fromSeconds === null ? 'set' : `raised from ${raised.fromSeconds}s`} to ${raised.toSeconds}s for the complete dialogue performance`
        )
      }
      for (const voice of built.voiceReferences.selected) voicesAttached.add(voice.characterName)
      for (const { candidate, reason } of built.voiceReferences.dropped) {
        if (!voicesDropped.has(candidate.characterName)) {
          voicesDropped.set(candidate.characterName, reason)
        }
      }
    } catch (err) {
      skipped.push({
        slotId: slot.id,
        slotName: slot.name || 'Clip',
        reason: (err as Error).message
      })
    }
  }

  return {
    requests,
    skipped,
    omittedReferences,
    voicesAttached: [...voicesAttached],
    supersededLocations: [...supersededLocations],
    performanceAttachedCount,
    performanceNotices,
    // A character whose sample rode along on ANY clip is not "dropped".
    voicesDropped: [...voicesDropped]
      .filter(([characterName]) => !voicesAttached.has(characterName))
      .map(([characterName, reason]) => ({ characterName, reason }))
  }
}
