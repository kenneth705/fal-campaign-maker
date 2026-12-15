import { describe, it, expect } from 'vitest'
import {
  separatedVoSourceSchema,
  separatedVoRequest
} from '../../tools/production/scene-separated-vo'
const id = '11111111-1111-4111-8111-111111111111'
const source = separatedVoSourceSchema.parse({
  experimentId: 'act1-scene1-separated-vo-20260904',
  projectId: id,
  slotId: id,
  stillRevisionId: id,
  stillSha256: 'a'.repeat(64),
  sourceAudioRevisionId: id,
  sourceAudioSha256: 'b'.repeat(64),
  sourceAudioJobId: id,
  sourceAudioExperimentId: 'act1-scene1-dialogue-20260904-audio-01-spoken',
  spokenText:
    "I don't understand why the bill's so high. Why are y'all charging more than the estimate?",
  durationSeconds: 12
})
describe('one isolated spoken-only request', () => {
  it('keeps the whole spoken line and only two pinned references, no slot attachment', () => {
    const r = separatedVoRequest(
      source,
      'c'.repeat(64),
      id,
      `Latoya says <d>${source.spokenText}</d> then closes her mouth.`
    )
    expect(r.ownerType).toBe('free')
    expect(r.ownerId).toBeNull()
    expect(r.attachToSlot).toBe(false)
    expect(r.uploads).toEqual([
      { payloadPath: 'reference_image_urls[]', revisionId: id },
      { payloadPath: 'reference_audio_urls[]', revisionId: id }
    ])
    expect(r.providerInput.duration).toBe(12)
    expect(r.providerInput.resolution).toBe('768P')
  })
  it('rejects missing dialogue and accidental thought text', () => {
    expect(() => separatedVoRequest(source, 'c'.repeat(64), id, 'Silence')).toThrow()
    expect(() =>
      separatedVoRequest(source, 'c'.repeat(64), id, source.spokenText + ' Polite costs nothing.')
    ).toThrow()
    expect(() =>
      separatedVoRequest(source, 'c'.repeat(64), id, source.spokenText + ' INNER')
    ).toThrow()
  })
  it('rejects a second dialogue block', () => {
    expect(() =>
      separatedVoRequest(source, 'c'.repeat(64), id, `<d>${source.spokenText}</d><d>More.</d>`)
    ).toThrow()
  })
  it('rejects changing experiment scope or picture duration', () => {
    expect(separatedVoSourceSchema.safeParse({ ...source, durationSeconds: 15 }).success).toBe(
      false
    )
    expect(
      separatedVoSourceSchema.safeParse({
        ...source,
        sourceAudioExperimentId: 'act1-scene1-dialogue-20260904-audio-01-inner'
      }).success
    ).toBe(false)
  })
})
