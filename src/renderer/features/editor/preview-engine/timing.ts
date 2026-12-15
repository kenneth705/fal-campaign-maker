import type {
  ColorCorrection,
  EditorDocument,
  ImageClip,
  Mask,
  PlaceholderClip,
  TextClip,
  TransitionType,
  VideoClip
} from '@shared/editor/document'
import { clipDuration, clipEnd, sortedTrackClips, transitionForCut } from '@shared/editor/query'

/**
 * Pure compositor scene timing (RF-EDIT W4): given the document and a timeline
 * time, decide every layer the compositor should draw. This is the parity
 * oracle — its transition semantics MUST match the DOM preview scheduler
 * (both retired at W12b, frozen in timing-parity.frozen.ts):
 *
 * - xfades (dissolve/wipes) run start-at-cut over [cut, cut + d]: the incoming
 *   clip plays its real first frames while the OUTGOING clip's frozen last
 *   frame blends/wipes out ON TOP.
 * - dips split d/2: the color plate rises over [cut - d/2, cut] and falls over
 *   [cut, cut + d/2] (the legacy lowering split a dip into two half-fades).
 * - video edge fades preview as a black plate ramp.
 *
 * Unlike the DOM scheduler (single top clip — element pool limits), the
 * compositor stacks ALL unmuted video tracks bottom→top, which is what the
 * ffmpeg render does with its layers array. The dip/fade plate is computed
 * from the TOP visible clip only (scheduler parity).
 */

export type WipeType = 'wipe-left' | 'wipe-right' | 'wipe-up' | 'wipe-down'

/** Normalized rect (0..1 of output) that the OUTGOING clip still keeps. */
export interface WipeKeepRect {
  x: number
  y: number
  width: number
  height: number
}

export interface SceneVideoLayer {
  clipId: string
  /** null = placeholder slate (the engine renders a slate plate). */
  revisionId: string | null
  /** Placeholder slate label. */
  label: string | null
  /** Seconds into the source media. */
  sourceTime: number
  /** clip.speed — the decode advance rate while playing. */
  rate: number
  /** Static frame (outgoing freeze-frame handle): never advance this layer. */
  frozen: boolean
  /** Image clip (RF-EDIT W8): the source is a still, not a decodable video. */
  still: boolean
  /** Transition ramp opacity (dissolve fades the outgoing layer out). */
  opacity: number
  /** Static v2 clip opacity (schema-defaulted; read defensively). */
  clipOpacity: number
  flipH: boolean
  flipV: boolean
  /** v2 color correction (W10) — lowered to a compositor effect pass. */
  colorCorrection: ColorCorrection | null
  /** v2 clip masks (W10e) — frame-builder lowers masks[0] (upstream's one
   *  active mask per element; the UI never creates more). */
  masks: Mask[]
  /** Wipe mask on the OUTGOING layer: keep-region shrinks as progress → 1. */
  wipe: { type: WipeType; progress: number } | null
}

/** Active text clip (W10) — drawn ABOVE video layers and the dip/fade plate
 *  (matches the ffmpeg lowering, where drawtext/subtitles end the chain). */
export interface SceneTextLayer {
  clipId: string
  content: string
  style: TextClip['style']
  position: { x: number; y: number }
}

export interface ScenePlan {
  /** Draw order bottom → top. */
  layers: SceneVideoLayer[]
  /** Text layers above everything, in text-track array order. */
  textLayers: SceneTextLayer[]
  /** Full-frame dip/fade plate above video layers (below text). */
  overlay: { color: 'black' | 'white'; opacity: number } | null
  /** Topmost layer is a placeholder — show the slate. */
  slate: { label: string } | null
  /** Upcoming clips worth warming the decoder for. */
  preloads: Array<{ revisionId: string; sourceTime: number }>
}

const LOOKAHEAD_SECONDS = 2

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/**
 * The region the OUTGOING clip keeps at `progress` (0..1 of the output frame).
 * Matches the DOM scheduler's outgoingWipeClipPath insets, which match ffmpeg
 * xfade: wipe-left = edge travels left (incoming appears on the right) → the
 * outgoing keeps a shrinking LEFT region.
 */
