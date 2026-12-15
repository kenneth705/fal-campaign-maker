import {
  createEmptyDocument,
  imageClipSchema,
  textClipSchema,
  type AudioClip,
  type EditorDocument,
  type ImageClip,
  type PlaceholderClip,
  type TextClip,
  type VideoClip
} from './document'

/** Shared fixture builders for the editor core test suites. Not shipped code paths. */

export const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
export const SLOT_ID = '22222222-2222-4222-8222-222222222222'
export const REVISION_A = '33333333-3333-4333-8333-333333333333'
export const REVISION_B = '44444444-4444-4444-8444-444444444444'

export function video(partial: Partial<VideoClip> & { id: string }): VideoClip {
  return {
    kind: 'video',
    trackId: 'track-v1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    source: { revisionId: REVISION_A },
    sourceIn: 0,
    sourceOut: 5,
    speed: 1,
    videoFadeIn: 0,
    videoFadeOut: 0,
    opacity: 1,
    flipH: false,
    flipV: false,
    colorCorrection: null,
    masks: [],
    ...partial
  }
}

export function audio(partial: Partial<AudioClip> & { id: string }): AudioClip {
  return {
    kind: 'audio',
    trackId: 'track-a1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    source: { revisionId: REVISION_B },
    sourceIn: 0,
    sourceOut: 5,
    speed: 1,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    muted: false,
    pitchPreserve: true,
    segmentId: null,
    voKey: null,
    ...partial
  }
}

export function placeholder(partial: Partial<PlaceholderClip> & { id: string }): PlaceholderClip {
  return {
    kind: 'placeholder',
    trackId: 'track-v1',
    timelineStart: 0,
    linkId: null,
    slotId: SLOT_ID,
    duration: 5,
    label: 'Slot',
    ...partial
  }
}

export function image(partial: Partial<ImageClip> & { id: string }): ImageClip {
  return imageClipSchema.parse({
    kind: 'image',
    trackId: 'track-v1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    source: { revisionId: REVISION_A },
    duration: 5,
    ...partial
  })
}

export function textClip(partial: Partial<TextClip> & { id: string }): TextClip {
  return textClipSchema.parse({
    kind: 'text',
    trackId: 'track-t1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    duration: 5,
    content: 'Caption',
    style: {},
    ...partial
  })
}

export function doc(partial?: {
  clips?: EditorDocument['timeline']['clips']
  transitions?: EditorDocument['timeline']['transitions']
  markers?: EditorDocument['timeline']['markers']
  tracks?: EditorDocument['timeline']['tracks']
}): EditorDocument {
  const base = createEmptyDocument(PROJECT_ID)
  return {
    ...base,
    timeline: {
      ...base.timeline,
      tracks: partial?.tracks ?? [
        ...base.timeline.tracks,
        {
          id: 'track-v2',
          type: 'video',
          name: 'V2',
          muted: false,
          locked: false,
          assemblyManaged: false
        },
        {
          id: 'track-a2',
          type: 'audio',
          name: 'A2',
          muted: false,
          locked: false,
          assemblyManaged: false
        }
      ],
      clips: partial?.clips ?? [],
      transitions: partial?.transitions ?? [],
      markers: partial?.markers ?? []
    }
  }
}

/** Deterministic id mint for OpContext.newId. */
export function idCounter(prefix = 'gen'): () => string {
  let n = 0
  return () => {
    n += 1
    return `${prefix}-${n}`
  }
}
