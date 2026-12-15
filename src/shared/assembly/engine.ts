import type { AssemblyMarker, Bindings, DomainOrder, EditorTimelineView, SyncPlan } from './types'

const emptyPlan = (): SyncPlan => ({ editorOps: [], domainOps: [], bindingOps: [] })
const byOrder = <T extends { id: string; orderKey: string }>(a: T, b: T): number =>
  (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0) || a.id.localeCompare(b.id)

function ordered(domain: DomainOrder) {
  const acts = [...domain.acts].sort(byOrder)
  const scenes = acts.flatMap((act) =>
    domain.scenes.filter((scene) => scene.actId === act.id).sort(byOrder)
  )
  const slots = scenes.flatMap((scene) =>
    domain.slots.filter((slot) => slot.sceneId === scene.id).sort(byOrder)
  )
  return { acts, scenes, slots }
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function groupStart(binding: Bindings[number], editor: EditorTimelineView): number | null {
  const ids = new Set(binding.timelineItemIds)
  const starts = editor.clips.filter((clip) => ids.has(clip.id)).map((clip) => clip.startTime)
  return starts.length ? Math.min(...starts) : null
}

function groupPosition(
  binding: Bindings[number],
  editor: EditorTimelineView
): [number, number] | null {
  const ids = new Set(binding.timelineItemIds)
  const positioned = editor.clips
    .map((clip, index) => ({ clip, index }))
    .filter(({ clip }) => ids.has(clip.id))
  if (!positioned.length) return null
  return [
    Math.min(...positioned.map(({ clip }) => clip.startTime)),
    Math.min(...positioned.map(({ index }) => index))
  ]
}

function markerTimeForSlot(
  slotId: string | undefined,
  cursor: number,
  bindingBySlot: Map<string, Bindings[number]>,
  editor: EditorTimelineView
): number {
  if (!slotId) return cursor
  const binding = bindingBySlot.get(slotId)
  return binding ? (groupStart(binding, editor) ?? cursor) : cursor
}

function expectedMarkers(
  domain: DomainOrder,
  editor: EditorTimelineView,
  bindings: Bindings,
  scope: PlanScope
): AssemblyMarker[] {
  const { acts } = ordered(domain)
  const bindingBySlot = new Map(bindings.map((binding) => [binding.clipSlotId, binding]))
  const markers: AssemblyMarker[] = []
  const clipsById = new Set(editor.clips.map((clip) => clip.id))
  const inScope = (slotId: string): boolean =>
    scope.onlySlotIds === undefined || scope.onlySlotIds.has(slotId)
  const present = (slotId: string): boolean => {
    const binding = bindingBySlot.get(slotId)
    return inScope(slotId) || binding?.timelineItemIds.some((id) => clipsById.has(id)) === true
  }
  let cursor = 0
  for (const act of acts) {
    const scenes = domain.scenes.filter((scene) => scene.actId === act.id).sort(byOrder)
    const presentActSlots = scenes
      .flatMap((scene) => domain.slots.filter((slot) => slot.sceneId === scene.id).sort(byOrder))
      .filter((slot) => present(slot.id))
    const firstActSlot = presentActSlots.at(0)
    if (!firstActSlot) continue
    const actTime = markerTimeForSlot(firstActSlot?.id, cursor, bindingBySlot, editor)
    markers.push({ id: `act:${act.id}`, kind: 'act', refId: act.id, name: act.name, time: actTime })
    cursor = actTime
    for (const scene of scenes) {
      const slots = domain.slots
        .filter((slot) => slot.sceneId === scene.id)
        .sort(byOrder)
        .filter((slot) => present(slot.id))
      if (slots.length === 0) continue
      const sceneTime = markerTimeForSlot(slots[0]?.id, cursor, bindingBySlot, editor)
      markers.push({
        id: `scene:${scene.id}`,
        kind: 'scene',
        refId: scene.id,
        name: scene.name,
        time: sceneTime
      })
      cursor = sceneTime
      for (const slot of slots) {
        const binding = bindingBySlot.get(slot.id)
        const ids = new Set(binding?.timelineItemIds ?? [])
        const clips = editor.clips.filter((clip) => ids.has(clip.id))
        if (clips.length)
          cursor = Math.max(cursor, ...clips.map((clip) => clip.startTime + clip.duration))
        else cursor += slot.durationSeconds ?? 0
      }
    }
  }
  return markers
}

function markersEqual(actual: EditorTimelineView['markers'], expected: AssemblyMarker[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((marker, index) => {
      const wanted = expected[index]
      if (!wanted) return false
      return (
        marker.id === wanted.id &&
        marker.kind === wanted.kind &&
        marker.refId === wanted.refId &&
        marker.name === wanted.name &&
        marker.time === wanted.time
      )
    })
  )
}

export interface PlanScope {
  /**
   * Restrict which slots the plan may CHANGE (act-scoped assembly). The domain
   * still arrives whole — ordering anchors, sequential layout and markers are
   * all derived from the full film, so a scoped run inserts an act in its right
   * place instead of stacking it at zero. Slots outside the scope keep their
   * bindings, sources and positions untouched.
   */
  onlySlotIds?: ReadonlySet<string>
}

export function planDomainToEditor(
  domain: DomainOrder,
  editorView: EditorTimelineView,
  bindings: Bindings,
  scope: PlanScope = {}
): SyncPlan {
  const plan = emptyPlan()
  const { slots } = ordered(domain)
  const domainIds = new Set(slots.map(({ id }) => id))
  const bindingBySlot = new Map(bindings.map((binding) => [binding.clipSlotId, binding]))
  const inScope = (slotId: string): boolean =>
    scope.onlySlotIds === undefined || scope.onlySlotIds.has(slotId)

  for (const binding of bindings) {
    if (!inScope(binding.clipSlotId)) continue
    if (!domainIds.has(binding.clipSlotId)) {
      plan.editorOps.push({
        type: 'removeItems',
        timelineItemIds: [...binding.timelineItemIds],
        reason: 'slot-deleted',
        requiresConfirmation: true
      })
      plan.bindingOps.push({ type: 'delete', clipSlotId: binding.clipSlotId })
    }
  }

  let previousSlotId: string | null = null
  let previousBoundSlotId: string | null = null
  const clipsById = new Map(editorView.clips.map((clip) => [clip.id, clip]))
  for (const slot of slots) {
    const binding = bindingBySlot.get(slot.id)
    // A binding with ZERO live members is stale (its timeline items belong to an
    // abandoned document). Treat the slot as unbound and re-insert; the executor
    // re-binds the fresh ids, preserving the stale binding's pinned flag.
    const isStale =
      binding !== undefined && !binding.timelineItemIds.some((id) => clipsById.has(id))
    if (!inScope(slot.id)) {
      // Out of scope: emit nothing, but keep the ordering anchors walking so an
      // in-scope insert lands after the material that really precedes it. Only
      // slots actually ON the timeline may anchor — an unbound out-of-scope slot
      // is not inserted by this run, so it cannot be an afterSlotId.
      if (binding !== undefined && !isStale) {
        previousBoundSlotId = slot.id
        previousSlotId = slot.id
      }
      continue
    }
    if (!binding || isStale) {
      if (slot.activeTakeSentinel && slot.durationSeconds !== null) {
        plan.editorOps.push({
          type: 'insertClip',
          slotId: slot.id,
          assetPath: slot.activeTakeSentinel,
          durationSeconds: slot.durationSeconds,
          afterSlotId: previousSlotId
        })
      } else {
        plan.editorOps.push({
          type: 'insertPlaceholder',
          slotId: slot.id,
          afterSlotId: previousSlotId
        })
      }
      previousSlotId = slot.id
      continue
    }

    const existingIds = binding.timelineItemIds.filter((id) => clipsById.has(id))
    if (!sameStrings(existingIds, binding.timelineItemIds)) {
      // existingIds is non-empty here — fully-stale bindings took the insert path above.
      plan.bindingOps.push({
        type: 'update',
        clipSlotId: slot.id,
        timelineItemIds: existingIds,
        pinned: binding.pinned
      })
    }
    const groupAssetPaths = existingIds.map((id) => clipsById.get(id)?.assetPath)
    if (
      !binding.pinned &&
      slot.activeTakeSentinel &&
      groupAssetPaths.some((path) => path !== slot.activeTakeSentinel)
    ) {
      plan.editorOps.push({
        type: 'replaceSource',
        timelineItemIds: [...binding.timelineItemIds],
        assetPath: slot.activeTakeSentinel
      })
    }
    const position = groupPosition(binding, editorView)
    const actualPrevious =
      bindings
        .filter((candidate) => candidate.clipSlotId !== slot.id)
        .map((candidate) => ({
          id: candidate.clipSlotId,
          position: groupPosition(candidate, editorView)
        }))
        .filter(
          (candidate): candidate is { id: string; position: [number, number] } =>
            candidate.position !== null
        )
        .filter(
          (candidate) =>
            position === null ||
            candidate.position[0] < position[0] ||
            (candidate.position[0] === position[0] && candidate.position[1] < position[1])
        )
        .sort(
          (a, b) =>
            a.position[0] - b.position[0] ||
            a.position[1] - b.position[1] ||
            a.id.localeCompare(b.id)
        )
        .at(-1)?.id ?? null
    if (actualPrevious !== previousBoundSlotId) {
      plan.editorOps.push({ type: 'moveGroup', slotId: slot.id, afterSlotId: previousSlotId })
    }
    previousBoundSlotId = slot.id
    previousSlotId = slot.id
  }

  const markers = expectedMarkers(domain, editorView, bindings, scope)
  if (!markersEqual(editorView.markers, markers))
    plan.editorOps.push({ type: 'setMarkers', markers })
  return plan
}