export function wipeKeepRect(type: WipeType, progress: number): WipeKeepRect {
  const claimed = clamp01(progress)
  switch (type) {
    case 'wipe-left':
      return { x: 0, y: 0, width: 1 - claimed, height: 1 }
    case 'wipe-right':
      return { x: claimed, y: 0, width: 1 - claimed, height: 1 }
    case 'wipe-up':
      return { x: 0, y: 0, width: 1, height: 1 - claimed }
    case 'wipe-down':
      return { x: 0, y: claimed, width: 1, height: 1 - claimed }
  }
}

function sourceTimeAt(clip: VideoClip, offset: number): number {
  return clip.sourceIn + offset * clip.speed
}

type SceneClip = VideoClip | ImageClip | PlaceholderClip

function isSceneClip(clip: { kind: string }): clip is SceneClip {
  // Text layers land with the W10 feature UI (stills joined at W8).
  return clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'placeholder'
}

function baseLayer(clip: SceneClip, time: number): SceneVideoLayer {
  if (clip.kind === 'placeholder') {
    return {
      clipId: clip.id,
      revisionId: null,
      label: clip.label,
      sourceTime: 0,
      rate: 1,
      frozen: false,
      still: false,
      opacity: 1,
      clipOpacity: 1,
      flipH: false,
      flipV: false,
      colorCorrection: null,
      masks: [],
      wipe: null
    }
  }
  if (clip.kind === 'image') {
    return {
      clipId: clip.id,
      revisionId: clip.source.revisionId,
      label: null,
      sourceTime: 0,
      rate: 0,
      frozen: false,
      still: true,
      opacity: 1,
      clipOpacity: clip.opacity ?? 1,
      flipH: clip.flipH === true,
      flipV: clip.flipV === true,
      colorCorrection: clip.colorCorrection ?? null,
      masks: clip.masks ?? [],
      wipe: null
    }
  }
  return {
    clipId: clip.id,
    revisionId: clip.source.revisionId,
    label: null,
    sourceTime: sourceTimeAt(clip, time - clip.timelineStart),
    rate: clip.speed,
    frozen: false,
    still: false,
    opacity: 1,
    clipOpacity: clip.opacity ?? 1,
    flipH: clip.flipH === true,
    flipV: clip.flipV === true,
    colorCorrection: clip.colorCorrection ?? null,
    masks: clip.masks ?? [],
    wipe: null
  }
}

/** Frozen last-frame handle of the outgoing clip, drawn above the incoming. */
function outgoingLayer(
  previous: VideoClip,
  type: TransitionType,
  progress: number
): SceneVideoLayer {
  const isWipe = type.startsWith('wipe-')
  return {
    clipId: previous.id,
    revisionId: previous.source.revisionId,
    label: null,
    // Matches the scheduler's freeze-frame handle (and ffmpeg's -sseof grab).
    sourceTime: Math.max(previous.sourceIn, previous.sourceOut - 0.001),
    rate: previous.speed,
    frozen: true,
    still: false,
    opacity: type === 'dissolve' ? 1 - progress : 1,
    clipOpacity: previous.opacity ?? 1,
    flipH: previous.flipH === true,
    flipV: previous.flipV === true,
    colorCorrection: previous.colorCorrection ?? null,
    masks: previous.masks ?? [],
    wipe: isWipe ? { type: type as WipeType, progress } : null
  }
}

