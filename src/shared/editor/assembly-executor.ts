import type { Bindings, DomainOrder, SyncPlan } from '@shared/assembly/types'
import type { ProjectCommand } from '@shared/domain/hierarchy'
import {
  isMediaClip,
  type AudioClip,
  type EditorDocument,
  type EditorMarker,
  type PlaceholderClip,
  type VideoClip
} from './document'
import { findManagedTrack, revisionIdFromSentinel } from './assembly-projection'
import { normalizeLinks } from './links'
import { clipDuration } from './query'

/**
 * Executor v2: applies a SyncPlan from the pure assembly engine to the NEW editor
 * document schema. Replaces the old orchestrator executor's LTX-era behaviors:
 * - explicit A/V pairs (shared linkId) instead of implicit linked-audio repair
 * - placeholders and markers are APPLIED (the old schema could not hold them)
 * - re-binds stale-healed slots preserving their pinned flag
 * `removeItems` stays a no-op: bindings CASCADE with slot deletes, so a live
 * snapshot can never present a binding for a deleted slot.
 */

export const PLACEHOLDER_DURATION_SECONDS = 5

export interface AssemblyRevisionInfo {
  kind: 'video' | 'image' | 'audio'
  durationSeconds?: number
  hasAudio?: boolean
  width?: number
  height?: number
}

export interface ExecuteAssemblyInput {
  editorDocumentId: string
  document: EditorDocument
  plan: SyncPlan
  domain: DomainOrder
  /** Prior bindings (pinned preservation on rebind after the stale heal). */
  bindings: Bindings
  revisionInfoById: Map<string, AssemblyRevisionInfo>
  /** Only these slots may move; all other groups retain exact timing. */
  onlySlotIds?: ReadonlySet<string>
  newId?: () => string
}

export interface ExecuteAssemblyResult {
  document: EditorDocument
  bindingCommands: ProjectCommand[]
  summary: {
    inserted: number
    replaced: number
    placeholders: number
    markersSet: boolean
  }
}

const byOrder = <T extends { id: string; orderKey: string }>(a: T, b: T): number =>
  (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0) || a.id.localeCompare(b.id)

function orderedSlots(domain: DomainOrder): DomainOrder['slots'] {
  const acts = [...domain.acts].sort(byOrder)
  const scenes = acts.flatMap((act) =>
    domain.scenes.filter((scene) => scene.actId === act.id).sort(byOrder)
  )
  return scenes.flatMap((scene) =>
    domain.slots.filter((slot) => slot.sceneId === scene.id).sort(byOrder)
  )
}

