import type { StoreApi } from 'zustand'
import type { AudioDenoiseRun } from '@shared/domain/audio-denoise'
import type { AudioClip, EditorTrack } from '@shared/editor/document'
import { applyOp } from '@shared/editor/ops'
import { ipc } from '../../../lib/ipc'
import type { EditorStoreState } from '../store/types'

export const DENOISED_TRACK_NAME = 'Denoised'

export type InsertDenoiseOutcome = 'placed' | 'clip-gone'

export async function insertDenoise(
  store: StoreApi<EditorStoreState>,
  run: AudioDenoiseRun,
  isDisposed: () => boolean = () => false
): Promise<InsertDenoiseOutcome> {
  if (
    run.state !== 'succeeded' ||
    run.placedAt !== null ||
    run.resultRevisionId === null ||
    run.outputDurationSeconds === null
  ) {
    throw new Error('Audio cleanup is not ready to place')
  }
  const resultRevisionId = run.resultRevisionId
  const outputDurationSeconds = run.outputDurationSeconds
  if (store.getState().documentId !== run.editorDocumentId) return 'clip-gone'

  await store.getState().refreshMediaIndex()
  if (isDisposed()) return 'clip-gone'

  const doc = store.getState().doc
  const original = doc.timeline.clips.find(
    (clip): clip is AudioClip => clip.id === run.timelineClipId && clip.kind === 'audio'
  )
  if (!original) return 'clip-gone'

  let next = doc
  let track = next.timeline.tracks.find(
    (candidate) =>
      candidate.type === 'audio' &&
      !candidate.assemblyManaged &&
      candidate.name === DENOISED_TRACK_NAME
  )
  if (!track) {
    track = {
      id: crypto.randomUUID(),
      type: 'audio',
      name: DENOISED_TRACK_NAME,
      muted: false,
      locked: false,
      assemblyManaged: false
    } satisfies EditorTrack
    next = applyOp(next, { type: 'addTrack', track })
  }

  const alreadyPlaced = next.timeline.clips.some(
    (clip) =>
      clip.kind === 'audio' &&
      clip.trackId === track.id &&
      clip.source.revisionId === resultRevisionId
  )
  if (!alreadyPlaced) {
    const cleaned: AudioClip = {
      kind: 'audio',
      id: crypto.randomUUID(),
      trackId: track.id,
      timelineStart: original.timelineStart,
      linkId: original.linkId,
      slotId: original.slotId,
      source: { revisionId: resultRevisionId },
      sourceIn: 0,
      sourceOut: outputDurationSeconds,
      speed: original.speed,
      volume: original.volume,
      fadeIn: original.fadeIn,
      fadeOut: original.fadeOut,
      muted: false,
      pitchPreserve: original.pitchPreserve,
      segmentId: original.segmentId
    }
    next = applyOp(next, { type: 'insertClips', clips: [cleaned], overwrite: false })
  }
  if (!original.muted) {
    next = applyOp(next, { type: 'setClipProps', clipId: original.id, muted: true })
  }
  if (next !== doc) store.getState().applyExternal(() => next)

  await store.getState().flushSave()
  const save = store.getState().save
  if (save.dirty || save.conflict) {
    throw new Error('The cleaned audio was not marked placed because the timeline is not saved')
  }
  await ipc.markAudioDenoisePlaced({ projectId: run.projectId, runId: run.id })
  return 'placed'
}
