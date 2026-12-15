import { describe, expect, it } from 'vitest'
import { analyzeEndpointSchema, applyMapping, mergeManualOverrides, verdictFor } from './mapping'
import type { Capability } from './seed-list'

function openapi(
  properties: Record<string, unknown>,
  outputProperty: Record<string, unknown> = {
    video: { $ref: '#/components/schemas/File' }
  },
  required: string[] = []
): unknown {
  return {
    openapi: '3.0.0',
    paths: {
      '/queue': {
        post: {
          requestBody: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Input' } }
            }
          },
          responses: {
            200: {
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/QueueStatus' } }
              }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        Input: { type: 'object', properties, required },
        Output: { type: 'object', properties: outputProperty },
        QueueStatus: { type: 'object', properties: { status: { type: 'string' } } },
        File: { type: 'object', properties: { url: { type: 'string' } } }
      }
    }
  }
}

function controls(schema: unknown, capability: Capability): Record<string, string> {
  return Object.fromEntries(
    analyzeEndpointSchema(schema, capability).controls.map((item) => [item.control, item.path])
  )
}

describe('capability mapping', () => {
  it('maps prompt, generation options, nullable aliases, and enum durations', () => {
    const mapping = analyzeEndpointSchema(
      openapi(
        {
          prompt: { type: 'string' },
          negative_prompt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          duration: { type: 'string', enum: ['auto', '4', '8'], default: 'auto' },
          image_size: { anyOf: [{ type: 'object' }, { type: 'string' }] },
          aspect_ratio: { type: 'string' },
          fps: { type: 'integer', minimum: 1, maximum: 60 },
          seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] }
        },
        undefined,
        ['prompt']
      ),
      'text-to-video'
    )
    expect(Object.fromEntries(mapping.controls.map((item) => [item.control, item.path]))).toEqual({
      prompt: 'prompt',
      negativePrompt: 'negative_prompt',
      durationSeconds: 'duration',
      resolution: 'image_size',
      aspectRatio: 'aspect_ratio',
      fps: 'fps',
      seed: 'seed'
    })
    expect(mapping.controls.find((item) => item.control === 'durationSeconds')).toMatchObject({
      enumValues: ['auto', '4', '8'],
      default: 'auto'
    })
  })

  it.each([
    [
      'image-to-video',
      {
        prompt: { type: 'string' },
        start_image_url: { type: 'string' },
        tail_image_url: { type: 'string' }
      },
      { prompt: 'prompt', firstFrameImage: 'start_image_url', lastFrameImage: 'tail_image_url' }
    ],
    [
      'reference-to-video',
      {
        prompt: { type: 'string' },
        reference_image_urls: { type: 'array', maxItems: 4, items: { type: 'string' } }
      },
      { prompt: 'prompt', referenceImages: 'reference_image_urls' }
    ],
    [
      'reference-video-to-video',
      { prompt: { type: 'string' }, video_url: { type: 'string' } },
      { prompt: 'prompt', referenceVideo: 'video_url' }
    ],
    ['audio-to-audio', { audio_url: { type: 'string' } }, { sourceAudio: 'audio_url' }],
    // `voice_id` / `voice` name a stock voice; they are NOT an uploadable
    // sample, and treating them as one made TTS upload a WAV into a name field.
    [
      'text-to-speech',
      { text: { type: 'string' }, voice_id: { type: 'string' } },
      { text: 'text', voicePreset: 'voice_id' }
    ],
    [
      'text-to-speech',
      {
        text: { type: 'string' },
        voice: { type: 'string' },
        audio_url: { type: 'string' }
      },
      { text: 'text', voicePreset: 'voice', voiceSample: 'audio_url' }
    ],
    [
      'multi-speaker-dialogue',
      { inputs: { type: 'array', items: { type: 'object' } } },
      { dialogueScript: 'inputs' }
    ]
  ] as const)('maps %s aliases', (capability, properties, expected) => {
    expect(controls(openapi(properties), capability)).toMatchObject(expected)
  })

  it('normalizes a single image-edit input as one reference image', () => {
    const mapping = analyzeEndpointSchema(
      openapi(
        { prompt: { type: 'string' }, image: { type: 'string' } },
        { images: { type: 'array', items: { $ref: '#/components/schemas/File' } } }
      ),
      'image-edit'
    )
    expect(mapping.controls.find((item) => item.control === 'referenceImages')).toMatchObject({
      path: 'image',
      schemaType: 'string',
      maxItems: 1
    })
    expect(applyMapping(mapping, { referenceImages: ['https://example.com/input.png'] })).toEqual({
      image: 'https://example.com/input.png'
    })
    expect(verdictFor(mapping, 'image-edit')).toBe('active')
  })

  it('records array limits and leaves num_frames durationless', () => {
    const mapping = analyzeEndpointSchema(
      openapi({
        prompt: { type: 'string' },
        image_urls: { type: 'array', maxItems: 9, items: { type: 'string' } },
        num_frames: { type: 'integer' }
      }),
      'reference-to-video'
    )
    expect(mapping.controls.find((item) => item.control === 'referenceImages')?.maxItems).toBe(9)
    expect(mapping.controls.some((item) => item.control === 'durationSeconds')).toBe(false)
  })

  it('maps a video endpoint’s reference audio array, but not an audio endpoint’s input', () => {
    // h3's reference_audio_urls carries character VOICE references. On audio
    // capabilities an audio input is the thing being transformed (sourceAudio),
    // so the two must not be confused.
    const video = analyzeEndpointSchema(
      openapi({
        prompt: { type: 'string' },
        reference_image_urls: { type: 'array', maxItems: 9, items: { type: 'string' } },
        reference_audio_urls: { type: 'array', maxItems: 3, items: { type: 'string' } }
      }),
      'reference-to-video'
    )
    expect(video.controls.find((item) => item.control === 'referenceAudio')).toMatchObject({
      path: 'reference_audio_urls',
      schemaType: 'array',
      maxItems: 3
    })

    const audio = analyzeEndpointSchema(
      openapi(
        { audio_url: { type: 'string' }, text: { type: 'string' } },
        { audio: { $ref: '#/components/schemas/File' } }
      ),
      'voice-clone'
    )
    expect(audio.controls.some((item) => item.control === 'referenceAudio')).toBe(false)
    expect(audio.controls.find((item) => item.control === 'sourceAudio')?.path).toBe('audio_url')
  })

  it('maps voice-design’s required sample text', () => {
    // Minimax voice-design REQUIRES preview_text. Leaving it unmapped meant
    // every design submit was missing a required field (422 at fal).
    const mapping = analyzeEndpointSchema(
      openapi(
        { prompt: { type: 'string' }, preview_text: { type: 'string' } },
        { audio: { $ref: '#/components/schemas/File' } },
        ['prompt', 'preview_text']
      ),
      'voice-design'
    )
    expect(mapping.controls.find((item) => item.control === 'previewText')).toMatchObject({
      path: 'preview_text',
      required: true
    })
    expect(applyMapping(mapping, { prompt: 'gravelly', previewText: 'This is a voice sample of Rob.' })).toEqual({
      prompt: 'gravelly',
      preview_text: 'This is a voice sample of Rob.'
    })
  })

  it('quarantines missing required controls and missing outputs', () => {
    const missingPrompt = analyzeEndpointSchema(
      openapi({ seed: { type: 'integer' } }),
      'text-to-image'
    )
    expect(missingPrompt.unmappedRequired).toEqual(['prompt'])
    expect(verdictFor(missingPrompt, 'text-to-image')).toBe('invalid-mapping')
    const noOutput = analyzeEndpointSchema(
      openapi({ prompt: { type: 'string' } }, {}),
      'text-to-image'
    )
    expect(verdictFor(noOutput, 'text-to-image')).toBe('invalid-mapping')
  })

  it('applies values, validates advanced paths, and merges control-keyed overrides', () => {
    const mapping = analyzeEndpointSchema(
      openapi({
        prompt: { type: 'string' },
        seed: { type: 'integer' },
        guidance_scale: { type: 'number' }
      }),
      'text-to-video'
    )
    expect(applyMapping(mapping, { prompt: 'hello' }, { seed: 42, guidance_scale: 3.5 })).toEqual({
      prompt: 'hello',
      seed: 42,
      guidance_scale: 3.5
    })
    expect(() => applyMapping(mapping, {}, { surprise: true })).toThrow('Unknown advanced input')
    const merged = mergeManualOverrides(mapping, {
      prompt: { path: 'seed', schemaType: 'integer', required: false }
    })
    expect(merged.controls.find((item) => item.control === 'prompt')).toMatchObject({
      path: 'seed',
      schemaType: 'integer'
    })
  })
})
