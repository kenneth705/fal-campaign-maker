import { describe, expect, it } from 'vitest'
import { editorDocumentSchema, type EditorDocument, type TransitionType } from '@shared/editor/document'
import { audioEnvelopeGain, planScene, wipeKeepRect, type WipeType } from './timing'
import { FROZEN_SCHEDULER } from './timing-parity.frozen'

/**
 * RF-EDIT W4 parity oracle, refrozen at W12b: the compositor scene planner
 * must agree with the legacy DOM scheduler's semantics on every transition
 * window, ramp value, and fade plate. The scheduler (which mirrored the
 * derive.ts render lowering) was deleted at W12b — its outputs at every
 * sampled point live on as FROZEN constants in timing-parity.frozen.ts, so
 * agreement here is still agreement with the retired render truth.
 */

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const REV_A = '22222222-2222-4222-8222-222222222222'
const REV_B = '33333333-3333-4333-8333-333333333333'
const REV_AUDIO = '44444444-4444-4444-8444-444444444444'

function makeDoc(options: {
  transition?: { type: TransitionType; duration: number }
  videoFadeIn?: number
  videoFadeOut?: number
  audio?: { fadeIn?: number; fadeOut?: number; volume?: number }
  placeholder?: boolean
}): EditorDocument {
  const clipA = {
    id: 'clip-a',
    trackId: 'track-v1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    kind: 'video',
    source: { revisionId: REV_A },
    sourceIn: 0,
    sourceOut: 4,
    speed: 1,
    videoFadeIn: options.videoFadeIn ?? 0,
    videoFadeOut: options.videoFadeOut ?? 0
  }
  const clipB = options.placeholder
    ? {
        id: 'clip-b',
        trackId: 'track-v1',
        timelineStart: 4,
        linkId: null,
        slotId: PROJECT_ID,
        kind: 'placeholder',
        duration: 4,
        label: 'Shot 2'
      }
    : {
        id: 'clip-b',
        trackId: 'track-v1',
        timelineStart: 4,
        linkId: null,
        slotId: null,
        kind: 'video',
        source: { revisionId: REV_B },
        sourceIn: 1,
        sourceOut: 5,
        speed: 1,
        videoFadeIn: 0,
        videoFadeOut: 0
      }
  const audioClip = {
    id: 'clip-audio',
    trackId: 'track-a1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    kind: 'audio',
    source: { revisionId: REV_AUDIO },
    sourceIn: 0,
    sourceOut: 6,
    speed: 1,
    volume: options.audio?.volume ?? 0.8,
    fadeIn: options.audio?.fadeIn ?? 0,
    fadeOut: options.audio?.fadeOut ?? 0,
    muted: false
  }
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId: PROJECT_ID,
    timeline: {
      id: 'timeline-1',
      tracks: [
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
        { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
      ],
      clips: [clipA, clipB, audioClip],
      transitions: options.transition
        ? [
            {
              id: 'transition-1',
              trackId: 'track-v1',
              leftClipId: 'clip-a',
              rightClipId: 'clip-b',
              type: options.transition.type,
              duration: options.transition.duration
            }
          ]
        : [],
      markers: []
    },
    settings: {}
  }) as EditorDocument
}

