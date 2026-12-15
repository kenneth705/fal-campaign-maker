import { z } from 'zod'

export const capabilitySchema = z.enum([
  'text-to-video',
  'image-to-video',
  'reference-to-video',
  'reference-video-to-video',
  'text-to-image',
  'image-edit',
  'text-to-music',
  'audio-to-audio',
  'video-to-music',
  'text-to-speech',
  'multi-speaker-dialogue',
  'voice-clone',
  'voice-design',
  'speech-to-speech'
])

export type Capability = z.infer<typeof capabilitySchema>

export interface SeedFamily {
  key: string
  displayName: string
  mediaType: 'video' | 'image' | 'audio'
  /** false = seeded disabled (hidden from pickers) — utility families whose
   *  endpoints exist only as targets for user-added LoRAs. Applied on INSERT
   *  only; the user's enable choice survives re-seeds. */
  defaultEnabled?: boolean
  endpoints: Partial<Record<Capability, string>>
}

const family = (
  key: string,
  displayName: string,
  mediaType: SeedFamily['mediaType'],
  capability: Capability,
  endpointId: string
): SeedFamily => ({ key, displayName, mediaType, endpoints: { [capability]: endpointId } })

const videoFamilies: SeedFamily[] = [
  {
    key: 'seedance-2-5',
    displayName: 'Seedance 2.5',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'bytedance/seedance-2.5/text-to-video',
      'image-to-video': 'bytedance/seedance-2.5/image-to-video',
      'reference-to-video': 'bytedance/seedance-2.5/reference-to-video'
    }
  },
  {
    key: 'seedance-2-0',
    displayName: 'Seedance 2.0',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'bytedance/seedance-2.0/text-to-video',
      'image-to-video': 'bytedance/seedance-2.0/image-to-video',
      'reference-to-video': 'bytedance/seedance-2.0/reference-to-video'
    }
  },
  {
    key: 'seedance-2-0-fast',
    displayName: 'Seedance 2.0 fast',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'bytedance/seedance-2.0/fast/text-to-video',
      'image-to-video': 'bytedance/seedance-2.0/fast/image-to-video',
      'reference-to-video': 'bytedance/seedance-2.0/fast/reference-to-video'
    }
  },
  {
    key: 'seedance-2-0-mini',
    displayName: 'Seedance 2.0 mini',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'bytedance/seedance-2.0/mini/text-to-video',
      'image-to-video': 'bytedance/seedance-2.0/mini/image-to-video',
      'reference-to-video': 'bytedance/seedance-2.0/mini/reference-to-video'
    }
  },
  {
    key: 'ltx-2-3',
    displayName: 'LTX 2.3',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'fal-ai/ltx-2.3/text-to-video',
      'image-to-video': 'fal-ai/ltx-2.3/image-to-video'
    }
  },
  {
    key: 'ltx-2-3-22b',
    displayName: 'LTX 2.3 22b',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'fal-ai/ltx-2.3-22b/text-to-video',
      'image-to-video': 'fal-ai/ltx-2.3-22b/image-to-video'
    }
  },
  {
    key: 'ltx-2-3-quality',
    displayName: 'LTX 2.3 quality',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'fal-ai/ltx-2.3-quality/text-to-video',
      'image-to-video': 'fal-ai/ltx-2.3-quality/image-to-video',
      'reference-video-to-video': 'fal-ai/ltx-2.3-quality/reference-video-to-video'
    }
  },
  {
    key: 'minimax-h3',
    displayName: 'Minimax h3',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'minimax/h3/text-to-video',
      'image-to-video': 'minimax/h3/image-to-video',
      'reference-to-video': 'minimax/h3/reference-to-video'
    }
  },
  {
    // Hidden target for bring-your-own-LoRA (Settings → Models → Add LoRA
    // style): the h3 LoRA serving endpoint REQUIRES a `loras` input, so it
    // cannot live under the plain h3 family without contaminating normal
    // resolution. Disabled by default = never in the model pickers; custom
    // LoRA families delegate to its endpoint row. reference-to-video ONLY —
    // fal LoRAs are locked to the trainer's mode (ref2va).
    key: 'minimax-h3-lora',
    displayName: 'Minimax h3 — LoRA base',
    mediaType: 'video',
    defaultEnabled: false,
    endpoints: {
      'reference-to-video': 'minimax/h3/reference-to-video/lora'
    }
  },
  {
    key: 'minimax-h3-max',
    displayName: 'Minimax h3 Max',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'minimax/h3-max/text-to-video',
      'image-to-video': 'minimax/h3-max/image-to-video',
      'reference-to-video': 'minimax/h3-max/reference-to-video'
    }
  },
  {
    // Hidden bring-your-own-LoRA target, same pattern as minimax-h3-lora.
    // h3 Max serves LoRAs on its image-to-video route (a text-only prompt
    // routes to t2v inside the endpoint); the serving endpoint REQUIRES a
    // `loras` input, so it stays out of the plain h3-max family.
    key: 'minimax-h3-max-lora',
    displayName: 'Minimax h3 Max — LoRA base',
    mediaType: 'video',
    defaultEnabled: false,
    endpoints: {
      'image-to-video': 'minimax/h3-max/image-to-video/lora'
    }
  },
  {
    key: 'kling-3-v3-pro',
    displayName: 'Kling 3 (v3 pro)',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'fal-ai/kling-video/v3/pro/text-to-video',
      'image-to-video': 'fal-ai/kling-video/v3/pro/image-to-video'
    }
  },
  {
    key: 'kling-3-o3-pro',
    displayName: 'Kling 3 (o3 pro)',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'fal-ai/kling-video/o3/pro/text-to-video',
      'image-to-video': 'fal-ai/kling-video/o3/pro/image-to-video',
      'reference-to-video': 'fal-ai/kling-video/o3/pro/reference-to-video'
    }
  },
  {
    key: 'veo-3-1',
    displayName: 'Veo 3.1',
    mediaType: 'video',
    endpoints: {
      'text-to-video': 'fal-ai/veo3.1',
      'image-to-video': 'fal-ai/veo3.1/image-to-video',
      'reference-to-video': 'fal-ai/veo3.1/reference-to-video'
    }
  }
]

