import { describe, expect, it } from 'vitest'
import type { ClipSlot } from '../domain/hierarchy'
import type { StoryboardAct } from '../domain/storyboard'
import {
  DEFAULT_STILL_SECONDS,
  buildActPlaylist,
  entryIndexByClipId,
  plannedTotalSeconds
} from './act-playlist'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface ClipOver {
  appliedSlotId?: string | null
  imageAssetRevisionId?: string | null
  durationSeconds?: number | null
}

const clip = (n: number, over: ClipOver = {}) =>
  ({
    id: uuid(n),
    title: `Clip ${n}`,
    appliedSlotId: over.appliedSlotId ?? null,
    imageAssetRevisionId: over.imageAssetRevisionId ?? null,
    durationSeconds: over.durationSeconds ?? null
  }) as unknown as StoryboardAct['scenes'][number]['clips'][number]

const scene = (n: number, clips: ReturnType<typeof clip>[]) =>
  ({ id: uuid(100 + n), title: `Scene ${n}`, clips }) as unknown as StoryboardAct['scenes'][number]

const act = (scenes: StoryboardAct['scenes']) => ({ scenes }) as unknown as StoryboardAct

interface SlotOver {
  activeVideoTakeId?: string | null
  activeAssetRevisionId?: string | null
  audioPreference?: ClipSlot['audioPreference']
  replacementAudioAssetId?: string | null
}

const slot = (id: string, over: SlotOver = {}): ClipSlot =>
  ({
    id,
    activeVideoTakeId: over.activeVideoTakeId ?? null,
    activeAssetRevisionId: over.activeAssetRevisionId ?? null,
    audioPreference: over.audioPreference ?? 'model-audio',
    replacementAudioAssetId: over.replacementAudioAssetId ?? null
  }) as unknown as ClipSlot

const slots = (...list: ClipSlot[]) => new Map(list.map((s) => [s.id, s]))

describe('buildActPlaylist', () => {
  it('keeps board order across scene boundaries', () => {
    const playlist = buildActPlaylist({
      act: act([scene(1, [clip(1), clip(2)]), scene(2, [clip(3)])]),
      slotById: slots()
    })
    expect(playlist.map((e) => e.clipId)).toEqual([uuid(1), uuid(2), uuid(3)])
    expect(playlist.map((e) => e.sceneTitle)).toEqual(['Scene 1', 'Scene 1', 'Scene 2'])
  })

  it('classifies video only when the slot has an active take AND a revision', () => {
    const sid = uuid(500)
    const withTake = slot(sid, { activeVideoTakeId: uuid(501), activeAssetRevisionId: uuid(502) })
    const [entry] = buildActPlaylist({
      act: act([scene(1, [clip(1, { appliedSlotId: sid })])]),
      slotById: slots(withTake)
    })
    expect(entry!.kind).toBe('video')
    expect(entry!.videoRevisionId).toBe(uuid(502))

    // A stale revision pointer without a take row is NOT playable video.
    const noTake = slot(sid, { activeAssetRevisionId: uuid(502) })
    const [stale] = buildActPlaylist({
      act: act([scene(1, [clip(1, { appliedSlotId: sid, imageAssetRevisionId: uuid(503) })])]),
      slotById: slots(noTake)
    })
    expect(stale!.kind).toBe('still')
    expect(stale!.videoRevisionId).toBeNull()
  })

  it('degrades a deleted slot (undo after apply) to still or empty, never throws', () => {
    const gone = uuid(600)
    const [still, empty] = buildActPlaylist({
      act: act([
        scene(1, [
          clip(1, { appliedSlotId: gone, imageAssetRevisionId: uuid(601) }),
          clip(2, { appliedSlotId: gone })
        ])
      ]),
      slotById: slots()
    })
    expect(still!.kind).toBe('still')
    expect(still!.slotId).toBeNull()
    expect(empty!.kind).toBe('empty')
  })

  it('defaults planned duration and sums totals', () => {
    const playlist = buildActPlaylist({
      act: act([scene(1, [clip(1, { durationSeconds: 8 }), clip(2)])]),
      slotById: slots()
    })
    expect(playlist.map((e) => e.plannedSeconds)).toEqual([8, DEFAULT_STILL_SECONDS])
    expect(plannedTotalSeconds(playlist)).toBe(8 + DEFAULT_STILL_SECONDS)
  })

  it('maps model-audio and missing slots to native, passes the rest through', () => {
    const sid = uuid(700)
    const modes = (['model-audio', 'muted', 'replacement', 'mix'] as const).map((pref) => {
      const [entry] = buildActPlaylist({
        act: act([scene(1, [clip(1, { appliedSlotId: sid })])]),
        slotById: slots(slot(sid, { audioPreference: pref, replacementAudioAssetId: uuid(701) }))
      })
      return entry!.audioMode
    })
    expect(modes).toEqual(['native', 'muted', 'replacement', 'mix'])

    const [noSlot] = buildActPlaylist({ act: act([scene(1, [clip(1)])]), slotById: slots() })
    expect(noSlot!.audioMode).toBe('native')
    expect(noSlot!.replacementAudioAssetId).toBeNull()
  })

  it('finds entries by clipId and reports vanished clips as -1', () => {
    const playlist = buildActPlaylist({
      act: act([scene(1, [clip(1), clip(2)])]),
      slotById: slots()
    })
    expect(entryIndexByClipId(playlist, uuid(2))).toBe(1)
    expect(entryIndexByClipId(playlist, uuid(999))).toBe(-1)
  })
})