export function planScene(document: EditorDocument, time: number): ScenePlan {
  const layers: SceneVideoLayer[] = []
  const textLayers: SceneTextLayer[] = []
  const preloads: ScenePlan['preloads'] = []
  let overlay: ScenePlan['overlay'] = null
  let slate: ScenePlan['slate'] = null
  let topClip: SceneClip | null = null
  let topSiblings: SceneClip[] = []
  let topIndex = -1

  const videoTracks = document.timeline.tracks.filter(
    (track) => track.type === 'video' && !track.muted
  )

  // Track array order = stacking order (later tracks on top), matching both the
  // legacy scheduler's topmost pick and the retired manifest's layer order.
  for (const track of videoTracks) {
    const siblings = sortedTrackClips(document, track.id).filter(isSceneClip)
    const index = siblings.findIndex(
      (candidate) => candidate.timelineStart <= time && clipEnd(candidate) > time
    )
    const clip = index >= 0 ? siblings[index] : undefined
    if (!clip) continue

    layers.push(baseLayer(clip, time))
    topClip = clip
    topSiblings = siblings
    topIndex = index

    // Outgoing xfade handle from the cut BEHIND this clip.
    const previous = index > 0 ? siblings[index - 1] : undefined
    const prevTransition = previous ? transitionForCut(document, previous.id, clip.id) : null
    if (previous && prevTransition && previous.kind === 'video') {
      const local = time - clip.timelineStart
      const isXfade =
        prevTransition.type === 'dissolve' || prevTransition.type.startsWith('wipe-')
      if (isXfade && local >= 0 && local < prevTransition.duration) {
        layers.push(outgoingLayer(previous, prevTransition.type, local / prevTransition.duration))
      }
    }

    // Decoder warm-up for the next cut on this track.
    const next = index >= 0 ? siblings[index + 1] : undefined
    if (
      next &&
      next.kind === 'video' &&
      next.timelineStart > time &&
      next.timelineStart - time <= LOOKAHEAD_SECONDS
    ) {
      preloads.push({ revisionId: next.source.revisionId, sourceTime: next.sourceIn })
    }
  }

  // Dip plates + edge fades from the TOP visible clip only (scheduler parity).
  if (topClip) {
    const clip = topClip
    const next = topSiblings[topIndex + 1]
    if (next) {
      const transition = transitionForCut(document, clip.id, next.id)
      if (transition && (transition.type === 'dip-to-black' || transition.type === 'dip-to-white')) {
        const cut = clipEnd(clip)
        const half = transition.duration / 2
        if (time >= cut - half && time < cut) {
          overlay = {
            color: transition.type === 'dip-to-white' ? 'white' : 'black',
            opacity: (time - (cut - half)) / half
          }
        }
      }
    }
    if (!overlay && topIndex > 0) {
      const previous = topSiblings[topIndex - 1]
      const prevTransition = previous ? transitionForCut(document, previous.id, clip.id) : null
      if (
        prevTransition &&
        (prevTransition.type === 'dip-to-black' || prevTransition.type === 'dip-to-white')
      ) {
        const local = time - clip.timelineStart
        const half = prevTransition.duration / 2
        if (local >= 0 && local < half) {
          overlay = {
            color: prevTransition.type === 'dip-to-white' ? 'white' : 'black',
            opacity: 1 - local / half
          }
        }
      }
    }
    if (!overlay && (clip.kind === 'video' || clip.kind === 'image')) {
      const local = time - clip.timelineStart
      const duration = clipDuration(clip)
      if (clip.videoFadeIn > 0 && local < clip.videoFadeIn) {
        overlay = { color: 'black', opacity: 1 - local / clip.videoFadeIn }
      } else if (clip.videoFadeOut > 0 && duration - local < clip.videoFadeOut) {
        overlay = { color: 'black', opacity: 1 - (duration - local) / clip.videoFadeOut }
      }
    }
    if (clip.kind === 'placeholder') {
      slate = { label: clip.label }
    }
  }

  // Text tracks (W10): every active text clip with content, track order =
  // stacking order. Muted text tracks hide their captions/titles.
  for (const track of document.timeline.tracks) {
    if (track.type !== 'text' || track.muted) continue
    for (const clip of sortedTrackClips(document, track.id)) {
      if (clip.kind !== 'text') continue
      if (clip.timelineStart > time || clipEnd(clip) <= time) continue
      if (clip.content.length === 0) continue
      textLayers.push({
        clipId: clip.id,
        content: clip.content,
        style: clip.style,
        position: clip.position
      })
    }
  }

  return { layers, textLayers, overlay, slate, preloads }
}

/** Fade envelope gain for an audio clip at `local` seconds in (scheduler parity). */
export function audioEnvelopeGain(
  clip: { fadeIn: number; fadeOut: number },
  local: number,
  duration: number
): number {
  let gain = 1
  if (clip.fadeIn > 0 && local < clip.fadeIn) gain = Math.min(gain, local / clip.fadeIn)
  if (clip.fadeOut > 0 && duration - local < clip.fadeOut) {
    gain = Math.min(gain, Math.max(0, (duration - local) / clip.fadeOut))
  }
  return clamp01(gain)
}
