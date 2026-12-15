import { describe, expect, it } from 'vitest'
import { planDomainToEditor } from '@shared/assembly/engine'
import type { Bindings, DomainOrder } from '@shared/assembly/types'
import {
  PLACEHOLDER_DURATION_SECONDS,
  executeAssemblyPlan,
  type AssemblyRevisionInfo
} from './assembly-executor'
import { buildAssemblyView, revisionSentinel } from './assembly-projection'
import {
  createEmptyDocument,
  type AudioClip,
  type EditorDocument,
  type VideoClip
} from './document'
import { clipDuration, validateDocument } from './query'
import { PROJECT_ID, idCounter, image, textClip, video } from './test-fixtures'

const REV_AV = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' // video with audio, 4s
const REV_MUTE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' // video without audio, 3s
const REV_NEW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' // replacement take with audio, 6s
const REV_SILENT_NEW = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' // replacement without audio, 2s
const REV_STEM = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' // disassembled stem audio
const SLOT_1 = '55555555-5555-4555-8555-555555555551'
const SLOT_2 = '55555555-5555-4555-8555-555555555552'
const SLOT_3 = '55555555-5555-4555-8555-555555555553'
const DOCUMENT_ID = '99999999-9999-4999-8999-999999999999'

function revisionInfo(): Map<string, AssemblyRevisionInfo> {
  return new Map<string, AssemblyRevisionInfo>([
    [REV_AV, { kind: 'video', durationSeconds: 4, hasAudio: true }],
    [REV_MUTE, { kind: 'video', durationSeconds: 3, hasAudio: false }],
    [REV_NEW, { kind: 'video', durationSeconds: 6, hasAudio: true }],
    [REV_SILENT_NEW, { kind: 'video', durationSeconds: 2, hasAudio: false }]
  ])
}

function domain(
  overrides?: Partial<Record<'slot1' | 'slot2' | 'slot3', string | null>>
): DomainOrder {
  const sentinelOf = (value: string | null | undefined, fallback: string | null): string | null =>
    value === undefined ? fallback : value
  const slot1 = sentinelOf(overrides?.slot1, revisionSentinel(REV_AV))
  const slot2 = sentinelOf(overrides?.slot2, null)
  const slot3 = sentinelOf(overrides?.slot3, revisionSentinel(REV_MUTE))
  const durationFor = (sentinel: string | null): number | null => {
    if (!sentinel) return null
    const revisionId = sentinel.slice('falmm://'.length)
    return revisionInfo().get(revisionId)?.durationSeconds ?? null
  }
  return {
    acts: [{ id: 'act-1', name: 'Act One', orderKey: 'a0' }],
    scenes: [
      { id: 'scene-1', actId: 'act-1', name: 'Scene One', orderKey: 'a0' },
      { id: 'scene-2', actId: 'act-1', name: 'Scene Two', orderKey: 'b0' }
    ],
    slots: [
      {
        id: SLOT_1,
        sceneId: 'scene-1',
        name: 'Opening',
        orderKey: 'a0',
        activeAssetRevisionId: slot1 ? REV_AV : null,
        activeTakeSentinel: slot1,
        durationSeconds: durationFor(slot1)
      },
      {
        id: SLOT_2,
        sceneId: 'scene-1',
        name: 'Missing shot',
        orderKey: 'b0',
        activeAssetRevisionId: null,
        activeTakeSentinel: slot2,
        durationSeconds: durationFor(slot2)
      },
      {
        id: SLOT_3,
        sceneId: 'scene-2',
        name: 'Finale',
        orderKey: 'a0',
        activeAssetRevisionId: slot3 ? REV_MUTE : null,
        activeTakeSentinel: slot3,
        durationSeconds: durationFor(slot3)
      }
    ]
  }
}

let assembleRun = 0

function assemble(
  document: EditorDocument,
  domainOrder: DomainOrder,
  bindings: Bindings,
  newId = idCounter(`gen${(assembleRun += 1)}`)
): ReturnType<typeof executeAssemblyPlan> {
  const plan = planDomainToEditor(domainOrder, buildAssemblyView(document), bindings)
  return executeAssemblyPlan({
    editorDocumentId: DOCUMENT_ID,
    document,
    plan,
    domain: domainOrder,
    bindings,
    revisionInfoById: revisionInfo(),
    newId
  })
}

