/**
 * Title insertion (RF-EDIT W10): drop a default title clip at the playhead on
 * the first text lane with room, minting a lane when none has any. ONE undo
 * entry either way (single commit, or addTrack+insert through applyExternal).
 */
import type { StoreApi } from 'zustand'
import type { EditorDocument, TextClip } from '@shared/editor/document'
import { applyOp, type TimelineOp } from '@shared/editor/ops'
import { clipEnd } from '@shared/editor/query'
import type { EditorStoreState } from '../store/types'

const DEFAULT_TITLE_SECONDS = 4

function mintTitleClip(trackId: string, timelineStart: number): TextClip {
  // Construct with EVERY field materialized — in-memory docs skip the zod
  // round-trip, so nothing may rely on schema defaults here.
  return {
    id: globalThis.crypto.randomUUID(),
    trackId,
    timelineStart,
    linkId: null,
    slotId: null,
    kind: 'text',
    duration: DEFAULT_TITLE_SECONDS,
    role: 'title',
    content: 'Title',
    style: {
      fontFamily: 'Inter',
      fontSize: 48,
      fontWeight: 'bold',
      italic: false,
      color: '#ffffff',
      align: 'center',
      letterSpacing: 0,
      lineHeight: 1.2,
      background: { enabled: false, color: '#000000', cornerRadius: 4, paddingX: 12, paddingY: 6 }
    },
    position: { x: 0.5, y: 0.5 },
    segmentId: null,
    characterId: null
  }
}

function laneIsFree(document: EditorDocument, trackId: string, start: number, end: number): boolean {
  return !document.timeline.clips.some(
    (clip) => clip.trackId === trackId && clip.timelineStart < end && clipEnd(clip) > start
  )
}

/** Returns the new clip's id (for selection), or null when the op was refused. */
export function insertTitleAtPlayhead(
  store: StoreApi<EditorStoreState>,
  time: number
): string | null {
  const state = store.getState()
  const document = state.doc
  const start = Math.max(0, time)
  const end = start + DEFAULT_TITLE_SECONDS

  const freeLane = document.timeline.tracks.find(
    (track) => track.type === 'text' && laneIsFree(document, track.id, start, end)
  )
  try {
    if (freeLane) {
      const clip = mintTitleClip(freeLane.id, start)
      state.commit({ type: 'insertClips', clips: [clip], overwrite: false })
      return clip.id
    }
    const textLaneCount = document.timeline.tracks.filter((track) => track.type === 'text').length
    const trackId = globalThis.crypto.randomUUID()
    const clip = mintTitleClip(trackId, start)
    const ops: TimelineOp[] = [
      {
        type: 'addTrack',
        track: {
          id: trackId,
          type: 'text',
          name: textLaneCount === 0 ? 'Titles' : `Titles ${textLaneCount + 1}`,
          muted: false,
          locked: false,
          assemblyManaged: false
        }
      },
      { type: 'insertClips', clips: [clip], overwrite: false }
    ]
    state.applyExternal((doc) => ops.reduce((acc, op) => applyOp(acc, op), doc))
    return clip.id
  } catch {
    return null
  }
}
