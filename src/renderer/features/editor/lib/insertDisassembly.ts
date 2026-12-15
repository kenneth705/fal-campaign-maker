import type { StoreApi } from 'zustand'
import type { AudioClip, EditorDocument, EditorTrack, VideoClip } from '@shared/editor/document'
import { EditorOpError, applyOp } from '@shared/editor/ops'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit/Toast'
import type { EditorStoreState } from '../store/types'

/**
 * Place a finished audio disassembly on the mounted editor's timeline:
 * three unmanaged stem tracks (Dialogue / Music / SFX), the dialogue stem cut
 * one clip per transcript segment, with a linked stem family for every current
 * instance of the source video so drags/trims/relayout move each as one unit —
 * while staying OUT of the assembly binding so a take swap never rewrites the
 * stems. The original mixed-audio partner is muted, not removed.
 *
 * All awaits happen before the mutation: the document is read and rewritten
 * synchronously, then committed as ONE applyExternal undo entry.
 */

export type PlacementResult = 'placed' | 'no-video' | 'overlap' | 'missing-stems'

/**
 * Fetch a finished disassembly for a take revision and place it if it never
 * landed. Shared by the landing hook, the context-menu action and the batch
 * "Disassemble all" — the placed_at stamp keeps all of them idempotent.
 */
export async function placeFinishedDisassembly(
  store: StoreApi<EditorStoreState>,
  projectId: string,
  revisionId: string,
  isDisposed: () => boolean = () => false
): Promise<PlacementResult | 'not-ready' | 'already-placed'> {
  const result = await ipc.getAudioDisassembly({ projectId, revisionId })
  if (!result.disassembly || result.disassembly.state !== 'succeeded') return 'not-ready'
  if (result.disassembly.placedAt !== null) return 'already-placed'
  if (isDisposed()) return 'not-ready' // editor unmounted while the fetch ran
  // placed_at is revision-scoped: this covers every matching clip currently
  // present, but clips of the revision added after placement do not retro-land.
  const placement = await placeDisassembly(store, {
    sourceRevisionId: result.disassembly.sourceRevisionId,
    segments: result.segments,
    stemRevisionIds: result.stemRevisionIds
  })
  if (placement === 'placed') {
    // placed_at must never outrun the document: flush the save and only stamp
    // once the rewrite is durably on disk. A later sweep can safely retry
    // because buildPlacement replaces stale stems instead of duplicating them.
    await store.getState().flushSave()
    const { save } = store.getState()
    if (save.dirty || save.conflict) {
      throw new Error('The disassembled audio was not marked placed because the timeline is not saved')
    }
    await ipc.markAudioDisassemblyPlaced({ projectId, disassemblyId: result.disassembly.id })
  }
  return placement
}

export interface TimelineDisassemblyScan {
  /** Unique take revisions with audio and no (or failed) disassembly. */
  toStart: Array<{ revisionId: string; clipSlotId: string | null }>
  /** Succeeded but never placed — placement is all they need. */
  toPlace: string[]
  running: number
  placed: number
  videoWithoutAudio: number
}

/** Inventory the mounted timeline for the batch confirm dialog. */
export async function scanTimelineForDisassembly(
  store: StoreApi<EditorStoreState>,
  projectId: string
): Promise<TimelineDisassemblyScan> {
  await store.getState().refreshMediaIndex()
  const { doc, mediaIndex, bindings } = store.getState()
  const slotByRevision = new Map<string, string | null>()
  for (const clip of doc.timeline.clips) {
    if (clip.kind !== 'video') continue
    const slotId = bindings.get(clip.id)?.slotId ?? clip.slotId ?? null
    if (!slotByRevision.has(clip.source.revisionId) || slotId !== null) {
      slotByRevision.set(clip.source.revisionId, slotId)
    }
  }
  const scan: TimelineDisassemblyScan = {
    toStart: [],
    toPlace: [],
    running: 0,
    placed: 0,
    videoWithoutAudio: 0
  }
  if (slotByRevision.size === 0) return scan
  const { disassemblies } = await ipc.listAudioDisassemblies({ projectId })
  const byRevision = new Map(disassemblies.map((d) => [d.sourceRevisionId, d]))
  for (const [revisionId, clipSlotId] of slotByRevision) {
    if (mediaIndex.get(revisionId)?.hasAudio !== true) {
      scan.videoWithoutAudio += 1
      continue
    }
    const existing = byRevision.get(revisionId)
    if (!existing || existing.state === 'failed') {
      scan.toStart.push({ revisionId, clipSlotId })
    } else if (existing.state === 'running') {
      scan.running += 1
    } else if (existing.placedAt === null) {
      scan.toPlace.push(revisionId)
    } else {
      scan.placed += 1
    }
  }
  return scan
}