function bindingsFromCommands(result: ReturnType<typeof executeAssemblyPlan>): Bindings {
  const bySlot = new Map<string, Bindings[number]>()
  for (const command of result.bindingCommands) {
    if (command.type === 'assembly.bind') {
      bySlot.set(command.clipSlotId, {
        clipSlotId: command.clipSlotId,
        timelineItemIds: [...command.timelineItemIds],
        pinned: command.pinned ?? false
      })
    }
  }
  return [...bySlot.values()]
}

describe('executeAssemblyPlan — fresh assemble', () => {
  it('mints explicit A/V pairs, bound placeholders, sequential layout, and markers', () => {
    const result = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    expect(result.summary).toEqual({
      inserted: 2,
      replaced: 0,
      placeholders: 1,
      markersSet: true
    })
    expect(validateDocument(result.document)).toEqual([])
    expect(
      result.bindingCommands.every(
        (command) =>
          (command.type !== 'assembly.bind' && command.type !== 'assembly.unbind') ||
          command.editorDocumentId === DOCUMENT_ID
      )
    ).toBe(true)

    const clips = result.document.timeline.clips
    const videos = clips.filter((clip): clip is VideoClip => clip.kind === 'video')
    const audios = clips.filter((clip): clip is AudioClip => clip.kind === 'audio')
    const placeholders = clips.filter((clip) => clip.kind === 'placeholder')
    expect(videos).toHaveLength(2)
    expect(audios).toHaveLength(1) // REV_MUTE has no audio stream
    expect(placeholders).toHaveLength(1)

    // Explicit link: the AV pair shares a linkId; the silent video has none.
    const avVideo = videos.find((clip) => clip.source.revisionId === REV_AV)
    expect(avVideo?.linkId).not.toBeNull()
    expect(audios[0]?.linkId).toBe(avVideo?.linkId)
    expect(videos.find((clip) => clip.source.revisionId === REV_MUTE)?.linkId).toBeNull()

    // Story-order layout: slot1 [0,4), placeholder [4,9), slot3 [9,12).
    expect(avVideo?.timelineStart).toBe(0)
    expect(placeholders[0]?.timelineStart).toBe(4)
    expect(clipDuration(placeholders[0]!)).toBe(PLACEHOLDER_DURATION_SECONDS)
    expect(placeholders[0]?.slotId).toBe(SLOT_2)
    expect(placeholders[0]?.label).toBe('Missing shot')
    expect(videos.find((clip) => clip.source.revisionId === REV_MUTE)?.timelineStart).toBe(9)

    // Markers reflect the ACTUAL layout — the placeholder occupies real space.
    const markers = result.document.timeline.markers
    expect(markers).toEqual([
      expect.objectContaining({ kind: 'act', refId: 'act-1', time: 0 }),
      expect.objectContaining({ kind: 'scene', refId: 'scene-1', time: 0 }),
      expect.objectContaining({ kind: 'scene', refId: 'scene-2', time: 9 })
    ])

    // Placeholder is BOUND so its video can land via replaceSource later.
    const bound = bindingsFromCommands(result)
    expect(bound.find((binding) => binding.clipSlotId === SLOT_2)?.timelineItemIds).toEqual([
      placeholders[0]?.id
    ])
  })

  it('heals stale bindings and preserves their pinned flag', () => {
    const stale: Bindings = [
      { clipSlotId: SLOT_1, timelineItemIds: ['dead-video', 'dead-audio'], pinned: true }
    ]
    const result = assemble(createEmptyDocument(PROJECT_ID), domain(), stale)
    expect(result.summary.inserted).toBe(2)
    const rebind = result.bindingCommands.find(
      (command) => command.type === 'assembly.bind' && command.clipSlotId === SLOT_1
    )
    expect(rebind).toBeDefined()
    expect(rebind && 'pinned' in rebind ? rebind.pinned : null).toBe(true)
  })
})

