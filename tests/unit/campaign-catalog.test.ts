import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeEndpointSchema, verdictFor } from '@shared/catalog/mapping'
import type { Capability } from '@shared/catalog/seed-list'

// Campaign Maker's providers must seed as ACTIVE catalog endpoints, otherwise
// the durable generation queue refuses to submit them (spec §8).
const CAMPAIGN_ENDPOINTS: Array<[string, Capability]> = [
  ['fal-ai/nano-banana-pro', 'text-to-image'],
  ['fal-ai/nano-banana-pro/edit', 'image-edit'],
  ['minimax/h3-max/text-to-video', 'text-to-video'],
  ['minimax/h3-max/image-to-video', 'image-to-video'],
  ['google/gemini-3.8-flash-tts', 'text-to-speech'],
  ['fal-ai/elevenlabs/music', 'text-to-music'],
  ['fal-ai/elevenlabs/sound-effects/v2', 'text-to-music']
]

describe('campaign provider catalog fixtures', () => {
  for (const [endpointId, capability] of CAMPAIGN_ENDPOINTS) {
    it(`${endpointId} maps as ${capability}`, () => {
      const fixture = JSON.parse(
        readFileSync(resolve('resources/catalog-seed', `${endpointId.replaceAll('/', '__')}.json`), 'utf8')
      ) as { status: string; openapi: unknown }
      expect(fixture.status).toBe('active')
      const mapping = analyzeEndpointSchema(fixture.openapi, capability)
      expect({ verdict: verdictFor(mapping, capability), missing: mapping.unmappedRequired }).toEqual({
        verdict: 'active',
        missing: []
      })
    })
  }
})
