import { describe, expect, it } from 'vitest'
import { catalogFamilyId } from './ids'
import { seedEndpointIds, seedFamilies } from './seed-list'

describe('catalog seed list', () => {
  it('contains every endpoint in spec sections 7.3 through 7.6 exactly once', () => {
    expect(
      Object.fromEntries(
        ['video', 'audio', 'image'].map((mediaType) => [
          mediaType,
          seedFamilies
            .filter((family) => family.mediaType === mediaType)
            .flatMap((family) => Object.values(family.endpoints)).length
        ])
      )
    // Campaign Maker adds h3-max text-to-video, ElevenLabs SFX and Gemini 3.8 TTS.
    // video is spec 7.3 + the hidden LoRA base families (bring-your-own-LoRA
    // targets: minimax-h3-lora, minimax-h3-max-lora) + minimax-h3-max (2026-08-26).
    ).toEqual({ video: 35, audio: 73, image: 68 })
    expect(seedEndpointIds).toHaveLength(176)
    expect(new Set(seedEndpointIds).size).toBe(seedEndpointIds.length)
  })

  it('derives stable, distinct UUID family ids', () => {
    expect(catalogFamilyId('seedance-2-0')).toBe(catalogFamilyId('seedance-2-0'))
    expect(catalogFamilyId('seedance-2-0')).not.toBe(catalogFamilyId('seedance-2-0-fast'))
    expect(catalogFamilyId('seedance-2-0')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })
})
