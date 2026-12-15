import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bootstrapApp } from '@main/services/bootstrap'
import { analyzeEndpointSchema, verdictFor } from '@shared/catalog/mapping'
import type { Capability } from '@shared/catalog/seed-list'

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

const fixtures = [
  [
    'bytedance__seedance-2.0__text-to-video.json',
    'text-to-video',
    ['prompt', 'durationSeconds', 'resolution', 'aspectRatio']
  ],
  [
    'bytedance__seedance-2.0__image-to-video.json',
    'image-to-video',
    ['prompt', 'durationSeconds', 'resolution', 'aspectRatio', 'firstFrameImage', 'lastFrameImage']
  ],
  [
    'bytedance__seedance-2.0__reference-to-video.json',
    'reference-to-video',
    ['prompt', 'durationSeconds', 'resolution', 'aspectRatio', 'referenceImages', 'referenceVideo']
  ],
  [
    'fal-ai__ltx-2.3__text-to-video.json',
    'text-to-video',
    ['prompt', 'durationSeconds', 'resolution', 'aspectRatio', 'fps']
  ],
  [
    'fal-ai__kling-video__v3__pro__image-to-video.json',
    'image-to-video',
    [
      'prompt',
      'negativePrompt',
      'durationSeconds',
      'firstFrameImage',
      'lastFrameImage',
      'referenceImages'
    ]
  ],
  [
    'fal-ai__veo3.1.json',
    'text-to-video',
    ['prompt', 'negativePrompt', 'durationSeconds', 'resolution', 'aspectRatio', 'seed']
  ],
  ['fal-ai__flux__dev.json', 'text-to-image', ['prompt', 'resolution', 'seed']],
  [
    'fal-ai__nano-banana-pro__edit.json',
    'image-edit',
    ['prompt', 'resolution', 'aspectRatio', 'seed', 'referenceImages']
  ],
  ['fal-ai__minimax-music__v2.6.json', 'text-to-music', ['prompt']],
  // ElevenLabs and Kokoro offer only their own stock voices (`voice` is an
  // enum of names), so they map voicePreset — NOT an uploadable voiceSample.
  ['fal-ai__elevenlabs__tts__eleven-v3.json', 'text-to-speech', ['voicePreset', 'text']],
  [
    'fal-ai__elevenlabs__text-to-dialogue__eleven-v3.json',
    'multi-speaker-dialogue',
    ['seed', 'dialogueScript']
  ],
  ['fal-ai__minimax__voice-clone.json', 'voice-clone', ['sourceAudio', 'text']],
  ['fal-ai__kokoro__american-english.json', 'text-to-speech', ['prompt', 'voicePreset']],
  // The endpoints that CAN speak in a Voice Library voice: an audio sample
  // field distinct from the stock-voice enum. This is what the voiceover and
  // per-line dialogue paths require.
  [
    'resemble-ai__chatterboxhd__text-to-speech.json',
    'text-to-speech',
    ['seed', 'voiceSample', 'voicePreset', 'text']
  ],
  ['fal-ai__index-tts-2__text-to-speech.json', 'text-to-speech', ['prompt', 'voiceSample']],
  [
    'fal-ai__stable-audio-25__audio-to-audio.json',
    'audio-to-audio',
    ['prompt', 'durationSeconds', 'seed', 'sourceAudio']
  ],
  [
    'sonilo__v1.1__video-to-music.json',
    'video-to-music',
    ['prompt', 'durationSeconds', 'referenceVideo']
  ]
] as const satisfies ReadonlyArray<readonly [string, Capability, readonly string[]]>

describe('real committed catalog mappings', () => {
  for (const [file, capability, expectedControls] of fixtures) {
    const path = resolve(process.cwd(), 'resources/catalog-seed', file)
    const run = existsSync(path) ? it : it.skip
    run(`${file} maps ${capability}`, () => {
      const fixture = JSON.parse(readFileSync(path, 'utf8')) as { openapi: unknown }
      const mapping = analyzeEndpointSchema(fixture.openapi, capability)
      const mappedControls = mapping.controls.map((item) => item.control)
      expect(mappedControls).toEqual(expect.arrayContaining(expectedControls))
      expect(verdictFor(mapping, capability), JSON.stringify(mapping, null, 2)).toBe('active')
      expect(mapping.outputs.length).toBeGreaterThan(0)
    })
  }

  it('preserves the Seedance reference-image array limit', () => {
    const path = resolve(
      process.cwd(),
      'resources/catalog-seed/bytedance__seedance-2.0__reference-to-video.json'
    )
    if (!existsSync(path)) return
    const fixture = JSON.parse(readFileSync(path, 'utf8')) as { openapi: unknown }
    const mapping = analyzeEndpointSchema(fixture.openapi, 'reference-to-video')
    expect(mapping.controls.find((item) => item.control === 'referenceImages')).toMatchObject({
      path: 'image_urls',
      maxItems: 9
    })
  })

  it('resolves Seedance 2.0 reference video intent through its real reference endpoint', () => {
    const fixturesDir = resolve(process.cwd(), 'resources/catalog-seed')
    if (!existsSync(fixturesDir)) return
    const repoRoot = mkdtempSync(join(tmpdir(), 'falmm-mapping-real-'))
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    try {
      const family = services.catalog.listFamilies().find((item) => item.key === 'seedance-2-0')!
      expect(
        services.catalog.resolveEndpointForRequest(family.id, 'video', {
          hasFirstFrame: false,
          hasLastFrame: false,
          referenceImageCount: 0,
          hasReferenceVideo: true,
          hasSourceAudio: false
        })
      ).toEqual({
        endpointId: 'bytedance/seedance-2.0/reference-to-video',
        // The queue validates request.capability against the catalog row, so
        // the fallback returns the endpoint's REAL capability.
        capability: 'reference-to-video'
      })

      const directFamily = services.catalog
        .listFamilies()
        .find((item) => item.key === 'ltx-2-3-quality')!
      expect(
        services.catalog.resolveEndpointForRequest(directFamily.id, 'video', {
          hasFirstFrame: false,
          hasLastFrame: false,
          referenceImageCount: 0,
          hasReferenceVideo: true,
          hasSourceAudio: false
        })
      ).toEqual({
        endpointId: 'fal-ai/ltx-2.3-quality/reference-video-to-video',
        capability: 'reference-video-to-video'
      })
    } finally {
      services.db.close()
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})
