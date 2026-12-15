import type { StoreApi } from 'zustand'
import { isMediaClip, type AudioClip, type EditorDocument } from '@shared/editor/document'
import { linkPartnerIds, normalizeLinks } from '@shared/editor/links'
import { TIMELINE_EPSILON_SECONDS, clipDuration, clipEnd } from '@shared/editor/query'
import type { EditorStoreState, MediaInfo } from '../store/types'

/**
 * In-editor take swap: the mounted-editor mirror of the assembly executor's
 * replaceSource semantics (untrimmed members adopt the new take's duration,
 * trimmed members keep their timing clamped into the new source; the audio
 * partner follows the take's audio stream). Downstream clips ripple by the
 * group's length change so a longer take never overlaps the next clip; if the
 * ripple itself would collide, the swapped clips are clamped to fit instead.
 * ONE undo entry via applyExternal.
 *
 * Returns the post-swap member clip ids — callers MUST re-bind them
 * (assembly.bind) when the membership changed, or the next assemble/land will
 * mint duplicate audio partners — plus which geometry branch ran, so the
 * caller can tell the user when the take was silently trimmed to fit.
 */
export type SwapOutcome = 'rippled' | 'clamped' | 'no-op'

export function swapGroupSource(
  store: StoreApi<EditorStoreState>,
  clipId: string,
  revisionId: string,
  media: MediaInfo
): { memberIds: string[]; outcome: SwapOutcome } {
  if (media.durationSeconds === undefined || media.durationSeconds <= 0) {
    throw new Error(`Missing probed duration for revision ${revisionId}`)
  }
  const newDuration = media.durationSeconds
  const result: { memberIds: string[]; outcome: SwapOutcome } = {
    memberIds: [],
    outcome: 'no-op'
  }

  store.getState().applyExternal((doc: EditorDocument) => {
    const clicked = doc.timeline.clips.find((clip) => clip.id === clipId)
    const takeRevision =
      clicked !== undefined && isMediaClip(clicked) ? clicked.source.revisionId : null
    const memberIds = new Set([
      clipId,
      ...linkPartnerIds(doc.timeline.clips, clipId).filter((id) => {
        const partner = doc.timeline.clips.find((clip) => clip.id === id)
        if (partner === undefined) return false
        if (partner.kind === 'placeholder') return true
        if (!isMediaClip(partner)) return false
        // Disassembled stems share the linkId but NOT the take's revision — they
        // must neither be re-sourced to the new take nor enter the binding.
        return takeRevision !== null && partner.source.revisionId === takeRevision
      })
    ])
    const originalMembers = doc.timeline.clips.filter((clip) => memberIds.has(clip.id))
    const oldGroupEnd = Math.max(...originalMembers.map((clip) => clipEnd(clip)), 0)
    const mediaIndex = store.getState().mediaIndex
    let sharedLinkId: string | null = null
    let videoMemberId: string | null = null
    let hasAudioMember = false

    let clips = doc.timeline.clips.flatMap((clip) => {
      if (!memberIds.has(clip.id)) return [clip]
      if (!isMediaClip(clip)) return [clip]
      if (clip.kind === 'audio' && media.hasAudio !== true) return [] // take lost its audio
      const oldDuration = mediaIndex.get(clip.source.revisionId)?.durationSeconds
      const untrimmed =
        clip.sourceIn === 0 &&
        oldDuration !== undefined &&
        Math.abs(clip.sourceOut - oldDuration) < 1e-6
      let sourceIn = clip.sourceIn
      let sourceOut = untrimmed ? newDuration : Math.min(clip.sourceOut, newDuration)
      if (sourceIn >= sourceOut) {
        sourceIn = 0
        sourceOut = newDuration
      }
      if (clip.kind === 'video') videoMemberId = clip.id
      if (clip.kind === 'audio') hasAudioMember = true
      if (clip.linkId !== null) sharedLinkId = clip.linkId
      return [{ ...clip, source: { revisionId }, sourceIn, sourceOut }]
    })

    // Take gained audio and the group has no partner: mint one on the managed
    // (or first) audio track with the video member's timing.
    if (videoMemberId !== null && media.hasAudio === true && !hasAudioMember) {
      const video = clips.find((clip) => clip.id === videoMemberId)
      const audioTrack =
        doc.timeline.tracks.find((track) => track.type === 'audio' && track.assemblyManaged) ??
        doc.timeline.tracks.find((track) => track.type === 'audio')
      if (video && video.kind === 'video' && audioTrack) {
        const linkId = sharedLinkId ?? globalThis.crypto.randomUUID()
        clips = clips.map((clip) => (clip.id === video.id ? { ...clip, linkId } : clip))
        const partner: AudioClip = {
          kind: 'audio',
          id: globalThis.crypto.randomUUID(),
          trackId: audioTrack.id,
          timelineStart: video.timelineStart,
          linkId,
          slotId: video.slotId,
          source: { revisionId },
          sourceIn: video.sourceIn,
          sourceOut: video.sourceOut,
          speed: video.speed,
          volume: 1,
          fadeIn: 0,
          fadeOut: 0,
          muted: false,
          segmentId: null
        }
        clips = [...clips, partner]
        memberIds.add(partner.id)
      }
    }

    // Ripple downstream by the group's length change; if that would collide
    // (e.g. a spanning clip on another track), clamp the swap to fit instead.
    const members = clips.filter((clip) => memberIds.has(clip.id))
    const newGroupEnd = Math.max(...members.map((clip) => clipEnd(clip)), 0)
    const delta = newGroupEnd - oldGroupEnd
    if (Math.abs(delta) > TIMELINE_EPSILON_SECONDS) {
      const lockedTracks = new Set(
        doc.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
      )
      const shifted = clips.map((clip) => {
        if (memberIds.has(clip.id) || lockedTracks.has(clip.trackId)) return clip
        if (clip.timelineStart < oldGroupEnd - TIMELINE_EPSILON_SECONDS) return clip
        return { ...clip, timelineStart: Math.max(0, clip.timelineStart + delta) }
      })
      if (hasTrackOverlap(shifted)) {
        // Clamp the swapped members so the group keeps its old extent.
        result.outcome = 'clamped'
        clips = clips.map((clip) => {
          if (!memberIds.has(clip.id) || !isMediaClip(clip)) return clip
          const available = oldGroupEnd - clip.timelineStart
          if (clipDuration(clip) <= available + TIMELINE_EPSILON_SECONDS) return clip
          return { ...clip, sourceOut: clip.sourceIn + available * clip.speed }
        })
      } else {
        result.outcome = 'rippled'
        clips = shifted
      }
    }

    result.memberIds = clips
      .filter((clip) => memberIds.has(clip.id))
      .map((clip) => clip.id)
    return { ...doc, timeline: { ...doc.timeline, clips: normalizeLinks(clips) } }
  })

  return result
}

function hasTrackOverlap(clips: EditorDocument['timeline']['clips']): boolean {
  const byTrack = new Map<string, typeof clips>()
  for (const clip of clips) {
    byTrack.set(clip.trackId, [...(byTrack.get(clip.trackId) ?? []), clip])
  }
  for (const trackClips of byTrack.values()) {
    const sorted = [...trackClips].sort((a, b) => a.timelineStart - b.timelineStart)
    for (let i = 0; i + 1 < sorted.length; i += 1) {
      const left = sorted[i]
      const right = sorted[i + 1]
      if (!left || !right) continue
      if (clipEnd(left) > right.timelineStart + TIMELINE_EPSILON_SECONDS) return true
    }
  }
  return false
}
