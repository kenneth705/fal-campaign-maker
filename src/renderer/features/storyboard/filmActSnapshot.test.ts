import { describe, expect, it } from 'vitest'
import { audio, doc, video } from '@shared/editor/test-fixtures'
import { collectAudioClips } from '../editor/preview-engine/audio-manager'
import { captureFilmAct } from './filmActSnapshot'

describe('Film act capture', () => {
  it('keeps full-film audio timing, trims, mix, cross-cut spill and later act boundaries', () => {
    const film = doc({
      markers: [
        { id: 'act-a', kind: 'act', refId: 'a', name: 'A', time: 10 },
        { id: 'act-b', kind: 'act', refId: 'b', name: 'B', time: 30 }
      ],
      clips: [
        video({ id: 'shot1', timelineStart: 10 }),
        video({ id: 'shot2', timelineStart: 15 }),
        video({ id: 'later', timelineStart: 30 }),
        audio({
          id: 'narration',
          timelineStart: 9,
          sourceIn: 2,
          sourceOut: 18,
          volume: 0.4,
          fadeIn: 1,
          fadeOut: 2
        }),
        audio({ id: 'monologue', timelineStart: 13, sourceIn: 1, sourceOut: 15, speed: 2 }),
        audio({ id: 'muted', timelineStart: 12, muted: true })
      ]
    })
    const captured = captureFilmAct(film, 'a', 'film', 7)!
    expect(captured).toMatchObject({ start: 10, end: 30, revision: 7 })
    expect(captured.document).toEqual(film)
    expect(captured.document).not.toBe(film)
    expect(collectAudioClips(captured.document)).toEqual(collectAudioClips(film))
    expect(collectAudioClips(captured.document)).toMatchObject([
      { clipId: 'narration', timelineStart: 9, sourceIn: 2, volume: 0.4, fadeIn: 1, fadeOut: 2 },
      { clipId: 'monologue', timelineStart: 13, duration: 7, sourceIn: 1, speed: 2 }
    ])
    film.timeline.clips[0]!.timelineStart = 99
    expect(captured.document.timeline.clips[0]!.timelineStart).toBe(10)
  })

  it('uses audio spill as the last act end and only falls back when no act marker exists', () => {
    const film = doc({
      markers: [{ id: 'a', kind: 'act', refId: 'a', name: 'A', time: 10 }],
      clips: [
        video({ id: 'shot', timelineStart: 10 }),
        audio({ id: 'voice', timelineStart: 12, sourceOut: 9 })
      ]
    })
    expect(captureFilmAct(film, 'a', 'film', 1)?.end).toBe(21)
    expect(captureFilmAct(film, 'unsynced', 'film', 1)).toBeNull()
    expect(captureFilmAct(film, null, 'film', 1)).toBeNull()
    film.timeline.markers[0]!.time = 40
    expect(() => captureFilmAct(film, 'a', 'film', 1)).toThrow(/no playable range/)
  })
})
