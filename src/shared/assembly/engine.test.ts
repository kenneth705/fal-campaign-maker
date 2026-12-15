import { describe, expect, it } from 'vitest'
import { planDomainToEditor } from './engine'
import type { Bindings, DomainOrder, EditorTimelineView } from './types'

const domain = (): DomainOrder => ({
  acts: [
    { id: 'a1', name: 'Act One', orderKey: 'a0' },
    { id: 'a2', name: 'Act Two', orderKey: 'b0' }
  ],
  scenes: [
    { id: 'c1', actId: 'a1', name: 'Scene One', orderKey: 'a0' },
    { id: 'c2', actId: 'a1', name: 'Scene Two', orderKey: 'b0' },
    { id: 'c3', actId: 'a2', name: 'Scene Three', orderKey: 'a0' }
  ],
  slots: [
    {
      id: 's1',
      sceneId: 'c1',
      name: 'One',
      orderKey: 'a0',
      activeAssetRevisionId: 'r1',
      activeTakeSentinel: 'falmm://r1',
      durationSeconds: 4
    },
    {
      id: 's2',
      sceneId: 'c1',
      name: 'Two',
      orderKey: 'b0',
      activeAssetRevisionId: null,
      activeTakeSentinel: null,
      durationSeconds: null
    },
    {
      id: 's3',
      sceneId: 'c2',
      name: 'Three',
      orderKey: 'a0',
      activeAssetRevisionId: 'r3',
      activeTakeSentinel: 'falmm://r3',
      durationSeconds: 3
    },
    {
      id: 's4',
      sceneId: 'c3',
      name: 'Four',
      orderKey: 'a0',
      activeAssetRevisionId: 'r4',
      activeTakeSentinel: 'falmm://r4',
      durationSeconds: 2
    }
  ]
})

const clip = (id: string, assetPath: string, startTime: number, duration = 2, trackIndex = 0) => ({
  id,
  assetPath,
  trackIndex,
  startTime,
  duration,
  trimStart: 0
})

const bindings = (): Bindings => [
  { clipSlotId: 's1', timelineItemIds: ['i1'], pinned: false },
  { clipSlotId: 's2', timelineItemIds: ['i2'], pinned: false },
  { clipSlotId: 's3', timelineItemIds: ['i3'], pinned: false },
  { clipSlotId: 's4', timelineItemIds: ['i4'], pinned: false }
]

function view(
  clips = [
    clip('i1', 'falmm://r1', 0, 4),
    { ...clip('i2', '', 4, 1), isPlaceholder: true },
    clip('i3', 'falmm://r3', 5, 3),
    clip('i4', 'falmm://r4', 8, 2)
  ],
  markers: EditorTimelineView['markers'] = []
): EditorTimelineView {
  return { timelineId: 'assembly', clips, markers }
}

function syncedView(d = domain(), b = bindings()): EditorTimelineView {
  const editor = view()
  const markerOp = planDomainToEditor(d, editor, b).editorOps.find((op) => op.type === 'setMarkers')
  return { ...editor, markers: markerOp?.markers ?? [] }
}