describe('executeAssemblyPlan — schema v2 inert clips', () => {
  it('leaves text, image, and masked user video clips untouched and unbound', () => {
    const empty = createEmptyDocument(PROJECT_ID)
    const inertClips = [
      textClip({ id: 'text-inert', trackId: 'track-t1', timelineStart: 20 }),
      image({ id: 'image-inert', trackId: 'track-v2', timelineStart: 30 }),
      video({
        id: 'masked-inert',
        trackId: 'track-v2',
        timelineStart: 40,
        masks: [
          {
            type: 'rectangle',
            id: 'mask-1',
            centerX: 0.5,
            centerY: 0.5,
            width: 1,
            height: 1,
            feather: 0,
            inverted: false,
            rotation: 0
          }
        ]
      })
    ]
    const document: EditorDocument = {
      ...empty,
      timeline: {
        ...empty.timeline,
        tracks: [
          ...empty.timeline.tracks,
          {
            id: 'track-v2',
            type: 'video',
            name: 'V2',
            muted: false,
            locked: false,
            assemblyManaged: false
          },
          {
            id: 'track-t1',
            type: 'text',
            name: 'Text',
            muted: false,
            locked: false,
            assemblyManaged: false
          }
        ],
        clips: inertClips
      }
    }
    const result = assemble(document, domain(), [])
    for (const original of inertClips) {
      expect(result.document.timeline.clips.find((clip) => clip.id === original.id)).toEqual(
        original
      )
    }
    const inertIds = new Set(inertClips.map((clip) => clip.id))
    expect(
      result.bindingCommands.some(
        (command) =>
          command.type === 'assembly.bind' && command.timelineItemIds.some((id) => inertIds.has(id))
      )
    ).toBe(false)
    expect(validateDocument(result.document)).toEqual([])
  })
})

describe('executeAssemblyPlan — replaceSource', () => {
  function assembled(): {
    document: EditorDocument
    bindings: Bindings
  } {
    const result = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    return { document: result.document, bindings: bindingsFromCommands(result) }
  }

  it('untrimmed members adopt the new take duration; audio partner follows', () => {
    const { document, bindings } = assembled()
    const result = assemble(document, domain({ slot1: revisionSentinel(REV_NEW) }), bindings)
    expect(result.summary.replaced).toBe(1)
    expect(validateDocument(result.document)).toEqual([])
    const video = result.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.source.revisionId === REV_NEW
    )
    expect(video?.sourceOut).toBe(6)
    const audio = result.document.timeline.clips.find(
      (clip): clip is AudioClip => clip.kind === 'audio' && clip.source.revisionId === REV_NEW
    )
    expect(audio?.sourceOut).toBe(6)
    // Downstream groups relaid out after the longer take: placeholder now at 6.
    const placeholderClip = result.document.timeline.clips.find(
      (clip) => clip.kind === 'placeholder'
    )
    expect(placeholderClip?.timelineStart).toBe(6)
  })

  it('trimmed members keep their timing across a take swap', () => {
    const { document, bindings } = assembled()
    const trimmedDoc: EditorDocument = {
      ...document,
      timeline: {
        ...document.timeline,
        clips: document.timeline.clips.map((clip) =>
          clip.kind === 'video' && clip.source.revisionId === REV_AV
            ? { ...clip, sourceIn: 1, sourceOut: 3 }
            : clip
        )
      }
    }
    const result = assemble(trimmedDoc, domain({ slot1: revisionSentinel(REV_NEW) }), bindings)
    const video = result.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.source.revisionId === REV_NEW
    )
    expect(video?.sourceIn).toBe(1)
    expect(video?.sourceOut).toBe(3)
  })

  it('drops the audio partner when the new take has no audio stream', () => {
    const { document, bindings } = assembled()
    const result = assemble(document, domain({ slot1: revisionSentinel(REV_SILENT_NEW) }), bindings)
    expect(validateDocument(result.document)).toEqual([])
    const audios = result.document.timeline.clips.filter((clip) => clip.kind === 'audio')
    expect(audios).toHaveLength(0)
    const video = result.document.timeline.clips.find(
      (clip): clip is VideoClip =>
        clip.kind === 'video' && clip.source.revisionId === REV_SILENT_NEW
    )
    expect(video?.linkId).toBeNull()
    const rebind = bindingsFromCommands(result).find((binding) => binding.clipSlotId === SLOT_1)
    expect(rebind?.timelineItemIds).toEqual([video?.id])
  })

  it('converts a bound placeholder in place when its video lands (id survives)', () => {
    const { document, bindings } = assembled()
    const placeholderId = document.timeline.clips.find((clip) => clip.kind === 'placeholder')?.id
    const result = assemble(document, domain({ slot2: revisionSentinel(REV_NEW) }), bindings)
    expect(validateDocument(result.document)).toEqual([])
    const converted = result.document.timeline.clips.find((clip) => clip.id === placeholderId)
    expect(converted?.kind).toBe('video')
    // Gained audio: partner minted and linked.
    expect(converted?.linkId).not.toBeNull()
    const partner = result.document.timeline.clips.find(
      (clip) => clip.kind === 'audio' && clip.linkId === converted?.linkId
    )
    expect(partner).toBeDefined()
    const rebind = bindingsFromCommands(result).find((binding) => binding.clipSlotId === SLOT_2)
    expect(rebind?.timelineItemIds).toContain(placeholderId)
    expect(rebind?.timelineItemIds).toContain(partner?.id)
  })

  it('pinned groups keep their source (engine never emits replaceSource for them)', () => {
    const first = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const pinned = bindingsFromCommands(first).map((binding) =>
      binding.clipSlotId === SLOT_1 ? { ...binding, pinned: true } : binding
    )
    const result = assemble(first.document, domain({ slot1: revisionSentinel(REV_NEW) }), pinned)
    expect(result.summary.replaced).toBe(0)
    const video = result.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.slotId === SLOT_1
    )
    expect(video?.source.revisionId).toBe(REV_AV)
  })
})