export function executeAssemblyPlan(input: ExecuteAssemblyInput): ExecuteAssemblyResult {
  const newId = input.newId ?? ((): string => globalThis.crypto.randomUUID())
  const document = ensureAssemblyTracks(input.document, newId)
  const managedVideo = findManagedTrack(document, 'video')
  const managedAudio = findManagedTrack(document, 'audio')
  if (!managedVideo || !managedAudio) throw new Error('Assembly tracks could not be prepared')

  let clips = [...document.timeline.clips]
  const priorPinned = new Map(input.bindings.map((b) => [b.clipSlotId, b.pinned]))
  const groupIds = new Map<string, string[]>(
    input.bindings.map((b) => [b.clipSlotId, [...b.timelineItemIds]])
  )
  const slotNameById = new Map(input.domain.slots.map((slot) => [slot.id, slot.name]))
  const bindingCommands: ProjectCommand[] = []
  const rebound = new Set<string>()
  const summary = { inserted: 0, replaced: 0, placeholders: 0, markersSet: false }

  const clipById = (id: string): (typeof clips)[number] | undefined =>
    clips.find((clip) => clip.id === id)
  const replaceClip = (updated: (typeof clips)[number]): void => {
    clips = clips.map((clip) => (clip.id === updated.id ? updated : clip))
  }

  const bind = (slotId: string, ids: string[]): void => {
    groupIds.set(slotId, ids)
    rebound.add(slotId)
    bindingCommands.push({
      type: 'assembly.bind',
      editorDocumentId: input.editorDocumentId,
      clipSlotId: slotId,
      timelineItemIds: ids,
      pinned: priorPinned.get(slotId) ?? false
    })
  }

  const requireInfo = (revisionId: string): AssemblyRevisionInfo & { durationSeconds: number } => {
    const info = input.revisionInfoById.get(revisionId)
    if (!info || info.durationSeconds === undefined || info.durationSeconds <= 0) {
      // Lesson #4: duration comes from probed metadata — never a silent fallback.
      throw new Error(`Missing probed duration for revision ${revisionId}; re-import the media`)
    }
    return { ...info, durationSeconds: info.durationSeconds }
  }

  let pendingMarkers = false

  for (const op of input.plan.editorOps) {
    if (op.type === 'insertClip') {
      const revisionId = revisionIdFromSentinel(op.assetPath)
      const info = requireInfo(revisionId)
      const linkId = info.hasAudio ? newId() : null
      const videoClip: VideoClip = {
        kind: 'video',
        id: newId(),
        trackId: managedVideo.id,
        timelineStart: 0, // the relayout pass owns positions
        linkId,
        slotId: op.slotId,
        source: { revisionId },
        sourceIn: 0,
        sourceOut: info.durationSeconds,
        speed: 1,
        videoFadeIn: 0,
        videoFadeOut: 0,
        opacity: 1,
        flipH: false,
        flipV: false,
        colorCorrection: null,
        masks: []
      }
      clips.push(videoClip)
      const ids = [videoClip.id]
      if (info.hasAudio) {
        const audioClip: AudioClip = {
          kind: 'audio',
          id: newId(),
          trackId: managedAudio.id,
          timelineStart: 0,
          linkId,
          slotId: op.slotId,
          source: { revisionId },
          sourceIn: 0,
          sourceOut: info.durationSeconds,
          speed: 1,
          volume: 1,
          fadeIn: 0,
          fadeOut: 0,
          muted: false,
          pitchPreserve: true,
          segmentId: null
        }
        clips.push(audioClip)
        ids.push(audioClip.id)
      }
      bind(op.slotId, ids)
      summary.inserted += 1
    } else if (op.type === 'insertPlaceholder') {
      const placeholderClip: PlaceholderClip = {
        kind: 'placeholder',
        id: newId(),
        trackId: managedVideo.id,
        timelineStart: 0,
        linkId: null,
        slotId: op.slotId,
        duration:
          input.domain.slots.find((slot) => slot.id === op.slotId)?.plannedDurationSeconds ??
          PLACEHOLDER_DURATION_SECONDS,
        label: slotNameById.get(op.slotId) ?? 'Missing video'
      }
      clips.push(placeholderClip)
      // Bind the placeholder so a later take converts it in place via replaceSource
      // instead of duplicating the slot on the next assemble.
      bind(op.slotId, [placeholderClip.id])
      summary.placeholders += 1
    } else if (op.type === 'replaceSource') {
      const revisionId = revisionIdFromSentinel(op.assetPath)
      const info = requireInfo(revisionId)
      const slotId =
        [...groupIds.entries()].find(([, ids]) =>
          op.timelineItemIds.some((id) => ids.includes(id))
        )?.[0] ?? null

      let videoMember: VideoClip | null = null
      let hasAudioMember = false
      const nextIds: string[] = []
      const dropIds = new Set<string>()
      for (const memberId of op.timelineItemIds) {
        const member = clipById(memberId)
        if (!member) continue
        if (member.kind === 'placeholder') {
          // The slot's video landed: the placeholder becomes a real clip in place.
          const converted: VideoClip = {
            kind: 'video',
            id: member.id,
            trackId: member.trackId,
            timelineStart: member.timelineStart,
            linkId: null,
            slotId: member.slotId,
            source: { revisionId },
            sourceIn: 0,
            sourceOut: info.durationSeconds,
            speed: 1,
            videoFadeIn: 0,
            videoFadeOut: 0,
            opacity: 1,
            flipH: false,
            flipV: false,
            colorCorrection: null,
            masks: []
          }
          replaceClip(converted)
          videoMember = converted
          nextIds.push(member.id)
          continue
        }
        if (!isMediaClip(member)) continue
        if (member.kind === 'audio' && info.hasAudio !== true) {
          // New take lost its audio stream: drop the partner.
          dropIds.add(member.id)
          continue
        }
        const oldDuration = input.revisionInfoById.get(member.source.revisionId)?.durationSeconds
        const untrimmed =
          member.sourceIn === 0 &&
          oldDuration !== undefined &&
          Math.abs(member.sourceOut - oldDuration) < 1e-6
        let sourceIn = member.sourceIn
        let sourceOut = untrimmed ? info.durationSeconds : member.sourceOut
        if (sourceOut > info.durationSeconds) sourceOut = info.durationSeconds
        if (sourceIn >= sourceOut) {
          sourceIn = 0
          sourceOut = info.durationSeconds
        }
        const updated = { ...member, source: { revisionId }, sourceIn, sourceOut }
        replaceClip(updated)
        if (updated.kind === 'video') videoMember = updated
        if (updated.kind === 'audio') hasAudioMember = true
        nextIds.push(member.id)
      }
      if (dropIds.size > 0) clips = clips.filter((clip) => !dropIds.has(clip.id))
      if (videoMember && info.hasAudio === true && !hasAudioMember) {
        // New take gained audio: mint the missing partner with the video's timing.
        const linkId = videoMember.linkId ?? newId()
        if (videoMember.linkId === null) {
          videoMember = { ...videoMember, linkId }
          replaceClip(videoMember)
        }
        const partner: AudioClip = {
          kind: 'audio',
          id: newId(),
          trackId: managedAudio.id,
          timelineStart: videoMember.timelineStart,
          linkId,
          slotId: videoMember.slotId,
          source: { revisionId },
          sourceIn: videoMember.sourceIn,
          sourceOut: videoMember.sourceOut,
          speed: videoMember.speed,
          volume: 1,
          fadeIn: 0,
          fadeOut: 0,
          muted: false,
          pitchPreserve: true,
          segmentId: null
        }
        clips.push(partner)
        nextIds.push(partner.id)
      }
      if (slotId && nextIds.length > 0) bind(slotId, nextIds)
      summary.replaced += 1
    } else if (op.type === 'setMarkers') {
      // Times are recomputed from the actual relayout below — the engine's
      // expected times assume 0s for unbound no-video slots, but placeholders
      // occupy real timeline space.
      pendingMarkers = true
    }
    // moveGroup → satisfied by the relayout pass; removeItems → documented no-op.
  }

  for (const bindingOp of input.plan.bindingOps) {
    if (bindingOp.type === 'delete') {
      bindingCommands.push({
        type: 'assembly.unbind',
        editorDocumentId: input.editorDocumentId,
        clipSlotId: bindingOp.clipSlotId
      })
      groupIds.delete(bindingOp.clipSlotId)
    } else if (!rebound.has(bindingOp.clipSlotId)) {
      bindingCommands.push({
        type: 'assembly.bind',
        editorDocumentId: input.editorDocumentId,
        clipSlotId: bindingOp.clipSlotId,
        timelineItemIds: [...bindingOp.timelineItemIds],
        pinned: bindingOp.pinned
      })
      groupIds.set(bindingOp.clipSlotId, [...bindingOp.timelineItemIds])
    }
  }

  // Relayout: bound groups laid out sequentially in story order on the managed
  // lanes; intra-group offsets survive because the group shifts as one unit.
  // Unbound-and-unlinked clips (user media) are never moved. Linked-but-unbound
  // clips (disassembled audio stems) ride with their video's group — they share
  // its linkId but stay out of the binding so replaceSource never rewrites them.
  const slotStart = new Map<string, number>()
  const slotEnd = new Map<string, number>()
  let cursor = 0
  for (const slot of orderedSlots(input.domain)) {
    const ids = groupIds.get(slot.id)
    if (!ids || ids.length === 0) continue
    const bound = ids
      .map((id) => clipById(id))
      .filter((clip): clip is NonNullable<typeof clip> => clip !== undefined)
    if (bound.length === 0) continue
    const boundIds = new Set(bound.map((clip) => clip.id))
    const groupLinkIds = new Set(
      bound.flatMap((clip) => (clip.linkId !== null ? [clip.linkId] : []))
    )
    // Linked partners count toward groupEnd too, so the next group's stems
    // can never be relaid on top of this group's on the shared stem tracks.
    const members = clips.filter(
      (clip) => boundIds.has(clip.id) || (clip.linkId !== null && groupLinkIds.has(clip.linkId))
    )
    const groupStart = Math.min(...members.map((clip) => clip.timelineStart))
    if (input.onlySlotIds && !input.onlySlotIds.has(slot.id)) {
      const end = Math.max(...members.map((clip) => clip.timelineStart + clipDuration(clip)))
      slotStart.set(slot.id, groupStart)
      slotEnd.set(slot.id, end)
      cursor = Math.max(cursor, end)
      continue
    }
    // A scoped refresh keeps deliberate gaps before existing groups. New groups
    // start at the previous anchor; an explicit move uses the new story order.
    if (
      input.onlySlotIds &&
      input.bindings.some((binding) => binding.clipSlotId === slot.id) &&
      !input.plan.editorOps.some((op) => op.type === 'moveGroup' && op.slotId === slot.id)
    ) {
      cursor = Math.max(cursor, groupStart)
    }
    const shift = cursor - groupStart
    let groupEnd = cursor
    for (const member of members) {
      const moved = { ...member, timelineStart: member.timelineStart + shift }
      replaceClip(moved)
      groupEnd = Math.max(groupEnd, moved.timelineStart + clipDuration(moved))
    }
    slotStart.set(slot.id, cursor)
    slotEnd.set(slot.id, groupEnd)
    cursor = groupEnd
  }

  if (input.onlySlotIds) {
    const changedIds = new Set(
      [...groupIds].filter(([slotId]) => input.onlySlotIds!.has(slotId)).flatMap(([, ids]) => ids)
    )
    const fixedIds = new Set(
      [...groupIds].filter(([slotId]) => !input.onlySlotIds!.has(slotId)).flatMap(([, ids]) => ids)
    )
    for (const changed of clips.filter((clip) => changedIds.has(clip.id))) {
      const collision = clips.find(
        (fixed) =>
          fixedIds.has(fixed.id) &&
          fixed.trackId === changed.trackId &&
          changed.timelineStart < fixed.timelineStart + clipDuration(fixed) - 1e-6 &&
          fixed.timelineStart < changed.timelineStart + clipDuration(changed) - 1e-6
      )
      if (collision)
        throw new Error(
          'This act needs more timeline space than is available before another act. Use whole-film sync or move that act explicitly. Nothing was saved.'
        )
    }
  }

  let markers = document.timeline.markers
  if (pendingMarkers) {
    markers = [
      ...recomputeMarkers(input.domain, slotStart, slotEnd),
      ...document.timeline.markers.filter((marker) => marker.kind === 'user')
    ]
    summary.markersSet = true
  }

  return {
    // normalizeLinks dissolves any link group a dropped audio partner left behind.
    document: {
      ...document,
      timeline: { ...document.timeline, clips: normalizeLinks(clips), markers }
    },
    bindingCommands,
    summary
  }
}

