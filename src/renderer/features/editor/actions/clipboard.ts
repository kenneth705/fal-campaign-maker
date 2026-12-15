import type { CutTransition, EditorClip, EditorDocument } from '@shared/editor/document'
import { applyOp, type TimelineOp } from '@shared/editor/ops'
import { clipDuration, clipEnd, clipsAtTime } from '@shared/editor/query'
import { linkPartnerIds } from '@shared/editor/links'
import type { StoreApi } from 'zustand'
import type { EditorStoreState } from '../store/types'

/**
 * Renderer-memory clipboard (RF-EDIT W7). Contract from the design report:
 * paste re-mints clip ids and ONE fresh linkId per original group, nulls
 * slotId (a pasted copy is never assembly-bound), keeps segmentId (N clips
 * referencing one dialogue segment is legal), and carries transitions whose
 * both sides were copied. Paste lands at the playhead with the block's
 * relative layout intact, on the ORIGINAL tracks; paste-insert opens a gap
 * first (insertGap + insert in ONE applyExternal — the W5 composite).
 */

interface ClipboardPayload {
  clips: EditorClip[]
  transitions: CutTransition[]
}

let payload: ClipboardPayload | null = null

/** Selection + link partners, snapshotted. Returns the copied clip count. */
export function copySelection(store: StoreApi<EditorStoreState>): number {
  const state = store.getState()
  const ids = new Set(state.session.selection)
  if (ids.size === 0) return 0
  for (const id of [...ids]) {
    for (const partner of linkPartnerIds(state.doc.timeline.clips, id)) ids.add(partner)
  }
  const clips = state.doc.timeline.clips.filter((clip) => ids.has(clip.id))
  const transitions = state.doc.timeline.transitions.filter(
    (transition) => ids.has(transition.leftClipId) && ids.has(transition.rightClipId)
  )
  payload = {
    clips: structuredClone(clips),
    transitions: structuredClone(transitions)
  }
  return clips.length
}

export function clipboardCount(): number {
  return payload?.clips.length ?? 0
}

interface RemintedBlock {
  clips: EditorClip[]
  transitionOps: TimelineOp[]
  blockDuration: number
}

/** Fresh ids/links, times shifted so the block's first clip lands at `at`. */
function remintBlock(source: ClipboardPayload, at: number): RemintedBlock {
  const blockStart = Math.min(...source.clips.map((clip) => clip.timelineStart))
  const blockEnd = Math.max(...source.clips.map((clip) => clipEnd(clip)))
  const offset = at - blockStart
  const idMap = new Map<string, string>()
  const linkIdMap = new Map<string, string>()
  const clips = source.clips.map((clip) => {
    const id = globalThis.crypto.randomUUID()
    idMap.set(clip.id, id)
    let linkId: string | null = null
    if (clip.linkId !== null) {
      linkId = linkIdMap.get(clip.linkId) ?? globalThis.crypto.randomUUID()
      linkIdMap.set(clip.linkId, linkId)
    }
    const base = { ...clip, id, linkId, timelineStart: clip.timelineStart + offset }
    // A pasted copy is plain media — never a bound slot's display cache.
    return (clip.kind === 'placeholder' ? base : { ...base, slotId: null }) as EditorClip
  })
  const transitionOps: TimelineOp[] = source.transitions.flatMap((transition) => {
    const leftClipId = idMap.get(transition.leftClipId)
    const rightClipId = idMap.get(transition.rightClipId)
    if (!leftClipId || !rightClipId) return []
    return [
      {
        type: 'setTransition' as const,
        trackId: transition.trackId,
        leftClipId,
        rightClipId,
        transition: { type: transition.type, duration: transition.duration }
      }
    ]
  })
  return { clips, transitionOps, blockDuration: blockEnd - blockStart }
}

/** Every clipboard trackId must still exist with the right type. */
function tracksStillValid(document: EditorDocument, clips: EditorClip[]): boolean {
  const trackById = new Map(document.timeline.tracks.map((track) => [track.id, track]))
  return clips.every((clip) => {
    const track = trackById.get(clip.trackId)
    if (!track || track.locked) return false
    const expected = clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video'
    return track.type === expected
  })
}

/**
 * Paste at `at` (playhead). `insert` opens a gap of the block's length first
 * (ripple across all unlocked tracks — the product's story-sync semantic);
 * plain paste overwrites like a drag drop. ONE undo entry either way.
 * Returns false when the clipboard is empty or its tracks are gone.
 */
export function pasteAt(
  store: StoreApi<EditorStoreState>,
  at: number,
  options: { insert: boolean }
): boolean {
  if (!payload || payload.clips.length === 0) return false
  const state = store.getState()
  if (!tracksStillValid(state.doc, payload.clips)) return false
  const block = remintBlock(payload, at)
  try {
    state.applyExternal((doc) => {
      let next = doc
      if (options.insert) {
        // insertGap never splits straddlers (closeGap symmetry) — paste-insert
        // must razor the insertion point first so the gap actually opens here.
        const spanning = clipsAtTime(next, at).map((clip) => clip.id)
        if (spanning.length > 0) {
          next = applyOp(next, { type: 'splitClips', time: at, clipIds: spanning })
        }
        next = applyOp(next, { type: 'insertGap', time: at, duration: block.blockDuration })
      }
      next = applyOp(next, {
        type: 'insertClips',
        clips: block.clips,
        overwrite: !options.insert
      })
      for (const op of block.transitionOps) next = applyOp(next, op)
      return next
    })
    state.select(block.clips.map((clip) => clip.id), 'replace')
    return true
  } catch {
    return false
  }
}

/** Duplicate the selection right after its own block end (clipboard untouched). */
export function duplicateSelection(store: StoreApi<EditorStoreState>): boolean {
  const state = store.getState()
  const ids = new Set(state.session.selection)
  if (ids.size === 0) return false
  for (const id of [...ids]) {
    for (const partner of linkPartnerIds(state.doc.timeline.clips, id)) ids.add(partner)
  }
  const clips = state.doc.timeline.clips.filter((clip) => ids.has(clip.id))
  const transitions = state.doc.timeline.transitions.filter(
    (transition) => ids.has(transition.leftClipId) && ids.has(transition.rightClipId)
  )
  const source: ClipboardPayload = { clips, transitions }
  if (!tracksStillValid(state.doc, clips)) return false
  const blockEnd = Math.max(...clips.map((clip) => clipEnd(clip)))
  const block = remintBlock(source, blockEnd)
  try {
    state.applyExternal((doc) => {
      let next = applyOp(doc, { type: 'insertClips', clips: block.clips, overwrite: true })
      for (const op of block.transitionOps) next = applyOp(next, op)
      return next
    })
    state.select(block.clips.map((clip) => clip.id), 'replace')
    return true
  } catch {
    return false
  }
}

/** Longest clip duration helper for callers sizing gaps (exported for tests). */
export function blockDurationOf(clips: EditorClip[]): number {
  if (clips.length === 0) return 0
  const start = Math.min(...clips.map((clip) => clip.timelineStart))
  const end = Math.max(...clips.map((clip) => clip.timelineStart + clipDuration(clip)))
  return end - start
}

/** Test-only reset. */
export function __clearClipboard(): void {
  payload = null
}
