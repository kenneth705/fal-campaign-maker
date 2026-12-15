import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeEndpointSchema } from '@shared/catalog/mapping'
import type { Capability } from '@shared/catalog/seed-list'

// The synthetic cases in mapping.test.ts prove the extractor's rules; these
// prove the SHIPPED fixtures actually hit them. `resources/catalog-seed/*.json`
// is what seedFromFixtures re-seeds from, so a fixture that stops carrying
// these fields silently disables voice references — the exact failure mode
// that made #ImageN vs "Image N" a field bug.

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, '../../resources/catalog-seed', `${name}.json`), 'utf8')
  )

const analyze = (name: string, capability: Capability) => {
  const parsed = fixture(name) as { openapi: unknown }
  return analyzeEndpointSchema(parsed.openapi, capability)
}

describe('shipped catalog fixtures', () => {
  it('h3 reference-to-video exposes reference audio for voice samples', () => {
    const mapping = analyze('minimax__h3__reference-to-video', 'reference-to-video')
    expect(mapping.controls.find((c) => c.control === 'referenceAudio')).toMatchObject({
      path: 'reference_audio_urls',
      schemaType: 'array',
      // The 2-15s-each / 15s-combined rules are prose only; maxItems is the
      // one machine-readable limit, and selectVoiceReferences reads it.
      maxItems: 3
    })
  })

  // Seedance calls the same concept `audio_urls`, not h3's `reference_audio_urls`
  // ("Reference audio to guide video generation… up to 3 files, combined
  // duration at most 15 seconds"). Matching only h3's spelling dropped every
  // voice sample on the family this app generates with most.
  it('seedance reference-to-video exposes its audio_urls as reference audio', () => {
    const mapping = analyze('bytedance__seedance-2.0__reference-to-video', 'reference-to-video')
    expect(mapping.controls.find((c) => c.control === 'referenceAudio')).toMatchObject({
      path: 'audio_urls',
      schemaType: 'array',
      maxItems: 3
    })
  })

  // The audio array is reference-to-video only; image-to-video has just the
  // generate_audio boolean, which is not an input we can attach samples to.
  it('seedance image-to-video exposes no reference audio', () => {
    const mapping = analyze('bytedance__seedance-2.0__image-to-video', 'image-to-video')
    expect(mapping.controls.some((c) => c.control === 'referenceAudio')).toBe(false)
  })

  // f5-tts calls the spoken text `gen_text`. Until v6 nothing matched it, so the
  // endpoint mapped only its sample field and reported unmappedRequired
  // ["text|prompt"] — which filtered it out of every voice picker.
  it('f5-tts maps its sample and its gen_text', () => {
    const mapping = analyze('fal-ai__f5-tts', 'text-to-speech')
    expect(mapping.controls.find((c) => c.control === 'voiceSample')?.path).toBe('ref_audio_url')
    expect(mapping.controls.find((c) => c.control === 'text')?.path).toBe('gen_text')
    expect(mapping.unmappedRequired).toEqual([])
  })

  it('minimax voice-design maps its REQUIRED preview text', () => {
    const mapping = analyze('fal-ai__minimax__voice-design', 'voice-design')
    expect(mapping.controls.find((c) => c.control === 'previewText')).toMatchObject({
      path: 'preview_text',
      required: true
    })
  })

  it('minimax voice-clone maps its optional preview text', () => {
    const mapping = analyze('fal-ai__minimax__voice-clone', 'voice-clone')
    expect(mapping.controls.find((c) => c.control === 'text')?.path).toBe('text')
  })
})