function recomputeMarkers(
  domain: DomainOrder,
  slotStart: Map<string, number>,
  slotEnd: Map<string, number>
): EditorMarker[] {
  const markers: EditorMarker[] = []
  const acts = [...domain.acts].sort(byOrder)
  let cursor = 0
  for (const act of acts) {
    const scenes = domain.scenes.filter((scene) => scene.actId === act.id).sort(byOrder)
    const slotsOfScene = (sceneId: string): DomainOrder['slots'] =>
      domain.slots.filter((slot) => slot.sceneId === sceneId).sort(byOrder)
    const presentActSlots = scenes
      .flatMap((scene) => slotsOfScene(scene.id))
      .filter((slot) => slotStart.has(slot.id))
    const firstActSlot = presentActSlots.at(0)
    if (!firstActSlot) continue
    const actTime = slotStart.get(firstActSlot.id) ?? cursor
    markers.push({ id: `act:${act.id}`, kind: 'act', refId: act.id, name: act.name, time: actTime })
    cursor = actTime
    for (const scene of scenes) {
      const slots = slotsOfScene(scene.id).filter((slot) => slotStart.has(slot.id))
      if (slots.length === 0) continue
      const first = slots[0]
      const sceneTime = first ? (slotStart.get(first.id) ?? cursor) : cursor
      markers.push({
        id: `scene:${scene.id}`,
        kind: 'scene',
        refId: scene.id,
        name: scene.name,
        time: sceneTime
      })
      cursor = sceneTime
      for (const slot of slots) {
        const end = slotEnd.get(slot.id)
        if (end !== undefined) cursor = Math.max(cursor, end)
      }
    }
  }
  return markers
}

function ensureAssemblyTracks(document: EditorDocument, newId: () => string): EditorDocument {
  let tracks = document.timeline.tracks
  if (!tracks.some((track) => track.assemblyManaged && track.type === 'video')) {
    tracks = [
      {
        id: newId(),
        type: 'video',
        name: 'V1',
        muted: false,
        locked: false,
        assemblyManaged: true
      },
      ...tracks
    ]
  }
  if (!tracks.some((track) => track.assemblyManaged && track.type === 'audio')) {
    tracks = [
      ...tracks,
      { id: newId(), type: 'audio', name: 'A1', muted: false, locked: false, assemblyManaged: true }
    ]
  }
  if (tracks === document.timeline.tracks) return document
  return { ...document, timeline: { ...document.timeline, tracks } }
}