describe('planDomainToEditor', () => {
  it('populates media slots as clips', () => {
    const plan = planDomainToEditor(domain(), view([]), [])
    expect(plan.editorOps.filter((op) => op.type === 'insertClip')).toHaveLength(3)
  })

  it('populates empty slots as placeholders', () => {
    expect(planDomainToEditor(domain(), view([]), []).editorOps).toContainEqual({
      type: 'insertPlaceholder',
      slotId: 's2',
      afterSlotId: 's1'
    })
  })

  it('uses probed duration on insertion', () => {
    expect(planDomainToEditor(domain(), view([]), []).editorOps).toContainEqual({
      type: 'insertClip',
      slotId: 's3',
      assetPath: 'falmm://r3',
      durationSeconds: 3,
      afterSlotId: 's2'
    })
  })

  it('emits act and scene markers in hierarchy order', () => {
    const markerOp = planDomainToEditor(domain(), view([]), []).editorOps.at(-1)
    expect(markerOp?.type).toBe('setMarkers')
    if (markerOp?.type === 'setMarkers') {
      expect(markerOp.markers.map(({ refId }) => refId)).toEqual(['a1', 'c1', 'c2', 'a2', 'c3'])
    }
  })

  it('puts initial boundaries at deterministic accumulated times', () => {
    const markerOp = planDomainToEditor(domain(), view([]), []).editorOps.at(-1)
    if (markerOp?.type !== 'setMarkers') throw new Error('expected markers')
    expect(markerOp.markers.map(({ time }) => time)).toEqual([0, 0, 4, 7, 7])
  })

  it('replaces an unpinned active take', () => {
    const d = domain()
    d.slots[0]!.activeTakeSentinel = 'falmm://new'
    expect(planDomainToEditor(d, syncedView(), bindings()).editorOps).toContainEqual({
      type: 'replaceSource',
      timelineItemIds: ['i1'],
      assetPath: 'falmm://new'
    })
  })

  it('does not replace a pinned active take', () => {
    const d = domain()
    d.slots[0]!.activeTakeSentinel = 'falmm://new'
    const b = bindings()
    b[0]!.pinned = true
    expect(
      planDomainToEditor(d, syncedView(), b).editorOps.some((op) => op.type === 'replaceSource')
    ).toBe(false)
  })

  it('does not replace source when sentinel already matches', () => {
    expect(
      planDomainToEditor(domain(), syncedView(), bindings()).editorOps.some(
        (op) => op.type === 'replaceSource'
      )
    ).toBe(false)
  })

  it('moves a reordered group after the correct slot', () => {
    const d = domain()
    d.slots.find(({ id }) => id === 's2')!.orderKey = 'a0'
    d.slots.find(({ id }) => id === 's1')!.orderKey = 'b0'
    expect(planDomainToEditor(d, syncedView(), bindings()).editorOps).toContainEqual({
      type: 'moveGroup',
      slotId: 's2',
      afterSlotId: null
    })
  })

  it('moves a group across scenes in global source order', () => {
    const d = domain()
    const s3 = d.slots.find(({ id }) => id === 's3')!
    s3.sceneId = 'c1'
    s3.orderKey = 'Z0'
    expect(planDomainToEditor(d, syncedView(), bindings()).editorOps).toContainEqual({
      type: 'moveGroup',
      slotId: 's3',
      afterSlotId: null
    })
  })

  it('removes deleted slot items with confirmation', () => {
    const d = domain()
    d.slots = d.slots.filter(({ id }) => id !== 's1')
    expect(planDomainToEditor(d, syncedView(), bindings()).editorOps[0]).toEqual({
      type: 'removeItems',
      timelineItemIds: ['i1'],
      reason: 'slot-deleted',
      requiresConfirmation: true
    })
  })

  it('deletes the binding for a deleted slot', () => {
    const d = domain()
    d.slots = d.slots.filter(({ id }) => id !== 's1')
    expect(planDomainToEditor(d, syncedView(), bindings()).bindingOps).toContainEqual({
      type: 'delete',
      clipSlotId: 's1'
    })
  })

  it('inserts a new slot in the middle after its domain predecessor', () => {
    const d = domain()
    d.slots.push({
      id: 'sx',
      sceneId: 'c1',
      name: 'Middle',
      orderKey: 'aV',
      activeAssetRevisionId: 'rx',
      activeTakeSentinel: 'falmm://rx',
      durationSeconds: 1
    })
    expect(planDomainToEditor(d, syncedView(), bindings()).editorOps).toContainEqual({
      type: 'insertClip',
      slotId: 'sx',
      assetPath: 'falmm://rx',
      durationSeconds: 1,
      afterSlotId: 's1'
    })
  })

  it('recomputes markers when an act is renamed', () => {
    const d = domain()
    d.acts[0]!.name = 'Renamed'
    const marker = planDomainToEditor(d, syncedView(), bindings()).editorOps.find(
      (op) => op.type === 'setMarkers'
    )
    expect(marker?.type === 'setMarkers' && marker.markers[0]?.name).toBe('Renamed')
  })

  it('replaces all split fragments as one group', () => {
    const d = domain()
    d.slots[0]!.activeTakeSentinel = 'falmm://new'
    const b = bindings()
    b[0]!.timelineItemIds = ['i1a', 'i1b']
    const e = view([clip('i1a', 'falmm://r1', 0, 2), clip('i1b', 'falmm://r1', 2, 2)])
    const op = planDomainToEditor(d, e, b).editorOps.find((item) => item.type === 'replaceSource')
    expect(op).toEqual({
      type: 'replaceSource',
      timelineItemIds: ['i1a', 'i1b'],
      assetPath: 'falmm://new'
    })
  })

  it('moves split fragments through one slot-level group op', () => {
    const b = bindings()
    b[0]!.timelineItemIds = ['i1a', 'i1b']
    const e = view([
      clip('i3', 'falmm://r3', 0),
      clip('i1a', 'falmm://r1', 2),
      clip('i1b', 'falmm://r1', 4)
    ])
    expect(
      planDomainToEditor(domain(), e, b).editorOps.filter(
        (op) => op.type === 'moveGroup' && op.slotId === 's1'
      )
    ).toHaveLength(1)
  })

  it('updates a binding when a fragment is absent', () => {
    const b = bindings()
    b[0]!.timelineItemIds = ['i1', 'gone']
    expect(planDomainToEditor(domain(), syncedView(), b).bindingOps).toContainEqual({
      type: 'update',
      clipSlotId: 's1',
      timelineItemIds: ['i1'],
      pinned: false
    })
  })

  it('is empty when fully synchronized', () => {
    expect(planDomainToEditor(domain(), syncedView(), bindings())).toEqual({
      editorOps: [],
      domainOps: [],
      bindingOps: []
    })
  })

  it('sorts unordered domain arrays deterministically', () => {
    const d = domain()
    d.slots.reverse()
    d.scenes.reverse()
    d.acts.reverse()
    expect(
      planDomainToEditor(d, view([]), [])
        .editorOps.slice(0, 4)
        .map((op) => ('slotId' in op ? op.slotId : ''))
    ).toEqual(['s1', 's2', 's3', 's4'])
  })

  it('returns deeply equal plans for identical inputs', () => {
    expect(planDomainToEditor(domain(), view([]), [])).toEqual(
      planDomainToEditor(domain(), view([]), [])
    )
  })

  it('scopes marker presence to the act document without touching foreign slots', () => {
    const actTwoBindings: Bindings = [{ clipSlotId: 's4', timelineItemIds: ['i4'], pinned: false }]
    const plan = planDomainToEditor(
      domain(),
      view([clip('i4', 'falmm://r4', 0, 2)]),
      actTwoBindings,
      { onlySlotIds: new Set(['s4']) }
    )
    expect(plan.editorOps.filter((op) => op.type === 'removeItems')).toEqual([])
    expect(plan.bindingOps.filter((op) => op.type === 'delete')).toEqual([])
    const markerOp = plan.editorOps.find((op) => op.type === 'setMarkers')
    expect(markerOp?.type === 'setMarkers' && markerOp.markers.map(({ refId }) => refId)).toEqual([
      'a2',
      'c3'
    ])
  })

  it('keeps markers for other acts whose live-bound material is already in this document', () => {
    const documentBindings: Bindings = [
      { clipSlotId: 's1', timelineItemIds: ['i1'], pinned: false },
      { clipSlotId: 's4', timelineItemIds: ['i4'], pinned: false }
    ]
    const plan = planDomainToEditor(
      domain(),
      view([clip('i1', 'falmm://r1', 0, 4), clip('i4', 'falmm://r4', 4, 2)]),
      documentBindings,
      { onlySlotIds: new Set(['s4']) }
    )
    const markerOp = plan.editorOps.find((op) => op.type === 'setMarkers')
    expect(markerOp?.type === 'setMarkers' && markerOp.markers.map(({ refId }) => refId)).toEqual([
      'a1',
      'c1',
      'a2',
      'c3'
    ])
  })

  it('keeps the full marker set for an unscoped run', () => {
    const markerOp = planDomainToEditor(domain(), view([]), []).editorOps.find(
      (op) => op.type === 'setMarkers'
    )
    expect(markerOp?.type === 'setMarkers' && markerOp.markers.map(({ refId }) => refId)).toEqual([
      'a1',
      'c1',
      'c2',
      'a2',
      'c3'
    ])
  })
})


