import { describe, expect, it } from 'vitest'
import { narrationPlacementEvidence } from './narration-placements'
import { audio, doc } from './test-fixtures'

describe('narration placement recovery evidence', () => {
  it('preserves manual VO across every overlapped act, including muted audio, but not touching boundaries', () => {
    const document = doc({
      tracks: [
        { id: 'vo', type: 'audio', name: 'VO', assemblyManaged: false, muted: true, locked: false }
      ],
      markers: [
        { id: 'b', kind: 'act', refId: 'b', name: 'B', time: 10 },
        { id: 'a', kind: 'act', refId: 'a', name: 'A', time: 0 },
        { id: 'c', kind: 'act', refId: 'c', name: 'C', time: 20 }
      ],
      clips: [audio({ id: 'manual', trackId: 'vo', timelineStart: 5, sourceOut: 15 })]
    })
    const before = structuredClone(document)
    const evidence = narrationPlacementEvidence(document)
    expect([...evidence.occupiedActIds]).toEqual(['a', 'b'])
    expect([...evidence.manualActIds]).toEqual(['a', 'b'])
    expect(document).toEqual(before)
  })

  it('keeps keyed provenance after moves and excludes source-audio or non-VO tracks', () => {
    const document = doc({
      tracks: [
        {
          id: 'vo',
          type: 'audio',
          name: 'VO',
          assemblyManaged: false,
          muted: false,
          locked: false
        },
        {
          id: 'source',
          type: 'audio',
          name: 'VO',
          assemblyManaged: true,
          muted: false,
          locked: false
        },
        {
          id: 'other',
          type: 'audio',
          name: 'Music',
          assemblyManaged: false,
          muted: false,
          locked: false
        }
      ],
      markers: [{ id: 'b', kind: 'act', refId: 'b', name: 'B', time: 10 }],
      clips: [
        audio({ id: 'keyed', trackId: 'vo', timelineStart: 10, voKey: 'a' }),
        audio({ id: 'source', trackId: 'source', voKey: 'source' }),
        audio({ id: 'music', trackId: 'other', voKey: 'music' })
      ]
    })
    const evidence = narrationPlacementEvidence(document)
    expect(evidence.occupiedActIds).toEqual(new Set(['a', 'b']))
    expect(evidence.manualActIds.size).toBe(0)
  })
})