const audioSeeds: Array<readonly [Capability, string]> = [
  ...[
    'fal-ai/minimax-music',
    'fal-ai/minimax-music/v1.5',
    'fal-ai/minimax-music/v2',
    'fal-ai/minimax-music/v2.5',
    'fal-ai/minimax-music/v2.6',
    'fal-ai/lyria2',
    'fal-ai/lyria3/pro',
    'fal-ai/stable-audio',
    'fal-ai/stable-audio-25/text-to-audio',
    'fal-ai/stable-audio-3/medium/text-to-audio',
    'fal-ai/stable-audio-3/medium/base/text-to-audio',
    'fal-ai/stable-audio-3/small/music/text-to-audio',
    'fal-ai/elevenlabs/music',
    // Campaign Maker SFX (spec §8): ElevenLabs sound effects. The catalog has
    // no SFX capability; it is a text → audio generator like the music rows.
    'fal-ai/elevenlabs/sound-effects/v2',
    'fal-ai/ace-step',
    'fal-ai/ace-step/prompt-to-audio',
    'cassetteai/music-generator',
    'fal-ai/diffrhythm',
    'sonilo/v1.1/text-to-music'
  ].map((id) => ['text-to-music', id] as const),
  ...[
    'fal-ai/ace-step/audio-to-audio',
    'fal-ai/stable-audio-25/audio-to-audio',
    'fal-ai/stable-audio-3/medium/audio-to-audio',
    'fal-ai/stable-audio-3/small/music/audio-to-audio'
  ].map((id) => ['audio-to-audio', id] as const),
  ...['sonilo/v1.1/video-to-music', 'sonilo/v1.1/video-to-video-music'].map(
    (id) => ['video-to-music', id] as const
  ),
  ...[
    'fal-ai/elevenlabs/tts/eleven-v3',
    'fal-ai/elevenlabs/tts/multilingual-v2',
    'fal-ai/elevenlabs/tts/turbo-v2.5'
  ].map((id) => ['text-to-speech', id] as const),
  ['multi-speaker-dialogue', 'fal-ai/elevenlabs/text-to-dialogue/eleven-v3'] as const,
  ...[
    'fal-ai/minimax/speech-2.8-hd',
    'fal-ai/minimax/speech-2.8-turbo',
    'fal-ai/minimax/speech-2.6-hd',
    'fal-ai/minimax/speech-2.6-turbo',
    'fal-ai/minimax/speech-02-hd',
    'fal-ai/minimax/speech-02-turbo',
    'fal-ai/minimax/preview/speech-2.5-hd',
    'fal-ai/minimax/preview/speech-2.5-turbo',
    'fal-ai/qwen-3-tts/text-to-speech/1.7b',
    'fal-ai/qwen-3-tts/text-to-speech/0.6b',
    'alibaba/qwen-audio-3-tts',
    'fal-ai/gemini-tts',
    'fal-ai/gemini-3.1-flash-tts',
    // Campaign Maker initial VO (discovery Q18; fal docs verified 2026-09-29).
    'google/gemini-3.8-flash-tts',
    'fal-ai/kokoro/american-english',
    'fal-ai/kokoro/british-english',
    'fal-ai/kokoro/spanish',
    'fal-ai/kokoro/french',
    'fal-ai/kokoro/italian',
    'fal-ai/kokoro/hindi',
    'fal-ai/kokoro/japanese',
    'fal-ai/kokoro/mandarin-chinese',
    'fal-ai/kokoro/brazilian-portuguese',
    'fal-ai/chatterbox/text-to-speech',
    'fal-ai/chatterbox/text-to-speech/multilingual',
    'resemble-ai/chatterboxhd/text-to-speech',
    'fal-ai/vibevoice',
    'fal-ai/vibevoice/7b',
    'fal-ai/vibevoice/0.5b',
    'fal-ai/dia-tts',
    'fal-ai/f5-tts',
    'fal-ai/orpheus-tts',
    'fal-ai/inworld-tts',
    'fal-ai/index-tts-2/text-to-speech',
    'fal-ai/bytedance/seed-speech/tts/v2',
    'xai/tts/v1'
  ].map((id) => ['text-to-speech', id] as const),
  ...[
    'fal-ai/minimax/voice-clone',
    'fal-ai/qwen-3-tts/clone-voice/1.7b',
    'fal-ai/qwen-3-tts/clone-voice/0.6b'
  ].map((id) => ['voice-clone', id] as const),
  ...['fal-ai/minimax/voice-design', 'fal-ai/qwen-3-tts/voice-design/1.7b'].map(
    (id) => ['voice-design', id] as const
  ),
  ...[
    'fal-ai/chatterbox/speech-to-speech',
    'resemble-ai/chatterboxhd/speech-to-speech',
    'fal-ai/elevenlabs/voice-changer'
  ].map((id) => ['speech-to-speech', id] as const)
]

