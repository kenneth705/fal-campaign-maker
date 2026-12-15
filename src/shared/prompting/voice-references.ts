// Voice samples as VIDEO references (spec §6.2 extended): when a clip prompt
// @mentions a character who has a voice in the Voice Library, that character's
// sample rides along in the endpoint's reference-audio array so the video model
// knows what they sound like.
//
// The constraints below come from Minimax h3's `reference_audio_urls` field
// description, which is PROSE, not machine-readable schema — only `maxItems`
// survives into the stored mapping. They are encoded here (never silently
// applied) so an over-long sample is reported instead of 422-ing at fal:
//
//   "URLs of reference audio clips (2-15 seconds each, combined duration at
//    most 15 seconds) … Audio cannot be the only reference input; provide at
//    least one reference image or video with it."

export interface VoiceSampleCandidate {
  characterId: string
  characterName: string
  voiceName: string
  /** Audio revision to upload. */
  revisionId: string
  /** From ffprobe at ingest; null when the probe found nothing. */
  durationSeconds: number | null
}

export interface VoiceReferenceLimits {
  maxClips: number
  minClipSeconds: number
  maxClipSeconds: number
  maxCombinedSeconds: number
}

export const DEFAULT_VOICE_REFERENCE_LIMITS: VoiceReferenceLimits = {
  maxClips: 3,
  minClipSeconds: 2,
  maxClipSeconds: 15,
  maxCombinedSeconds: 15
}

export interface SelectedVoiceReference extends VoiceSampleCandidate {
  /** 1-based position in the reference-audio array — the prompt's "Audio N". */
  index: number
}

export interface VoiceReferenceSelection {
  selected: SelectedVoiceReference[]
  /** Every candidate that did not make it, with the reason to show the user. */
  dropped: Array<{ candidate: VoiceSampleCandidate; reason: string }>
}

/**
 * Pick the voice samples that can legally ride along with this generation, in
 * mention order. Nothing is reinterpreted or quietly trimmed: each rejection
 * carries the reason so the caller can surface it (spec §12).
 *
 * `hasVisualReference` is the endpoint-level "audio cannot be the only
 * reference" rule — with no image or video reference in the request, the whole
 * audio array has to go, or fal rejects the submit.
 */
export function selectVoiceReferences(
  candidates: VoiceSampleCandidate[],
  options: {
    limits?: Partial<VoiceReferenceLimits>
    hasVisualReference: boolean
    /** False when the resolved endpoint maps no reference-audio control. */
    supported: boolean
  }
): VoiceReferenceSelection {
  const limits = { ...DEFAULT_VOICE_REFERENCE_LIMITS, ...options.limits }
  const dropped: VoiceReferenceSelection['dropped'] = []

  if (candidates.length === 0) return { selected: [], dropped }
  if (!options.supported) {
    return {
      selected: [],
      dropped: candidates.map((candidate) => ({
        candidate,
        reason: 'this video model takes no reference audio'
      }))
    }
  }
  if (!options.hasVisualReference) {
    return {
      selected: [],
      dropped: candidates.map((candidate) => ({
        candidate,
        reason: 'reference audio needs at least one reference image or video alongside it'
      }))
    }
  }

  const selected: SelectedVoiceReference[] = []
  const seen = new Set<string>()
  let combined = 0
  let unprobedCommitted = false

  for (const candidate of candidates) {
    if (seen.has(candidate.revisionId)) continue
    seen.add(candidate.revisionId)

    const duration = candidate.durationSeconds
    if (duration !== null && duration < limits.minClipSeconds) {
      dropped.push({
        candidate,
        reason: `sample is ${formatSeconds(duration)}, shorter than the ${limits.minClipSeconds}s minimum`
      })
      continue
    }
    if (duration !== null && duration > limits.maxClipSeconds) {
      dropped.push({
        candidate,
        reason: `sample is ${formatSeconds(duration)}, longer than the ${limits.maxClipSeconds}s maximum`
      })
      continue
    }
    if (selected.length >= limits.maxClips) {
      dropped.push({
        candidate,
        reason: `this video model takes at most ${limits.maxClips} reference audio clips`
      })
      continue
    }
    // An unprobed sample has to be budgeted as the worst case: if it turns out
    // to be 15s, anything added after it would blow the combined cap.
    const cost = duration ?? limits.maxClipSeconds
    if (combined + cost > limits.maxCombinedSeconds) {
      dropped.push({
        candidate,
        // Name the cause, not just the symptom: an unprobed clip that took the
        // worst-case budget is why an otherwise-fine 3s sample got bumped.
        reason: unprobedCommitted
          ? `a sample with no known duration already committed the combined ${limits.maxCombinedSeconds}s budget`
          : `sample would push the combined reference audio past ${limits.maxCombinedSeconds}s`
      })
      continue
    }
    combined += cost
    if (duration === null) unprobedCommitted = true
    selected.push({ ...candidate, index: selected.length + 1 })
  }

  return { selected, dropped }
}

/**
 * The line appended to the prompt naming each attached sample. The mention
 * itself already renders as "Rob (Image 1, Audio 1)", but h3 binds references
 * far more reliably when the prompt also says outright what each one is.
 */
export function voiceReferenceInstruction(
  selected: SelectedVoiceReference[],
  audioToken: (index: number) => string
): string {
  if (selected.length === 0) return ''
  const parts = selected.map(
    (item) => `${audioToken(item.index)} is ${item.characterName}'s speaking voice`
  )
  return `${parts.join('. ')}. Give each character that voice when they speak.`
}

function formatSeconds(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}s`
}
