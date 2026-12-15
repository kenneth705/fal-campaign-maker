import { planDomainToEditor } from '@shared/assembly/engine'
import type { Bindings, DomainOrder, SyncPlan } from '@shared/assembly/types'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import {
  executeAssemblyPlan,
  type AssemblyRevisionInfo,
  type ExecuteAssemblyResult
} from '@shared/editor/assembly-executor'
import { buildAssemblyView, revisionSentinel } from '@shared/editor/assembly-projection'
import {
  createEmptyDocument,
  type EditorClip,
  type EditorDocument,
  serializeEditorDocument
} from '@shared/editor/document'
import {
  clipEnd,
  sortedTrackClips,
  TIMELINE_EPSILON_SECONDS,
  validateDocument
} from '@shared/editor/query'
import { ipc } from '../../lib/ipc'
import { documentCoordinator } from '../editor/store/documentCoordinator'

export interface AssembleV2Summary {
  documentId: string
  timelineName: string
  inserted: number
  replaced: number
  /** Slots without video that now hold a bound placeholder clip. */
  placeholders: number
  alreadyInSync: boolean
}

export const FULL_FILM_TIMELINE_NAME = 'Full film'

export interface FilmSyncPreview {
  hasFilmTimeline: boolean
  inSync: boolean
  inserted: number
  replaced: number
  placeholders: number
  /** Act ids (PROJECT act ids) containing at least one out-of-sync slot. */
  behindActIds: string[]
}

interface FilmSyncContext {
  hadFilmTimeline: boolean
  documentId: string
  timelineName: string
  revision: number | null
  document: ReturnType<typeof createEmptyDocument>
  bindings: Bindings
  domain: DomainOrder
  plan: SyncPlan
  revisionInfoById: Map<string, AssemblyRevisionInfo>
}

/**
 * "Assemble to editor" against the NEW (v2) editor document. Same contract as
 * the legacy driver: run only while the editor tab is unmounted; the revision
 * guard turns any race into a loud CONFLICT. Placeholders and act/scene markers
 * are applied for real — the v2 schema holds them.
 */
export async function syncStoryboardToFilm(input: {
  projectId: string
  snapshot: ProjectSnapshot
  /** Assemble only these CLIP SLOTS (act-scoped assembly); everything else on
   *  the timeline is left exactly as it is, though the act is still positioned
   *  correctly among it. Slot ids — not an act id — because the caller holds the
   *  live slots and a storyboard act's own id is not the project act's id. */
  onlySlotIds?: ReadonlySet<string>
}): Promise<AssembleV2Summary> {
  const { projectId, snapshot, onlySlotIds } = input
  const context = await loadFilmSyncContext({
    projectId,
    snapshot,
    createFilmIfMissing: true,
    ...(onlySlotIds ? { onlySlotIds } : {})
  })
  const { documentId, timelineName, revisionInfoById } = context
  return documentCoordinator.mutate<AssembleV2Summary>(
    { projectId, documentId },
    async (document) => {
      // Earlier queued syncs may have replaced the binding ids. Derive from the
      // current snapshot only after obtaining the document's transaction turn.
      const { snapshot: currentSnapshot } = await ipc.getProjectSnapshot({ projectId })
      const bindings = currentSnapshot.assemblyBindings.filter(
        (binding) => binding.editorDocumentId === documentId
      )
      const domain = buildDomainOrder(
        currentSnapshot,
        revisionInfoById,
        await plannedDurations(projectId)
      )
      const plan = planDomainToEditor(
        domain,
        buildAssemblyView(document),
        bindings,
        onlySlotIds ? { onlySlotIds } : {}
      )
      const actionable = plan.editorOps.filter((op) => op.type !== 'removeItems')
      if (actionable.length === 0 && plan.bindingOps.length === 0) {
        return {
          document,
          result: {
            documentId,
            timelineName,
            inserted: 0,
            replaced: 0,
            placeholders: 0,
            alreadyInSync: true
          }
        }
      }
      const result = executeAssemblyPlan({
        editorDocumentId: documentId,
        document,
        plan,
        domain,
        bindings,
        revisionInfoById,
        onlySlotIds
      })
      assertValidSyncResult(result.document)
      return {
        document: result.document,
        commands: result.bindingCommands,
        result: {
          documentId,
          timelineName,
          inserted: result.summary.inserted,
          replaced: result.summary.replaced,
          placeholders: result.summary.placeholders,
          alreadyInSync: false
        }
      }
    }
  )
}