/** Run the batch: place the finished stragglers, start everything else. The
 *  landing hook places each new result as its event arrives. */
export async function disassembleAllInTimeline(
  store: StoreApi<EditorStoreState>,
  projectId: string,
  scan: TimelineDisassemblyScan
): Promise<void> {
  let placedNow = 0
  for (const revisionId of scan.toPlace) {
    const result = await placeFinishedDisassembly(store, projectId, revisionId)
    if (result === 'placed') placedNow += 1
  }
  let started = 0
  const failures: string[] = []
  for (const { revisionId, clipSlotId } of scan.toStart) {
    try {
      await ipc.startAudioDisassembly({ projectId, revisionId, clipSlotId })
      started += 1
    } catch (error) {
      failures.push(describe(error))
    }
  }
  if (failures.length > 0) {
    toast({
      title: `${failures.length} of ${scan.toStart.length} source takes failed to start`,
      detail: failures[0],
      tone: 'error'
    })
  }
  if (started > 0 || placedNow > 0) {
    toast({
      title:
        started > 0
          ? `Disassembling ${started} source take${started === 1 ? '' : 's'}`
          : 'Stems placed',
      detail: [
        started > 0 ? 'Stems land on every current instance as each source take finishes.' : null,
        placedNow > 0
          ? `${placedNow} previously finished source take${placedNow === 1 ? '' : 's'} placed now.`
          : null
      ]
        .filter(Boolean)
        .join(' '),
      tone: started > 0 ? 'info' : 'success'
    })
  }
}

/**
 * The context-menu entry point. Kicks the pipeline for a take revision; when a
 * finished disassembly already exists it places the stems (if not placed yet)
 * or offers a re-run instead of silently doing nothing.
 */