const titleFromEndpoint = (id: string): string =>
  id
    .split('/')
    .map((part) => part.replaceAll('-', ' '))
    .join(' · ')
const audioFamilies = audioSeeds.map(([capability, endpointId]) =>
  family(`audio:${endpointId}`, titleFromEndpoint(endpointId), 'audio', capability, endpointId)
)

const imagePairs: Array<[string, string, string, string]> = [
  ['nano-banana-pro', 'Nano Banana Pro', 'fal-ai/nano-banana-pro', 'fal-ai/nano-banana-pro/edit'],
  ['nano-banana-2', 'Nano Banana 2', 'fal-ai/nano-banana-2', 'fal-ai/nano-banana-2/edit'],
  ['nano-banana', 'Nano Banana', 'fal-ai/nano-banana', 'fal-ai/nano-banana/edit'],
  [
    'seedream-v5-pro',
    'Seedream v5 Pro',
    'bytedance/seedream/v5/pro/text-to-image',
    'bytedance/seedream/v5/pro/edit'
  ],
  [
    'seedream-v5-lite',
    'Seedream v5 Lite',
    'bytedance/seedream/v5/lite/text-to-image',
    'bytedance/seedream/v5/lite/edit'
  ],
  [
    'seedream-v4-5',
    'Seedream v4.5',
    'bytedance/seedream/v4.5/text-to-image',
    'bytedance/seedream/v4.5/edit'
  ],
  [
    'seedream-v4',
    'Seedream v4',
    'bytedance/seedream/v4/text-to-image',
    'bytedance/seedream/v4/edit'
  ],
  ['flux-2-pro', 'FLUX 2 Pro', 'fal-ai/flux-2-pro', 'fal-ai/flux-2-pro/edit'],
  ['flux-2-max', 'FLUX 2 Max', 'fal-ai/flux-2-max', 'fal-ai/flux-2-max/edit'],
  ['flux-2', 'FLUX 2', 'fal-ai/flux-2', 'fal-ai/flux-2/edit'],
  ['gpt-image-2', 'GPT Image 2', 'openai/gpt-image-2', 'openai/gpt-image-2/edit'],
  ['gpt-image-1-5', 'GPT Image 1.5', 'fal-ai/gpt-image-1.5', 'fal-ai/gpt-image-1.5/edit'],
  [
    'grok-imagine-image',
    'Grok Imagine Image',
    'xai/grok-imagine-image',
    'xai/grok-imagine-image/edit'
  ],
  [
    'mai-image-2-5-pro',
    'MAI Image 2.5 Pro',
    'microsoft/mai-image-2.5-pro',
    'microsoft/mai-image-2.5-pro/edit'
  ],
  ['reve-2-1', 'Reve 2.1', 'reve/2.1/text-to-image', 'reve/2.1/edit'],
  ['ideogram-v3', 'Ideogram v3', 'fal-ai/ideogram/v3', 'fal-ai/ideogram/v3/edit']
]

