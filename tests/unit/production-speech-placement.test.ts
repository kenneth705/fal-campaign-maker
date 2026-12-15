import { expect, it } from 'vitest'
import {
  createEmptyDocument,
  type AudioClip,
  type PlaceholderClip
} from '../../src/shared/editor/document'
import {
  innerVoiceDialogueCollisions,
  speechCollisions
} from '../../tools/production/speech-placement'
function fixture() {
  const document = createEmptyDocument('11111111-1111-4111-8111-111111111111')
  document.timeline.tracks = [
    { id: 'v', type: 'video', name: 'V1', assemblyManaged: true, muted: false, locked: false },
    {
      id: 'mono',
      type: 'audio',
      name: 'Monologue',
      assemblyManaged: false,
      muted: false,
      locked: false
    }
  ]
  document.timeline.clips = [
    {
      id: 'spoken-picture',
      kind: 'placeholder',
      trackId: 'v',
      slotId: 'spoken-slot',
      timelineStart: 9,
      duration: 10
    } as PlaceholderClip,
    {
      id: 'inner',
      kind: 'audio',
      trackId: 'mono',
      slotId: 'inner-slot',
      timelineStart: 0,
      sourceIn: 0,
      sourceOut: 3.56,
      speed: 1,
      muted: false,
      volume: 1
    } as AudioClip
  ]
  return document
}
it('blocks the known Sevens act-start inner voice and planned dialogue even before videos exist', () => {
  const collisions = speechCollisions(fixture(), 0, 38.69, new Set(['spoken-slot']))
  expect(collisions.map(({ kind, overlapSeconds }) => ({ kind, overlapSeconds }))).toEqual([
    { kind: 'dialogue', overlapSeconds: 10 },
    { kind: 'monologue', overlapSeconds: 3.56 }
  ])
})
it('permits a genuinely empty interval and exact touching boundaries', () => {
  expect(speechCollisions(fixture(), 3.56, 5.44, new Set(['spoken-slot']))).toEqual([])
})
it('muted inner voice does not block narration, while planned spoken shots still do', () => {
  const document = fixture()
  ;(document.timeline.clips[1] as AudioClip).muted = true
  expect(speechCollisions(document, 0, 5, new Set(['spoken-slot']))).toEqual([])
  expect(speechCollisions(document, 10, 2, new Set(['spoken-slot']))[0]?.kind).toBe('dialogue')
})
it('reports inner voice crossing a dialogue-bearing cut without changing either clip', () => {
  const document = fixture()
  ;(document.timeline.clips[1] as AudioClip).sourceOut = 12
  const before = JSON.stringify(document)
  const overlaps = innerVoiceDialogueCollisions(document, new Set(['spoken-slot']))
  expect(overlaps[0]?.collisions[0]?.overlapSeconds).toBe(3)
  expect(JSON.stringify(document)).toBe(before)
})