export async function startDisassembly(
  store: StoreApi<EditorStoreState>,
  projectId: string,
  revisionId: string,
  clipSlotId?: string | null
): Promise<void> {
  try {
    const result = await ipc.startAudioDisassembly({
      projectId,
      revisionId,
      clipSlotId: clipSlotId ?? null
    })
    if (result.state === 'running') {
      toast({
        title: 'Disassembling audio',
        detail: 'Dialogue, music and SFX stems are on their way — they land on the timeline automatically.'
      })
      return
    }
    // Already succeeded earlier: place if the stems never landed, else offer a re-run.
    const placement = await placeFinishedDisassembly(store, projectId, revisionId)
    if (placement === 'placed') {
      toast({ title: 'Audio disassembled', tone: 'success' })
      return
    }
    if (placement === 'not-ready') return
    toast({
      title: 'Already disassembled',
      detail: 'The stems for this take are on the timeline.',
      action: {
        label: 'Re-run',
        run: () => {
          void ipc
            .startAudioDisassembly({ projectId, revisionId, clipSlotId: clipSlotId ?? null, rerun: true })
            .then(() => toast({ title: 'Re-running disassembly' }))
            .catch((error: unknown) =>
              toast({ title: 'Disassembly failed to start', detail: describe(error), tone: 'error' })
            )
        }
      }
    })
  } catch (error) {
    if (error instanceof IpcError && error.code === 'CONFLICT') {
      toast({ title: 'Disassembly already running', detail: 'This take is being processed.' })
      return
    }
    toast({ title: 'Disassembly failed to start', detail: describe(error), tone: 'error' })
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface DisassemblyPlacementInput {
  sourceRevisionId: string
  segments: Array<{
    id: string
    startSeconds: number
    endSeconds: number
  }>
  stemRevisionIds: { dialogue: string | null; music: string | null; sfx: string | null }
}

const STEM_TRACKS = [
  { key: 'dialogue', name: 'Dialogue' },
  { key: 'music', name: 'Music' },
  { key: 'sfx', name: 'SFX' }
] as const

const MIN_CLIP_SECONDS = 0.05
/** A stem within this of the video's window is treated as full-length — SAM
 *  can shave a few ms, and a visibly shorter clip is worse than trailing
 *  silence. Only a real truncation clamps. */
const STEM_DURATION_SLACK_SECONDS = 0.25

function stemUpperBound(videoSourceOut: number, stemDurationSeconds: number | undefined): number {
  if (stemDurationSeconds === undefined) return videoSourceOut
  if (stemDurationSeconds >= videoSourceOut - STEM_DURATION_SLACK_SECONDS) return videoSourceOut
  return stemDurationSeconds
}

export async function placeDisassembly(
  store: StoreApi<EditorStoreState>,
  input: DisassemblyPlacementInput
): Promise<PlacementResult> {
  if (!input.stemRevisionIds.dialogue || !input.stemRevisionIds.music || !input.stemRevisionIds.sfx) {
    return 'missing-stems'
  }
  await store.getState().refreshMediaIndex()
  const mediaIndex = store.getState().mediaIndex
  const stemDuration = (revisionId: string): number | undefined =>
    mediaIndex.get(revisionId)?.durationSeconds

  // Everything below is synchronous against one document read — no interleaving.
  const doc = store.getState().doc
  const videos = doc.timeline.clips
    .filter(
      (clip): clip is VideoClip =>
        clip.kind === 'video' && clip.source.revisionId === input.sourceRevisionId
    )
    .sort((a, b) => a.timelineStart - b.timelineStart)
  if (videos.length === 0) return 'no-video'

  let next: EditorDocument
  try {
    next = buildPlacement(doc, videos, input, stemDuration)
  } catch (error) {
    if (error instanceof EditorOpError && error.code === 'INSERT_OVERLAP') return 'overlap'
    throw error
  }
  store.getState().applyExternal(() => next)
  return 'placed'
}

function buildPlacement(
  doc: EditorDocument,
  videos: VideoClip[],
  input: DisassemblyPlacementInput,
  stemDuration: (revisionId: string) => number | undefined
): EditorDocument {
  let next = doc

  // Find-or-create the three unmanaged stem tracks (insertVoiceover pattern).
  const trackIdByKey = new Map<string, string>()
  for (const spec of STEM_TRACKS) {
    const existing = next.timeline.tracks.find(
      (track) => track.type === 'audio' && !track.assemblyManaged && track.name === spec.name
    )
    if (existing) {
      trackIdByKey.set(spec.key, existing.id)
      continue
    }
    const track: EditorTrack = {
      id: crypto.randomUUID(),
      type: 'audio',
      name: spec.name,
      muted: false,
      locked: false,
      assemblyManaged: false
    }
    next = applyOp(next, { type: 'addTrack', track })
    trackIdByKey.set(spec.key, track.id)
  }

  // Each stem family joins its video instance's link group; mint one when the
  // video has none.
  const linkIdByVideoId = new Map<string, string>()
  for (const video of videos) {
    linkIdByVideoId.set(video.id, video.linkId ?? crypto.randomUUID())
  }
  next = {
    ...next,
    timeline: {
      ...next.timeline,
      clips: next.timeline.clips.map((clip) => {
        const linkId = linkIdByVideoId.get(clip.id)
        return linkId && clip.linkId !== linkId ? { ...clip, linkId } : clip
      })
    }
  }

  // A re-run replaces every matching video's previous stems before inserting
  // the fresh sets.
  const stemTrackIds = new Set(trackIdByKey.values())
  const videoLinkIds = new Set(linkIdByVideoId.values())
  const staleStemIds = next.timeline.clips
    .filter(
      (clip) =>
        clip.kind === 'audio' &&
        clip.linkId !== null &&
        videoLinkIds.has(clip.linkId) &&
        stemTrackIds.has(clip.trackId)
    )
    .map((clip) => clip.id)
  if (staleStemIds.length > 0) {
    next = applyOp(next, { type: 'removeClips', clipIds: staleStemIds, ripple: false })
    // Removing the only linked members normalizes a lone video back to null;
    // restore the intended group before the replacement stems are inserted.
    next = {
      ...next,
      timeline: {
        ...next.timeline,
        clips: next.timeline.clips.map((clip) => {
          const linkId = linkIdByVideoId.get(clip.id)
          return linkId && clip.linkId !== linkId ? { ...clip, linkId } : clip
        })
      }
    }
  }

  const clips: AudioClip[] = []
  for (const video of videos) {
    const linkId = linkIdByVideoId.get(video.id)!
    const toTimeline = (sourceSeconds: number): number =>
      video.timelineStart + (sourceSeconds - video.sourceIn) / video.speed

    // Music + SFX: one clip each, mirroring this instance's trim window.
    for (const key of ['music', 'sfx'] as const) {
      const revisionId = input.stemRevisionIds[key]
      if (!revisionId) continue
      const sourceOut = stemUpperBound(video.sourceOut, stemDuration(revisionId))
      if (sourceOut - video.sourceIn < MIN_CLIP_SECONDS) continue
      clips.push(
        stemClip({
          trackId: trackIdByKey.get(key)!,
          timelineStart: video.timelineStart,
          linkId,
          slotId: video.slotId,
          revisionId,
          sourceIn: video.sourceIn,
          sourceOut,
          speed: video.speed,
          segmentId: null
        })
      )
    }

    // Dialogue: one clip per transcript segment, clamped into this instance's trim.
    const dialogueRevision = input.stemRevisionIds.dialogue
    if (dialogueRevision) {
      const upperBound = stemUpperBound(video.sourceOut, stemDuration(dialogueRevision))
      const inWindow = input.segments
        .map((segment) => ({
          id: segment.id,
          sourceIn: Math.max(segment.startSeconds, video.sourceIn),
          sourceOut: Math.min(segment.endSeconds, upperBound)
        }))
        .filter((segment) => segment.sourceOut - segment.sourceIn >= MIN_CLIP_SECONDS)
      if (inWindow.length === 0) {
        // No usable segments (no speech, or all outside the trim): place the
        // whole stem as one untagged clip so the audio is still editable.
        if (upperBound - video.sourceIn >= MIN_CLIP_SECONDS) {
          clips.push(
            stemClip({
              trackId: trackIdByKey.get('dialogue')!,
              timelineStart: video.timelineStart,
              linkId,
              slotId: video.slotId,
              revisionId: dialogueRevision,
              sourceIn: video.sourceIn,
              sourceOut: upperBound,
              speed: video.speed,
              segmentId: null
            })
          )
        }
      } else {
        for (const segment of inWindow) {
          clips.push(
            stemClip({
              trackId: trackIdByKey.get('dialogue')!,
              timelineStart: toTimeline(segment.sourceIn),
              linkId,
              slotId: video.slotId,
              revisionId: dialogueRevision,
              sourceIn: segment.sourceIn,
              sourceOut: segment.sourceOut,
              speed: video.speed,
              segmentId: segment.id
            })
          )
        }
      }
    }
  }

  if (clips.length > 0) {
    next = applyOp(next, { type: 'insertClips', clips, overwrite: false })
  }

  // Mute every original mixed-audio partner (keep them for A/B and fallback).
  const partnerIds = next.timeline.clips
    .filter(
      (clip) =>
        clip.kind === 'audio' &&
        clip.linkId !== null &&
        videoLinkIds.has(clip.linkId) &&
        clip.source.revisionId === input.sourceRevisionId &&
        !clip.muted
    )
    .map((clip) => clip.id)
  for (const clipId of partnerIds) {
    next = applyOp(next, { type: 'setClipProps', clipId, muted: true })
  }

  return next
}

function stemClip(input: {
  trackId: string
  timelineStart: number
  linkId: string | null
  slotId: string | null
  revisionId: string
  sourceIn: number
  sourceOut: number
  speed: number
  segmentId: string | null
}): AudioClip {
  return {
    kind: 'audio',
    id: crypto.randomUUID(),
    trackId: input.trackId,
    timelineStart: input.timelineStart,
    linkId: input.linkId,
    slotId: input.slotId,
    source: { revisionId: input.revisionId },
    sourceIn: input.sourceIn,
    sourceOut: input.sourceOut,
    speed: input.speed,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    muted: false,
    segmentId: input.segmentId
  }
}