describe('stale-binding heal (abandoned-document migration)', () => {
  it('re-inserts a video-ready slot whose binding has zero live members', () => {
    const stale: Bindings = [
      { clipSlotId: 's1', timelineItemIds: ['dead-1', 'dead-2'], pinned: true }
    ]
    const plan = planDomainToEditor(
      domain(),
      { timelineId: 'assembly', clips: [], markers: [] },
      stale
    )
    const inserts = plan.editorOps.filter((op) => op.type === 'insertClip')
    expect(inserts).toEqual([
      expect.objectContaining({ type: 'insertClip', slotId: 's1', assetPath: 'falmm://r1' }),
      expect.objectContaining({ type: 'insertClip', slotId: 's3' }),
      expect.objectContaining({ type: 'insertClip', slotId: 's4' })
    ])
    // The stale binding must not surface as an update carrying dead ids.
    expect(plan.bindingOps.filter((op) => op.type === 'update')).toEqual([])
    expect(plan.editorOps.some((op) => op.type === 'replaceSource')).toBe(false)
  })

  it('re-inserts a placeholder for a stale-bound slot without video', () => {
    const stale: Bindings = [{ clipSlotId: 's2', timelineItemIds: ['dead-1'], pinned: false }]
    const plan = planDomainToEditor(
      domain(),
      { timelineId: 'assembly', clips: [], markers: [] },
      stale
    )
    expect(plan.editorOps).toContainEqual(
      expect.objectContaining({ type: 'insertPlaceholder', slotId: 's2' })
    )
  })

  it('keeps the shrink-to-live-ids update for partially stale bindings', () => {
    const partial: Bindings = [
      { clipSlotId: 's1', timelineItemIds: ['i1', 'dead-1'], pinned: false }
    ]
    const editor = view([clip('i1', 'falmm://r1', 0, 4)])
    const plan = planDomainToEditor(domain(), editor, partial)
    expect(plan.bindingOps).toContainEqual({
      type: 'update',
      clipSlotId: 's1',
      timelineItemIds: ['i1'],
      pinned: false
    })
    expect(plan.editorOps.some((op) => op.type === 'insertClip' && op.slotId === 's1')).toBe(false)
  })
})