export async function previewFilmSync(input: {
  projectId: string
  snapshot: ProjectSnapshot
}): Promise<FilmSyncPreview> {
  const context = await loadFilmSyncContext({
    projectId: input.projectId,
    snapshot: input.snapshot,
    createFilmIfMissing: false
  })
  const actionable = context.plan.editorOps.filter((op) => op.type !== 'removeItems')
  let summary: ExecuteAssemblyResult['summary'] = {
    inserted: 0,
    replaced: 0,
    placeholders: 0,
    markersSet: false
  }
  if (actionable.length > 0) {
    const result = executeAssemblyPlan({
      editorDocumentId: context.documentId,
      document: context.document,
      plan: context.plan,
      domain: context.domain,
      bindings: context.bindings,
      revisionInfoById: context.revisionInfoById
    })
    assertValidSyncResult(result.document)
    summary = result.summary
  }
  return {
    hasFilmTimeline: context.hadFilmTimeline,
    inSync:
      context.hadFilmTimeline && actionable.length === 0 && context.plan.bindingOps.length === 0,
    inserted: summary.inserted,
    replaced: summary.replaced,
    placeholders: summary.placeholders,
    behindActIds: behindActIds(context.plan, context.bindings, input.snapshot)
  }
}

function assertValidSyncResult(document: EditorDocument): void {
  const issues = validateDocument(document)
  if (issues.length === 0) return

  const moveInstruction = managedTrackOverlapInstruction(document)
  const issueSummary = issues.slice(0, 3).join('; ')
  throw new Error(
    `Sync produced an invalid timeline: ${issueSummary}. ${
      moveInstruction ? `${moveInstruction} ` : ''
    }Nothing was saved.`
  )
}

function managedTrackOverlapInstruction(document: EditorDocument): string | null {
  for (const track of document.timeline.tracks) {
    if (!track.assemblyManaged) continue
    const clips = sortedTrackClips(document, track.id)
    for (let index = 0; index + 1 < clips.length; index += 1) {
      const left = clips[index]
      const right = clips[index + 1]
      if (!left || !right || clipEnd(left) <= right.timelineStart + TIMELINE_EPSILON_SECONDS) {
        continue
      }
      const clip = preferredMoveCandidate(left, right)
      return `Move clip "${clipLabel(clip)}" off assembly track "${track.name}" (${track.id}) before syncing.`
    }
  }
  return null
}

function preferredMoveCandidate(left: EditorClip, right: EditorClip): EditorClip {
  const clips = [left, right]
  return (
    clips.find((clip) => clip.slotId === null && clip.linkId === null) ??
    clips.find((clip) => clip.slotId === null) ??
    right
  )
}

function clipLabel(clip: EditorClip): string {
  if (clip.kind === 'placeholder') return `${clip.label} (${clip.id})`
  return clip.id
}

async function loadFilmSyncContext(input: {
  projectId: string
  snapshot: ProjectSnapshot
  createFilmIfMissing: boolean
  onlySlotIds?: ReadonlySet<string>
}): Promise<FilmSyncContext> {
  const [{ assets }, { documents }] = await Promise.all([
    ipc.listAssets({ projectId: input.projectId }),
    ipc.listEditorDocuments({ projectId: input.projectId })
  ])
  const revisionInfoById = new Map<string, AssemblyRevisionInfo>()
  for (const item of assets) {
    for (const revision of item.revisions) {
      revisionInfoById.set(revision.id, {
        kind: item.asset.kind,
        ...(revision.durationSeconds != null ? { durationSeconds: revision.durationSeconds } : {}),
        ...(revision.hasAudio != null ? { hasAudio: revision.hasAudio } : {}),
        ...(revision.width != null ? { width: revision.width } : {}),
        ...(revision.height != null ? { height: revision.height } : {})
      })
    }
  }

  const film = documents.find((candidate) => candidate.scopeType === 'film')
  const hadFilmTimeline = Boolean(film)
  let documentId = film?.id ?? 'film-sync-preview'
  let timelineName = film?.name ?? FULL_FILM_TIMELINE_NAME
  let revision: number | null = null
  let document = createEmptyDocument(input.projectId)
  if (film) {
    const store = await documentCoordinator.open({ projectId: input.projectId, documentId })
    revision = store.getState().save.revision
    document = store.getState().doc
  } else if (input.createFilmIfMissing) {
    const created = await ipc.createEditorDocument({
      projectId: input.projectId,
      name: FULL_FILM_TIMELINE_NAME,
      body: serializeEditorDocument(document),
      scopeType: 'film'
    })
    documentId = created.documentId
    timelineName = FULL_FILM_TIMELINE_NAME
    const store = await documentCoordinator.open({ projectId: input.projectId, documentId })
    revision = store.getState().save.revision
    document = store.getState().doc
  }
  const bindings =
    hadFilmTimeline || input.createFilmIfMissing
      ? input.snapshot.assemblyBindings.filter((binding) => binding.editorDocumentId === documentId)
      : []
  const domain = buildDomainOrder(
    input.snapshot,
    revisionInfoById,
    await plannedDurations(input.projectId)
  )
  const plan = planDomainToEditor(
    domain,
    buildAssemblyView(document),
    bindings,
    input.onlySlotIds ? { onlySlotIds: input.onlySlotIds } : {}
  )
  return {
    hadFilmTimeline,
    documentId,
    timelineName,
    revision,
    document,
    bindings,
    domain,
    plan,
    revisionInfoById
  }
}