describe('planScene ↔ frozen scheduler parity', () => {
  it('matches the frozen scheduler outside any transition window', () => {
    const doc = makeDoc({})
    for (const frozen of FROZEN_SCHEDULER.basePrimary) {
      const scene = planScene(doc, frozen.time)
      expect(scene.layers).toHaveLength(1)
      const layer = scene.layers[0]!
      expect(layer.clipId).toBe(frozen.clipId)
      expect(layer.revisionId).toBe(frozen.revisionId)
      expect(layer.sourceTime).toBeCloseTo(frozen.sourceTime, 9)
      expect(layer.frozen).toBe(false)
      expect(scene.overlay).toBeNull()
    }
  })

  it('dissolve: frozen outgoing handle above the incoming, same ramp as the frozen scheduler', () => {
    const doc = makeDoc({ transition: { type: 'dissolve', duration: 1 } })
    for (const frozen of FROZEN_SCHEDULER.dissolveIncoming) {
      const scene = planScene(doc, frozen.time)
      expect(scene.layers).toHaveLength(2)
      const [incoming, outgoing] = scene.layers
      expect(incoming!.clipId).toBe('clip-b')
      expect(incoming!.frozen).toBe(false)
      expect(outgoing!.clipId).toBe('clip-a')
      expect(outgoing!.frozen).toBe(true)
      expect(outgoing!.opacity).toBeCloseTo(frozen.opacity, 9)
      expect(outgoing!.sourceTime).toBeCloseTo(frozen.sourceTime, 9)
      expect(outgoing!.wipe).toBeNull()
    }
    // Window ends exactly at cut + duration.
    expect(planScene(doc, 5.0).layers).toHaveLength(1)
    // And has not started before the cut.
    expect(planScene(doc, 3.99).layers).toHaveLength(1)
  })

  const WIPES: WipeType[] = ['wipe-left', 'wipe-right', 'wipe-up', 'wipe-down']
  for (const type of WIPES) {
    it(`${type}: keep-rect matches the frozen scheduler's clip-path inset`, () => {
      const doc = makeDoc({ transition: { type, duration: 1 } })
      for (const frozen of FROZEN_SCHEDULER.wipes[type]) {
        const scene = planScene(doc, frozen.time)
        const outgoing = scene.layers[1]!
        expect(outgoing.wipe?.type).toBe(type)
        expect(outgoing.opacity).toBe(1)
        const actual = wipeKeepRect(type, outgoing.wipe!.progress)
        expect(actual.x).toBeCloseTo(frozen.keepRect.x, 9)
        expect(actual.y).toBeCloseTo(frozen.keepRect.y, 9)
        expect(actual.width).toBeCloseTo(frozen.keepRect.width, 9)
        expect(actual.height).toBeCloseTo(frozen.keepRect.height, 9)
      }
    })
  }

  for (const type of ['dip-to-black', 'dip-to-white'] as const) {
    it(`${type}: plate ramps match the frozen scheduler on both halves`, () => {
      const doc = makeDoc({ transition: { type, duration: 1 } })
      // Rising half [cut - d/2, cut), falling half [cut, cut + d/2).
      for (const frozen of FROZEN_SCHEDULER.dips[type]) {
        const scene = planScene(doc, frozen.time)
        expect(scene.overlay).not.toBeNull()
        expect(scene.overlay!.color).toBe(frozen.color)
        expect(scene.overlay!.opacity).toBeCloseTo(frozen.opacity, 9)
        // Dips never produce a frozen handle.
        expect(scene.layers).toHaveLength(1)
      }
      expect(planScene(doc, 4.5).overlay).toBeNull()
      expect(planScene(doc, 3.49).overlay).toBeNull()
    })
  }

  it('video edge fades produce the same black plate as the frozen scheduler', () => {
    const doc = makeDoc({ videoFadeIn: 1, videoFadeOut: 1 })
    for (const frozen of FROZEN_SCHEDULER.fades) {
      const scene = planScene(doc, frozen.time)
      expect(scene.overlay).not.toBeNull()
      expect(scene.overlay!.color).toBe(frozen.color)
      expect(scene.overlay!.opacity).toBeCloseTo(frozen.opacity, 9)
    }
    expect(planScene(doc, 2.0).overlay).toBeNull()
  })

  it('placeholder clips become a slate, never a texture layer', () => {
    const doc = makeDoc({ placeholder: true })
    const scene = planScene(doc, 5)
    expect(scene.slate).toEqual({ label: 'Shot 2' })
    expect(scene.layers).toHaveLength(1)
    expect(scene.layers[0]!.revisionId).toBeNull()
  })

  it('preloads the next clip inside the 2s lookahead, like the frozen scheduler', () => {
    const doc = makeDoc({})
    const scene = planScene(doc, 2.5)
    expect(scene.preloads).toEqual([
      {
        revisionId: FROZEN_SCHEDULER.preloadAt2_5.revisionId,
        sourceTime: FROZEN_SCHEDULER.preloadAt2_5.sourceTime
      }
    ])
    expect(planScene(doc, 1.0).preloads).toHaveLength(0)
  })

  it('muted video tracks contribute no layers', () => {
    const doc = makeDoc({})
    const muted: EditorDocument = {
      ...doc,
      timeline: {
        ...doc.timeline,
        tracks: doc.timeline.tracks.map((track) =>
          track.id === 'track-v1' ? { ...track, muted: true } : track
        )
      }
    }
    expect(planScene(muted, 1).layers).toHaveLength(0)
  })
})

describe('planScene image stills (RF-EDIT W8)', () => {
  const IMAGE_REV = '55555555-5555-4555-8555-555555555555'

  function makeImageDoc(options: { videoFadeIn?: number } = {}): EditorDocument {
    return editorDocumentSchema.parse({
      schemaVersion: 2,
      projectId: PROJECT_ID,
      timeline: {
        id: 'timeline-1',
        tracks: [
          { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: false },
          { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: false }
        ],
        clips: [
          {
            id: 'clip-image',
            trackId: 'track-v1',
            timelineStart: 1,
            linkId: null,
            slotId: null,
            kind: 'image',
            source: { revisionId: IMAGE_REV },
            duration: 5,
            videoFadeIn: options.videoFadeIn ?? 0,
            flipH: true,
            opacity: 0.5
          }
        ],
        transitions: [],
        markers: []
      },
      settings: {}
    }) as EditorDocument
  }

  it('plans an image clip as a non-advancing still layer', () => {
    const scene = planScene(makeImageDoc(), 3)
    expect(scene.layers).toHaveLength(1)
    expect(scene.layers[0]).toMatchObject({
      clipId: 'clip-image',
      revisionId: IMAGE_REV,
      still: true,
      frozen: false,
      sourceTime: 0,
      rate: 0,
      clipOpacity: 0.5,
      flipH: true
    })
    expect(scene.slate).toBeNull()
    // Stills never enter the decoder warm-up list.
    expect(scene.preloads).toEqual([])
  })

  it('image edge fades produce the same black plate as video clips', () => {
    const scene = planScene(makeImageDoc({ videoFadeIn: 2 }), 1.5)
    expect(scene.overlay).toEqual({ color: 'black', opacity: 0.75 })
  })

  it('video layers report still: false', () => {
    const scene = planScene(makeDoc({}), 0.5)
    expect(scene.layers[0]).toMatchObject({ still: false })
  })
})

describe('audioEnvelopeGain ↔ frozen planAudio parity', () => {
  it('matches the frozen scheduler volumes across fade ramps', () => {
    for (const frozen of FROZEN_SCHEDULER.audioVolumes) {
      const actual = 0.8 * audioEnvelopeGain({ fadeIn: 1, fadeOut: 2 }, frozen.time, 6)
      expect(actual).toBeCloseTo(frozen.volume, 9)
    }
  })
})