// Act-scoped assembly ("Assemble & edit" on one act). The domain stays WHOLE —
// only the set of slots the plan may change narrows. Passing a filtered domain
// instead would be silently destructive: every other act's binding would look
// slot-deleted, and the executor's sequential relayout would stack the act at
// time zero on top of the material already there.
describe('planDomainToEditor act scope', () => {
  const act2Only = { onlySlotIds: new Set(['s4']) }
  const notMarkers = (plan: ReturnType<typeof planDomainToEditor>) =>
    plan.editorOps.filter((op) => op.type !== 'setMarkers')

  it('anchors the act after the last preceding slot that is really on the timeline', () => {
    const priorBindings: Bindings = bindings().filter(({ clipSlotId }) => clipSlotId !== 's4')
    const editor = view([
      clip('i1', 'falmm://r1', 0, 4),
      { ...clip('i2', '', 4, 1), isPlaceholder: true },
      clip('i3', 'falmm://r3', 5, 3)
    ])
    const plan = planDomainToEditor(domain(), editor, priorBindings, act2Only)
    expect(notMarkers(plan)).toEqual([
      {
        type: 'insertClip',
        slotId: 's4',
        assetPath: 'falmm://r4',
        durationSeconds: 2,
        afterSlotId: 's3'
      }
    ])
  })

  it('anchors at the head when no earlier slot is on the timeline yet', () => {
    const plan = planDomainToEditor(domain(), view([]), [], act2Only)
    expect(notMarkers(plan)).toEqual([
      {
        type: 'insertClip',
        slotId: 's4',
        assetPath: 'falmm://r4',
        durationSeconds: 2,
        afterSlotId: null
      }
    ])
  })

  it('never removes another act’s items for a slot deleted outside the scope', () => {
    const d = domain()
    d.slots = d.slots.filter(({ id }) => id !== 's1')
    const plan = planDomainToEditor(d, syncedView(), bindings(), act2Only)
    expect(plan.editorOps.some((op) => op.type === 'removeItems')).toBe(false)
    expect(plan.bindingOps).toEqual([])
    // Unscoped, the same input DOES remove it — the scope is what protects it.
    expect(
      planDomainToEditor(d, syncedView(), bindings()).editorOps.some(
        (op) => op.type === 'removeItems'
      )
    ).toBe(true)
  })

  it('leaves another act’s regenerated take alone but still retargets its own', () => {
    const d = domain()
    d.slots[0]!.activeTakeSentinel = 'falmm://r1-take2'
    d.slots[3]!.activeTakeSentinel = 'falmm://r4-take2'
    const plan = planDomainToEditor(d, syncedView(), bindings(), act2Only)
    expect(plan.editorOps.filter((op) => op.type === 'replaceSource')).toEqual([
      { type: 'replaceSource', timelineItemIds: ['i4'], assetPath: 'falmm://r4-take2' }
    ])
  })

  it('changes nothing for an empty scope — callers must not pass one by accident', () => {
    // Shipped once: BoardView passed a STORYBOARD act id where project slot ids
    // were wanted, so the scope matched nothing and the assemble "succeeded" with
    // an empty timeline. The engine is right to no-op; the caller guards the case.
    const plan = planDomainToEditor(domain(), view([]), [], { onlySlotIds: new Set<string>() })
    expect(notMarkers(plan)).toEqual([])
    expect(plan.bindingOps).toEqual([])
  })

  it('an absent scope keeps the whole-project behaviour', () => {
    const d = domain()
    d.slots[0]!.activeTakeSentinel = 'falmm://r1-take2'
    const plan = planDomainToEditor(d, syncedView(), bindings())
    expect(plan.editorOps).toContainEqual({
      type: 'replaceSource',
      timelineItemIds: ['i1'],
      assetPath: 'falmm://r1-take2'
    })
  })
})