const pairedImageEndpoints = new Set(imagePairs.flatMap(([, , text, edit]) => [text, edit]))
const imageTextEndpoints = [
  'fal-ai/nano-banana-pro',
  'fal-ai/nano-banana-2',
  'fal-ai/nano-banana',
  'google/nano-banana-2-lite',
  'google/nano-banana-lite',
  'bytedance/seedream/v5/pro/text-to-image',
  'bytedance/seedream/v5/lite/text-to-image',
  'bytedance/seedream/v4.5/text-to-image',
  'bytedance/seedream/v4/text-to-image',
  'fal-ai/flux-2-pro',
  'fal-ai/flux-2-max',
  'fal-ai/flux-2',
  'fal-ai/flux-2/klein/9b',
  'fal-ai/flux-2/klein/4b',
  'fal-ai/flux-pro/v1.1-ultra',
  'fal-ai/flux-pro/v1.1',
  'fal-ai/flux/dev',
  'fal-ai/flux/krea',
  'fal-ai/flux/schnell',
  'openai/gpt-image-2',
  'fal-ai/gpt-image-1.5',
  'fal-ai/gpt-image-1-mini',
  'fal-ai/qwen-image-max/text-to-image',
  'fal-ai/qwen-image-2/pro/text-to-image',
  'fal-ai/qwen-image-2/text-to-image',
  'fal-ai/qwen-image',
  'krea/v2/large/text-to-image',
  'krea/v2/medium/text-to-image',
  'krea/v2/medium/turbo/text-to-image',
  'ideogram/v4',
  'ideogram/v4/fast',
  'fal-ai/ideogram/v3',
  'fal-ai/recraft/v4.1/pro/text-to-image',
  'fal-ai/recraft/v4.1/text-to-vector',
  'xai/grok-imagine-image',
  'microsoft/mai-image-2.5-pro',
  'microsoft/mai-image-2.5',
  'fal-ai/hunyuan-image/v3/text-to-image',
  'fal-ai/z-image/turbo',
  'fal-ai/z-image/base',
  'reve/2.1/text-to-image',
  'fal-ai/kling-image/o3/text-to-image'
]
const imageEditEndpoints = [
  'fal-ai/nano-banana-pro/edit',
  'fal-ai/nano-banana-2/edit',
  'fal-ai/nano-banana/edit',
  'bytedance/seedream/v5/pro/edit',
  'bytedance/seedream/v5/lite/edit',
  'bytedance/seedream/v4.5/edit',
  'bytedance/seedream/v4/edit',
  'fal-ai/flux-2-pro/edit',
  'fal-ai/flux-2-max/edit',
  'fal-ai/flux-2/edit',
  'fal-ai/flux-pro/kontext/max',
  'fal-ai/flux-pro/kontext',
  'openai/gpt-image-2/edit',
  'fal-ai/gpt-image-1.5/edit',
  'fal-ai/gpt-image-1/edit-image',
  'fal-ai/qwen-image-max/edit',
  'fal-ai/qwen-image-2/pro/edit',
  'fal-ai/qwen-image-edit-2511',
  'fal-ai/qwen-image-edit-plus',
  'xai/grok-imagine-image/edit',
  'microsoft/mai-image-2.5-pro/edit',
  'reve/2.1/edit',
  'reve/2.1/remix',
  'fal-ai/gemini-3-pro-image-preview/edit',
  'fal-ai/ideogram/v3/edit',
  'imagineart/imagineart-2.0-edit-preview/image-to-image'
]

const imageFamilies: SeedFamily[] = [
  ...imagePairs.map(([key, displayName, text, edit]) => ({
    key,
    displayName,
    mediaType: 'image' as const,
    endpoints: { 'text-to-image': text, 'image-edit': edit }
  })),
  ...imageTextEndpoints
    .filter((id) => !pairedImageEndpoints.has(id))
    .map((id) => family(`image:text:${id}`, titleFromEndpoint(id), 'image', 'text-to-image', id)),
  ...imageEditEndpoints
    .filter((id) => !pairedImageEndpoints.has(id))
    .map((id) => family(`image:edit:${id}`, titleFromEndpoint(id), 'image', 'image-edit', id))
]

export const seedFamilies: readonly SeedFamily[] = [
  ...videoFamilies,
  ...audioFamilies,
  ...imageFamilies
]

export const seedEndpointIds: readonly string[] = seedFamilies.flatMap((item) =>
  Object.values(item.endpoints).filter((id): id is string => Boolean(id))
)

/**
 * Video family a brand-new project starts on. Resolved to a row id at create
 * time (family ids are minted by the seed, not fixed here) and written into the
 * project's defaultSettings — an existing project is never retargeted.
 */
export const DEFAULT_VIDEO_FAMILY_KEY = 'minimax-h3'