describe('executeAssemblyPlan — relayout and convergence', () => {
  it('leaves a pre-existing loose clip in place so validation exposes a relayout overlap', () => {
    const first = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const bindings = bindingsFromCommands(first)
    const userClipId = 'user-b-roll'
    const document: EditorDocument = {
      ...first.document,
      timeline: {
        ...first.document.timeline,
        clips: [
          ...first.document.timeline.clips,
          video({
            id: userClipId,
            trackId: 'track-v1',
            timelineStart: 12,
            sourceOut: 2
          })
        ]
      }
    }

    const result = assemble(document, domain({ slot3: revisionSentinel(REV_NEW) }), bindings)

    expect(
      result.document.timeline.clips.find((clip) => clip.id === userClipId)?.timelineStart
    ).toBe(12)
    expect(validateDocument(result.document).join('\n')).toMatch(
      /user-b-roll.*overlap|overlap.*user-b-roll/
    )
  })

  it('stamps a named document id and lays an act-only document out from zero', () => {
    const onlyFinale: DomainOrder = domain()
    const actDocument: EditorDocument = {
      ...createEmptyDocument(PROJECT_ID),
      timeline: {
        ...createEmptyDocument(PROJECT_ID).timeline,
        markers: [{ id: 'note', kind: 'user', name: 'Keep me', time: 1 }]
      }
    }
    const plan = planDomainToEditor(onlyFinale, buildAssemblyView(actDocument), [], {
      onlySlotIds: new Set([SLOT_3])
    })
    const result = executeAssemblyPlan({
      editorDocumentId: DOCUMENT_ID,
      document: actDocument,
      plan,
      domain: onlyFinale,
      bindings: [],
      revisionInfoById: revisionInfo(),
      newId: idCounter('act-doc')
    })
    expect(result.document.timeline.clips).toHaveLength(1)
    expect(result.document.timeline.clips[0]?.timelineStart).toBe(0)
    expect(result.document.timeline.markers.map(({ kind, refId }) => ({ kind, refId }))).toEqual([
      { kind: 'act', refId: 'act-1' },
      { kind: 'scene', refId: 'scene-2' },
      { kind: 'user', refId: undefined }
    ])
    expect(result.bindingCommands).toContainEqual(
      expect.objectContaining({
        type: 'assembly.bind',
        editorDocumentId: DOCUMENT_ID,
        clipSlotId: SLOT_3
      })
    )
  })

  it('preserves intra-group offsets (J-cut audio) and never moves unbound-and-unlinked clips', () => {
    const first = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const bindings = bindingsFromCommands(first)
    // Simulate a user J-cut: audio partner starts 0.5s before its video... i.e.
    // the video is nudged later within the group, plus a loose user clip elsewhere.
    const userClipId = 'user-music'
    const jcutDoc: EditorDocument = {
      ...first.document,
      timeline: {
        ...first.document.timeline,
        clips: [
          ...first.document.timeline.clips.map((clip) =>
            clip.kind === 'video' && clip.slotId === SLOT_1
              ? { ...clip, timelineStart: clip.timelineStart + 0.5, sourceIn: 0.5 }
              : clip
          ),
          {
            kind: 'audio' as const,
            id: userClipId,
            trackId: 'track-a1',
            timelineStart: 30,
            linkId: null,
            slotId: null,
            source: { revisionId: REV_AV },
            sourceIn: 0,
            sourceOut: 2,
            speed: 1,
            volume: 0.4,
            fadeIn: 0,
            fadeOut: 0,
            muted: false,
            segmentId: null
          }
        ]
      }
    }
    // Trigger a relayout by replacing slot3's take.
    const result = assemble(jcutDoc, domain({ slot3: revisionSentinel(REV_SILENT_NEW) }), bindings)
    const video = result.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.slotId === SLOT_1
    )
    const partner = result.document.timeline.clips.find(
      (clip): clip is AudioClip => clip.kind === 'audio' && clip.slotId === SLOT_1
    )
    expect(video).toBeDefined()
    expect(partner).toBeDefined()
    // The 0.5s J-cut offset between audio and video survives the group shift.
    expect(video!.timelineStart - partner!.timelineStart).toBeCloseTo(0.5)
    // The unbound user clip did not move.
    expect(
      result.document.timeline.clips.find((clip) => clip.id === userClipId)?.timelineStart
    ).toBe(30)
  })

  it('shifts linked-but-unbound stems with their group during relayout, keeping the offset', () => {
    const first = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const bindings = bindingsFromCommands(first)
    const video = first.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.slotId === SLOT_1
    )
    expect(video?.linkId).not.toBeNull()
    // Nudge the whole bound group +2s, then hang a stem off the video's linkId
    // on an unmanaged track, 1s into the (shifted) clip.
    const stemId = 'stem-dialogue'
    const stemDoc: EditorDocument = {
      ...first.document,
      timeline: {
        ...first.document.timeline,
        tracks: [
          ...first.document.timeline.tracks,
          {
            id: 'track-stems',
            type: 'audio' as const,
            name: 'Dialogue',
            muted: false,
            locked: false,
            assemblyManaged: false
          }
        ],
        clips: [
          ...first.document.timeline.clips.map((clip) =>
            clip.slotId === SLOT_1 ? { ...clip, timelineStart: clip.timelineStart + 2 } : clip
          ),
          {
            kind: 'audio' as const,
            id: stemId,
            trackId: 'track-stems',
            timelineStart: video!.timelineStart + 2 + 1,
            linkId: video!.linkId,
            slotId: null,
            source: { revisionId: REV_STEM },
            sourceIn: 0,
            sourceOut: 2,
            speed: 1,
            volume: 1,
            fadeIn: 0,
            fadeOut: 0,
            muted: false,
            segmentId: null
          }
        ]
      }
    }
    const result = assemble(stemDoc, domain(), bindings)
    const videoAfter = result.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.slotId === SLOT_1
    )
    const stemAfter = result.document.timeline.clips.find(
      (clip): clip is AudioClip => clip.id === stemId
    )
    expect(videoAfter).toBeDefined()
    expect(stemAfter).toBeDefined()
    // The group snapped back to the cursor and the stem rode along with it.
    expect(stemAfter!.timelineStart - videoAfter!.timelineStart).toBeCloseTo(1)
    expect(stemAfter!.timelineStart).toBeCloseTo(videoAfter!.timelineStart + 1)
  })

  it('replaceSource never rewrites a linked-but-unbound stem nor binds it', () => {
    const first = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const bindings = bindingsFromCommands(first)
    const video = first.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.slotId === SLOT_1
    )
    const stemId = 'stem-dialogue'
    const stemDoc: EditorDocument = {
      ...first.document,
      timeline: {
        ...first.document.timeline,
        tracks: [
          ...first.document.timeline.tracks,
          {
            id: 'track-stems',
            type: 'audio' as const,
            name: 'Dialogue',
            muted: false,
            locked: false,
            assemblyManaged: false
          }
        ],
        clips: [
          ...first.document.timeline.clips,
          {
            kind: 'audio' as const,
            id: stemId,
            trackId: 'track-stems',
            timelineStart: video!.timelineStart,
            linkId: video!.linkId,
            slotId: null,
            source: { revisionId: REV_STEM },
            sourceIn: 0,
            sourceOut: 2,
            speed: 1,
            volume: 1,
            fadeIn: 0,
            fadeOut: 0,
            muted: false,
            segmentId: null
          }
        ]
      }
    }
    // New take for slot 1 → replaceSource over the bound group.
    const result = assemble(stemDoc, domain({ slot1: revisionSentinel(REV_NEW) }), bindings)
    const videoAfter = result.document.timeline.clips.find(
      (clip): clip is VideoClip => clip.kind === 'video' && clip.slotId === SLOT_1
    )
    const stemAfter = result.document.timeline.clips.find(
      (clip): clip is AudioClip => clip.id === stemId
    )
    expect(videoAfter?.source.revisionId).toBe(REV_NEW)
    // The stem kept its own source and stayed out of the refreshed binding.
    expect(stemAfter?.source.revisionId).toBe(REV_STEM)
    const slot1Bind = result.bindingCommands.find(
      (command) => command.type === 'assembly.bind' && command.clipSlotId === SLOT_1
    )
    expect(slot1Bind).toBeDefined()
    expect(slot1Bind?.type === 'assembly.bind' ? slot1Bind.timelineItemIds : []).not.toContain(
      stemId
    )
  })

  it('a second assemble over an untouched result is a no-op plan', () => {
    const first = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const bindings = bindingsFromCommands(first)
    const plan = planDomainToEditor(domain(), buildAssemblyView(first.document), bindings)
    const actionable = plan.editorOps.filter(
      (op) => op.type !== 'setMarkers' // markers converged too, but keep the assert explicit
    )
    expect(actionable).toEqual([])
    expect(plan.editorOps.filter((op) => op.type === 'setMarkers')).toEqual([])
    expect(plan.bindingOps).toEqual([])
  })
})

