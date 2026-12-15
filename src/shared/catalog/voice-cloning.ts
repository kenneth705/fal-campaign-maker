/**
 * Two-step "clone → speak" wiring: some models cannot take a raw voice sample
 * at synthesis time, but WILL clone one into a reusable artifact first.
 *
 * These fields are deliberately not driven by the mapping engine — one is
 * nested (`voice_setting.voice_id`) and the artifact lives in the clone
 * endpoint's OUTPUT, which mappings do not model. Each entry below was checked
 * against the live endpoints on 2026-08-13.
 */

export interface CloneToSpeech {
  /** Endpoint that turns a voice sample into a reusable artifact. */
  cloneEndpointId: string
  /** Where the sample URL goes on the clone endpoint. */
  sampleField: string
  /** Dotted path to the artifact in the clone endpoint's output. */
  artifactPath: string
  /** Where the artifact goes on the speech endpoint (may be nested). */
  speechField: string
  /** Shown when cloning is refused, so the reason is actionable. */
  minSampleSeconds?: number
}

export const CLONE_TO_SPEECH: Readonly<Record<string, CloneToSpeech>> = {
  // Qwen returns a safetensors speaker embedding. VERIFIED end to end with a
  // 2.6s sample. The embedding is VERSION-LOCKED: a 1.7b embedding is rejected
  // by 0.6b ("incompatible with the selected model version"), so each speech
  // endpoint must clone with its own matching variant.
  'fal-ai/qwen-3-tts/text-to-speech/1.7b': {
    cloneEndpointId: 'fal-ai/qwen-3-tts/clone-voice/1.7b',
    sampleField: 'audio_url',
    artifactPath: 'speaker_embedding.url',
    speechField: 'speaker_voice_embedding_file_url'
  },
  'fal-ai/qwen-3-tts/text-to-speech/0.6b': {
    cloneEndpointId: 'fal-ai/qwen-3-tts/clone-voice/0.6b',
    sampleField: 'audio_url',
    artifactPath: 'speaker_embedding.url',
    speechField: 'speaker_voice_embedding_file_url'
  },
  // MiniMax returns a custom_voice_id used through the nested voice_setting.
  // It REFUSES samples under 10 seconds ("Audio duration is too short"), which
  // rules out the short previews a designed voice produces.
  ...Object.fromEntries(
    [
      'fal-ai/minimax/speech-2.8-hd',
      'fal-ai/minimax/speech-2.8-turbo',
      'fal-ai/minimax/speech-2.6-hd',
      'fal-ai/minimax/speech-2.6-turbo',
      'fal-ai/minimax/speech-02-hd',
      'fal-ai/minimax/speech-02-turbo'
    ].map((endpointId) => [
      endpointId,
      {
        cloneEndpointId: 'fal-ai/minimax/voice-clone',
        sampleField: 'audio_url',
        artifactPath: 'custom_voice_id',
        speechField: 'voice_setting.voice_id',
        minSampleSeconds: 10
      } satisfies CloneToSpeech
    ])
  )
}

export function cloneToSpeechFor(endpointId: string): CloneToSpeech | undefined {
  return CLONE_TO_SPEECH[endpointId]
}
