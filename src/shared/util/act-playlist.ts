import type { ClipSlot } from '../domain/hierarchy'
import type { StoryboardAct } from '../domain/storyboard'

// The Preview Act playlist, as pure math. The player consumes entries keyed by
// clipId so a snapshot refresh (a take landing mid-playback) can rebuild the
// list without the playhead losing its place — position is re-derived from the
// clipId, never from an index into a stale array.

/** Hold time for clips with no take yet (and no planned duration). */
export const DEFAULT_STILL_SECONDS = 5

export type ActPlaylistAudioMode = 'native' | 'muted' | 'replacement' | 'mix'

export interface ActPlaylistEntry {
  clipId: string
  sceneId: string
  sceneTitle: string
  clipTitle: string
  /** Live project slot, or null when the board isn't applied (or undo deleted it). */
  slotId: string | null
  /** video = play the active take; still = hold the storyboard image; empty = title card. */
  kind: 'video' | 'still' | 'empty'
  videoRevisionId: string | null
  imageRevisionId: string | null
  plannedSeconds: number
  audioMode: ActPlaylistAudioMode
  replacementAudioAssetId: string | null
}

/**
 * One entry per clip, in board order. A clip whose slot is missing (undo after
 * apply) degrades to a still — same policy as the board's liveSlotFor.
 */
export function buildActPlaylist(input: {
  act: StoryboardAct
  slotById: ReadonlyMap<string, ClipSlot>
}): ActPlaylistEntry[] {
  return input.act.scenes.flatMap((scene) =>
    scene.clips.map((clip): ActPlaylistEntry => {
      const slot = clip.appliedSlotId ? input.slotById.get(clip.appliedSlotId) : undefined
      const videoRevisionId =
        slot?.activeVideoTakeId && slot.activeAssetRevisionId ? slot.activeAssetRevisionId : null
      return {
        clipId: clip.id,
        sceneId: scene.id,
        sceneTitle: scene.title,
        clipTitle: clip.title,
        slotId: slot?.id ?? null,
        kind: videoRevisionId ? 'video' : clip.imageAssetRevisionId ? 'still' : 'empty',
        videoRevisionId,
        imageRevisionId: clip.imageAssetRevisionId,
        plannedSeconds: clip.durationSeconds ?? DEFAULT_STILL_SECONDS,
        audioMode:
          slot == null || slot.audioPreference === 'model-audio' ? 'native' : slot.audioPreference,
        replacementAudioAssetId: slot?.replacementAudioAssetId ?? null
      }
    })
  )
}

/** -1 when the clip vanished (revise-accept replaced the act mid-preview). */
export function entryIndexByClipId(
  playlist: readonly ActPlaylistEntry[],
  clipId: string
): number {
  return playlist.findIndex((entry) => entry.clipId === clipId)
}

export function plannedTotalSeconds(playlist: readonly ActPlaylistEntry[]): number {
  return playlist.reduce((total, entry) => total + entry.plannedSeconds, 0)
}