describe('buildAssemblyView', () => {
  it('mints sentinels, maps the managed track to index 0, and flags placeholders', () => {
    const result = assemble(createEmptyDocument(PROJECT_ID), domain(), [])
    const view = buildAssemblyView(result.document)
    const videoClip = view.clips.find((clip) => clip.assetPath === revisionSentinel(REV_AV))
    expect(videoClip?.trackIndex).toBe(0)
    const placeholderView = view.clips.find((clip) => clip.isPlaceholder)
    expect(placeholderView?.assetPath).toBe('')
    const audioView = view.clips.find((clip) => !clip.isPlaceholder && clip.trackIndex !== 0)
    expect(audioView).toBeDefined()
    expect(view.markers.every((marker) => marker.kind === 'act' || marker.kind === 'scene')).toBe(
      true
    )
  })
})

describe('scoped assembly boundaries', () => {
  it('preserves an out-of-scope act offset and places new material after its real end', () => {
    const order = domain({ slot2: null, slot3: null })
    const firstOrder = { ...order, slots: [order.slots[0]!] }
    const first = assemble(createEmptyDocument(PROJECT_ID), firstOrder, [])
    const document = {
      ...first.document,
      timeline: {
        ...first.document.timeline,
        clips: first.document.timeline.clips.map((clip) => ({
          ...clip,
          timelineStart: clip.timelineStart + 10
        }))
      }
    }
    const bindings = bindingsFromCommands(first)
    const onlySlotIds = new Set([SLOT_2])
    order.slots[1]!.plannedDurationSeconds = 8
    const plan = planDomainToEditor(order, buildAssemblyView(document), bindings, { onlySlotIds })
    const result = executeAssemblyPlan({
      document,
      domain: order,
      plan,
      bindings,
      editorDocumentId: DOCUMENT_ID,
      revisionInfoById: revisionInfo(),
      onlySlotIds,
      newId: idCounter('scope')
    })
    expect(result.document.timeline.clips.filter((clip) => clip.slotId === SLOT_1)).toEqual(
      document.timeline.clips
    )
    const added = result.document.timeline.clips.find((clip) => clip.slotId === SLOT_2)
    expect(added).toMatchObject({ kind: 'placeholder', timelineStart: 14, duration: 8 })
    expect(result.document.timeline.clips.some((clip) => clip.slotId === SLOT_3)).toBe(false)
  })
})

it('rejects a scoped duration change that crosses an untouched act boundary', () => {
  const order = domain({ slot2: null })
  const first = assemble(createEmptyDocument(PROJECT_ID), order, [])
  const bindings = bindingsFromCommands(first)
  const replacement = domain({ slot1: revisionSentinel(REV_NEW), slot2: null })
  const onlySlotIds = new Set([SLOT_1])
  const plan = planDomainToEditor(replacement, buildAssemblyView(first.document), bindings, {
    onlySlotIds
  })
  expect(() =>
    executeAssemblyPlan({
      document: first.document,
      domain: replacement,
      plan,
      bindings,
      editorDocumentId: DOCUMENT_ID,
      revisionInfoById: revisionInfo(),
      onlySlotIds
    })
  ).toThrow('Use whole-film sync')
})