function behindActIds(plan: SyncPlan, bindings: Bindings, snapshot: ProjectSnapshot): string[] {
  const slotIds = new Set<string>(plan.bindingOps.map((op) => op.clipSlotId))
  for (const op of plan.editorOps) {
    if (op.type === 'insertClip' || op.type === 'insertPlaceholder' || op.type === 'moveGroup') {
      slotIds.add(op.slotId)
    } else if (op.type === 'replaceSource') {
      const itemIds = new Set(op.timelineItemIds)
      for (const binding of bindings) {
        if (binding.timelineItemIds.some((id) => itemIds.has(id))) slotIds.add(binding.clipSlotId)
      }
    }
  }
  const sceneById = new Map(snapshot.scenes.map((scene) => [scene.id, scene]))
  const actById = new Map(snapshot.acts.map((act) => [act.id, act]))
  const actIds = new Set<string>()
  for (const slot of snapshot.clipSlots) {
    if (!slotIds.has(slot.id)) continue
    const actId = sceneById.get(slot.sceneId)?.actId
    if (actId) actIds.add(actId)
  }
  return [...actIds].sort((left, right) => {
    const a = actById.get(left)
    const b = actById.get(right)
    return (a?.orderKey ?? '').localeCompare(b?.orderKey ?? '') || left.localeCompare(right)
  })
}

function buildDomainOrder(
  snapshot: ProjectSnapshot,
  revisionInfoById: Map<string, AssemblyRevisionInfo>,
  planned: Map<string, number>
): DomainOrder {
  return {
    acts: snapshot.acts.map(({ id, name, orderKey }) => ({ id, name, orderKey })),
    scenes: snapshot.scenes.map(({ id, name, orderKey, actId }) => ({ id, name, orderKey, actId })),
    slots: snapshot.clipSlots.map((slot) => {
      const info = slot.activeAssetRevisionId
        ? revisionInfoById.get(slot.activeAssetRevisionId)
        : undefined
      const videoReady =
        info?.kind === 'video' && info.durationSeconds != null && info.durationSeconds > 0
      return {
        id: slot.id,
        name: slot.name,
        orderKey: slot.orderKey,
        sceneId: slot.sceneId,
        activeAssetRevisionId: slot.activeAssetRevisionId,
        activeTakeSentinel:
          videoReady && slot.activeAssetRevisionId
            ? revisionSentinel(slot.activeAssetRevisionId)
            : null,
        plannedDurationSeconds:
          planned.get(slot.id) ?? slot.defaultSettings.durationSeconds ?? null,
        durationSeconds: videoReady ? (info?.durationSeconds ?? null) : null
      }
    })
  }
}

async function plannedDurations(projectId: string): Promise<Map<string, number>> {
  const { draft } = await ipc.getStoryboard({ projectId })
  return new Map(
    draft?.acts.flatMap((act) =>
      act.scenes.flatMap((scene) =>
        scene.clips.flatMap((clip) =>
          clip.appliedSlotId && clip.durationSeconds
            ? [[clip.appliedSlotId, clip.durationSeconds] as [string, number]]
            : []
        )
      )
    ) ?? []
  )
}
