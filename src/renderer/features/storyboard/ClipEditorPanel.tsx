import { useEffect, useMemo, useRef, useState } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  Clapperboard,
  Download,
  FolderOpen,
  ImagePlus,
  Import,
  Loader2,
  Plus,
  RefreshCw,
  ScanFace,
  ShieldCheck,
  Trash2,
  Wand2,
  X
} from 'lucide-react'
import type { StoryboardClip, StoryboardEntityTag } from '@shared/domain/storyboard'
import { COSINE_MATCH_THRESHOLD, type TakeIdentityScore } from '@shared/domain/identity-qc'
import type { MentionDocument } from '@shared/domain/mention-document'
import { fromMentionText, toMentionText } from '@shared/domain/mention-text'
import type { EntityWithViews } from '@shared/domain/entities'
import type { ReferenceBinding } from '@shared/domain/references'
import { ipc } from '../../lib/ipc'
import { invalidateProjectData } from '../../data/resources'
import { flushPendingEdits, registerPendingEdit } from '../../lib/pendingEdits'
import { ConfirmDialog } from '../../ui/Dialog'
import { MentionEditor, type MentionOption } from '../../ui/MentionEditor'
import { MediaPicker, scrimMouseDown, useOverlay } from '../../ui/kit'
import { mediaUrl, thumbUrl } from '../../lib/mediaUrl'
import * as cmd from '../project/commands'
import { useProjectStore } from '../project/projectStore'
import { EffectiveModelChip } from '../models/EffectiveModelChip'
import { ReferencePicker } from './ReferencePicker'
import { EditImageDialog } from './EditImageDialog'
import { useStoryboardStore } from './storyboardStore'
import { useMonologueStore } from './monologueStore'
import { getProjectPref } from '../../lib/prefs'
import { coverageRowForClip, useCoverageStore } from './coverageStore'
import { formatBlocking, ledgerStampState } from './coverageMath'
import {
  clipQcForSlot,
  clipQcForSetup,
  clipQcForStoryboardClip,
  clipQcForTake,
  clipQcLineageKey,
  clipQcPresentation,
  EMPTY_CLIP_QC_EVENTS,
  EMPTY_CLIP_QC_RESULTS,
  useClipQcStore
} from './clipQcStore'

const DURATION_OPTIONS = ['4', '5', '6', '8', '10', '12', '15']

const documentsEqual = (a: MentionDocument, b: MentionDocument) =>
  JSON.stringify(a) === JSON.stringify(b)

type ClipTake = {
  id: string
  assetRevisionId: string
  durationSeconds?: number
}

/** Escape inside a committing field belongs to that field: commit-and-blur,
 *  never dismiss the dialog from under an edit. Bubble-phase stack listener
 *  honors the stopPropagation (same mechanism MentionEditor uses). */
function escapeBlurs(e: React.KeyboardEvent<HTMLElement>): void {
  if (e.key !== 'Escape') return
  e.stopPropagation()
  e.currentTarget.blur()
}

// Full-size popup editor for the selected clip: media viewer + takes on the
// left, every editable field on the right. Text fields hold local state seeded
// per clip (key={clip.id} at the call site) and commit on blur.

export function ClipEditorPanel({
  projectId,
  clip,
  applied,
  onClose
}: {
  projectId: string
  clip: StoryboardClip
  applied: boolean
  onClose: () => void
}) {
  const command = useStoryboardStore((s) => s.command)
  const videoFamilyId = useStoryboardStore((s) => s.videoFamilyId)
  const generateImages = useStoryboardStore((s) => s.generateImages)
  const [title, setTitle] = useState(clip.title)
  const [dialogue, setDialogue] = useState(clip.dialogue ?? '')
  const [monologue, setMonologue] = useState(clip.monologue ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmRegenerate, setConfirmRegenerate] = useState(false)

  // Coverage context (if a loaded scene card ledgers this clip). Cards are
  // fetched by the board's CoverageChips, so this is view-only derived state.
  const coverageCards = useCoverageStore((s) => s.cards)
  const openCoverageSheet = useCoverageStore((s) => s.openSheet)
  const coverage = useMemo(() => {
    const hit = coverageRowForClip(coverageCards, clip.id)
    if (!hit) return null
    const row = hit.card.ledger.find((r) => r.id === hit.rowId)
    if (!row) return null
    const setup = row.setupId ? hit.card.setups.find((s) => s.id === row.setupId) : undefined
    return { sceneId: hit.sceneId, row, setup, state: ledgerStampState(row, clip, setup) }
  }, [coverageCards, clip])
  const coverageStamped =
    coverage?.state === 'stamped' || coverage?.state === 'drifted'
  const [pickerOpen, setPickerOpen] = useState(false)
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false)
  const [refPickerOpen, setRefPickerOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [imageActionError, setImageActionError] = useState<string | null>(null)
  const [uploadingTake, setUploadingTake] = useState(false)
  const [takeActionError, setTakeActionError] = useState<string | null>(null)
  const [takeUploadNote, setTakeUploadNote] = useState<string | null>(null)
  const [entities, setEntities] = useState<EntityWithViews[]>([])
  const panelRef = useOverlay({ onDismiss: onClose })

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listEntities({ projectId, type: 'location' }),
      ipc.listEntities({ projectId, type: 'prop' })
    ]).then(([chars, locs, propEntities]) => {
      if (!cancelled) setEntities([...chars.entities, ...locs.entities, ...propEntities.entities])
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  const mentionOptions: MentionOption[] = entities.flatMap((e) => [
    { entityType: e.entity.type, entityId: e.entity.id, entityName: e.entity.name },
    ...e.views.map((v) => ({
      entityType: e.entity.type,
      entityId: e.entity.id,
      entityName: e.entity.name,
      viewId: v.id,
      viewLabel: v.label
    }))
  ])

  const [enhancing, setEnhancing] = useState(false)
  const [enhanceError, setEnhanceError] = useState<string | null>(null)
  const [enhanceWarning, setEnhanceWarning] = useState<string | null>(null)
  /**
   * The prompt as it was before the last enhance, so one click undoes it. Held in
   * the store rather than local state: this panel is keyed on clip id, so a local
   * value is wiped by clicking another clip and coming back.
   */
  const enhanceUndo = useStoryboardStore((s) => s.enhanceUndo[clip.id])
  const setEnhanceUndo = useStoryboardStore((s) => s.setEnhanceUndo)
  const clearEnhanceUndo = useStoryboardStore((s) => s.clearEnhanceUndo)
  // Only offer Revert while the prompt is still the enhance's output — once the
  // user edits it, reverting would silently discard the NEW text instead.
  const canRevert =
    enhanceUndo !== undefined && documentsEqual(clip.videoPromptDocument, enhanceUndo.after)

  const patch = (p: {
    title?: string
    videoPromptDocument?: MentionDocument
    imagePromptDocument?: MentionDocument
    imageRole?: 'first-frame' | 'reference'
    dialogue?: string | null
    monologue?: string | null
    durationSeconds?: number | null
    entityTags?: StoryboardEntityTag[]
    imageAssetRevisionId?: string | null
    // Returns the promise so an editor's commit can await the real write —
    // "flushed" has to mean persisted, not merely dispatched.
  }) => command({ type: 'clip.update', clipId: clip.id, patch: p })

  // Title, dialogue, and monologue are plain local state committed on blur, so they go stale
  // on generate exactly like the prompt did. Refs keep the flusher reading the
  // latest values without re-registering on every keystroke.
  const titleRef = useRef(title)
  titleRef.current = title
  const dialogueRef = useRef(dialogue)
  dialogueRef.current = dialogue
  const monologueRef = useRef(monologue)
  monologueRef.current = monologue
  const clipRef = useRef(clip)
  clipRef.current = clip
  useEffect(
    () =>
      registerPendingEdit(async () => {
        let wrote = false
        const current = clipRef.current
        if (titleRef.current !== current.title) {
          await patch({ title: titleRef.current })
          wrote = true
        }
        const trimmed = dialogueRef.current.trim()
        if ((trimmed || null) !== (current.dialogue ?? null)) {
          await patch({ dialogue: trimmed ? dialogueRef.current : null })
          wrote = true
        }
        const trimmedMonologue = monologueRef.current.trim()
        if ((trimmedMonologue || null) !== (current.monologue ?? null)) {
          await patch({ monologue: trimmedMonologue ? monologueRef.current : null })
          wrote = true
        }
        return wrote
      }, clip.id),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clip.id]
  )

  /**
   * Rewrite the rough note into a shot description in the target model's idiom.
   * Mentions are nodes, so they are flattened to `@Name` on the way out and
   * matched back on the way in — a dropped mention would silently remove that
   * entity's reference image from the generation.
   */
  const enhance = async () => {
    setEnhancing(true)
    setEnhanceError(null)
    setEnhanceWarning(null)
    try {
      // Persist whatever is still sitting in the editor first, then read the
      // clip back from the store. Reading the render-closure `clip` enhanced the
      // text the user had just deleted and then wrote the result over their
      // typing — the rewrite has to be of what they can see.
      await flushPendingEdits()
      const fresh =
        useStoryboardStore
          .getState()
          .draft?.acts.flatMap((a) => a.scenes)
          .flatMap((s) => s.clips)
          .find((c) => c.id === clip.id) ?? clip
      const previous = fresh.videoPromptDocument
      const nameById = new Map(entities.map((e) => [e.entity.id, e.entity.name]))
      const text = toMentionText(previous, (m) => nameById.get(m.entityId))
      if (!text.trim()) {
        setEnhanceError('Write something to enhance first')
        return
      }
      const { text: enhanced } = await ipc.enhanceVideoPrompt({
        projectId,
        text,
        // The model that will actually render this clip: toolbar pick first,
        // else the project default (resolved in main).
        ...(videoFamilyId ? { videoFamilyId } : {})
      })
      const document = fromMentionText(enhanced, mentionOptions, previous)
      if (documentsEqual(document, previous)) return
      // A mention is a node that attaches a reference image; a model that drops
      // one silently removes that image from the generation. Never silent.
      const before = previous.nodes.filter((n) => n.type === 'mention').length
      const after = document.nodes.filter((n) => n.type === 'mention').length
      if (after < before) {
        setEnhanceWarning(
          `Enhance dropped ${before - after} @mention (its reference image no longer attaches) — Revert, or re-add it.`
        )
      }
      setEnhanceUndo(clip.id, { before: previous, after: document })
      await patch({ videoPromptDocument: document })
    } catch (err) {
      setEnhanceError((err as Error).message)
    } finally {
      setEnhancing(false)
    }
  }

  /**
   * Extra reference images for THIS clip's video generation.
   *
   * Explicit `general` bindings on the clip's live slot. They exist because the
   * inferred routes cannot express "send every angle of this place": an @mention
   * carries exactly one view, and a LOCATION's view is deliberately dropped once
   * the clip has its own still (the still IS the place, in-style). Bindings are
   * immune to that filter — the user asked for these by name, so they travel.
   *
   * Slot-scoped, so they need an applied board; the storyboard image binding and
   * any frame roles are excluded, since those have their own controls above.
   */
  // Select the snapshot itself and derive: a selector that builds a new array on
  // every call has no stable identity for useSyncExternalStore to compare.
  const snapshot = useProjectStore((s) => s.snapshot)
  const liveSlot = clip.appliedSlotId
    ? snapshot?.clipSlots.find((slot) => slot.id === clip.appliedSlotId)
    : undefined
  const extraReferences = useMemo(
    () =>
      liveSlot
        ? (snapshot?.referenceBindings ?? []).filter(
            (b) =>
              b.ownerId === liveSlot.id &&
              b.role === 'general' &&
              b.assetRevisionId !== clip.imageAssetRevisionId
          )
        : [],
    [snapshot, liveSlot, clip.imageAssetRevisionId]
  )
  const attachedRevisionIds = useMemo(
    () => new Set(extraReferences.map((b) => b.assetRevisionId)),
    [extraReferences]
  )

  const addExtraReferences = async (revisionIds: string[]) => {
    if (!liveSlot) return
    const execute = useProjectStore.getState().execute
    // One binding per image, each its own undo pair — the picker adds several at
    // once, and a partial failure must not leave the rest unattached silently.
    for (const assetRevisionId of revisionIds) {
      if (attachedRevisionIds.has(assetRevisionId)) continue
      await execute(
        cmd.addReference({
          ownerType: 'clip',
          ownerId: liveSlot.id,
          role: 'general',
          assetRevisionId
        })
      )
      const err = useProjectStore.getState().error
      if (err) throw new Error(err)
    }
  }

  const removeExtraReference = async (binding: ReferenceBinding) => {
    await useProjectStore.getState().execute(cmd.removeReference(binding))
  }

  /**
   * "It's perfect except…" (the Gen Space clapperboard, folded in): bind the
   * clip's CURRENT video as the source for a video-to-video edit. The normal
   * per-clip Generate then routes to a v2v-capable endpoint
   * (videoRequests.ts reads the source-video binding). Click again to detach.
   */
  const currentVideoRevisionId =
    liveSlot?.activeVideoTakeId && liveSlot.activeAssetRevisionId
      ? liveSlot.activeAssetRevisionId
      : null
  const sourceVideoBinding = liveSlot
    ? (snapshot?.referenceBindings ?? []).find(
        (b) => b.ownerType === 'clip' && b.ownerId === liveSlot.id && b.role === 'source-video'
      )
    : undefined
  const sourceVideoAttached = Boolean(
    sourceVideoBinding &&
      currentVideoRevisionId &&
      sourceVideoBinding.assetRevisionId === currentVideoRevisionId
  )
  const toggleEditCurrentVideo = async () => {
    if (!liveSlot || !currentVideoRevisionId) return
    const execute = useProjectStore.getState().execute
    if (sourceVideoBinding) {
      // Detach — and when the binding points at an OLD take, replacing it with
      // the current one is the intent, so fall through to attach.
      await execute(cmd.removeReference(sourceVideoBinding))
      if (sourceVideoAttached) return
    }
    await execute(
      cmd.addReference({
        ownerType: 'clip',
        ownerId: liveSlot.id,
        role: 'source-video',
        assetRevisionId: currentVideoRevisionId
      })
    )
  }

  const uploadImage = async () => {
    setImporting(true)
    setImageActionError(null)
    try {
      const { results } = await ipc.importMediaDialog({ projectId })
      const okIds = results.filter((r) => r.ok && r.assetId).map((r) => r.assetId as string)
      const firstError = results.find((r) => !r.ok)?.error
      if (firstError) setImageActionError(firstError.message)
      if (okIds.length === 0) return // cancelled or nothing usable
      const { assets } = await ipc.listAssets({ projectId })
      const image = okIds
        .map((id) => assets.find((a) => a.asset.id === id))
        .find((a) => a && a.asset.kind === 'image' && a.activeRevision)
      if (!image?.activeRevision) {
        setImageActionError('Imported into Media, but the storyboard image needs an image file.')
        return
      }
      patch({ imageAssetRevisionId: image.activeRevision.id })
    } catch (err) {
      setImageActionError((err as Error).message)
    } finally {
      setImporting(false)
    }
  }

  /** Upload the user's own footage as this clip's new ACTIVE take. Import
   *  goes through the normal Media ingest; the take attach mirrors queue
   *  landing (main-process). No generation event fires for uploads, so an
   *  editor open on a bound timeline picks the new take up on its next
   *  assemble/sync (SyncChip flags the staleness) rather than live-swapping. */
  const uploadVideoTake = async () => {
    if (!liveSlot) return
    setUploadingTake(true)
    setTakeActionError(null)
    setTakeUploadNote(null)
    try {
      const result = await ipc.uploadClipVideoTake({ projectId, clipSlotId: liveSlot.id })
      if (!result.imported) return // user cancelled the picker
      await useProjectStore.getState().refresh()
      invalidateProjectData(projectId)
      setTakeUploadNote(
        result.durationSeconds !== undefined
          ? `Uploaded — now the active take (${result.durationSeconds.toFixed(1)}s).`
          : 'Uploaded — now the active take.'
      )
    } catch (err) {
      setTakeActionError((err as Error).message)
    } finally {
      setUploadingTake(false)
    }
  }

  const removeTag = (tag: StoryboardEntityTag) =>
    patch({
      entityTags: clip.entityTags.filter(
        (t) => !(t.name === tag.name && t.entityType === tag.entityType)
      )
    })

  const addTag = (entity: EntityWithViews) => {
    setPickerOpen(false)
    const already = clip.entityTags.some((t) => t.entityId === entity.entity.id)
    if (already) return
    patch({
      entityTags: [
        ...clip.entityTags,
        { name: entity.entity.name, entityType: entity.entity.type, entityId: entity.entity.id }
      ]
    })
  }

  const imageActive = clip.imageStatus === 'queued' || clip.imageStatus === 'generating'

  // ----- media pane -----
  const hasVideo = Boolean(currentVideoRevisionId)
  const hasImage = Boolean(clip.imageAssetRevisionId)
  const [paneChoice, setPaneChoice] = useState<'video' | 'image' | null>(null)
  // The choice can go stale under it (video removed, image cleared) — fall back.
  const pane: 'video' | 'image' =
    paneChoice === 'video' && hasVideo
      ? 'video'
      : paneChoice === 'image' && hasImage
        ? 'image'
        : hasVideo
          ? 'video'
          : 'image'

  // All takes for the slot, so switching/reviewing needs no trip to the editor.
  // currentVideoRevisionId in the deps re-fetches when a fresh take lands (the
  // projectStore landing refresh keeps that live).
  const [takes, setTakes] = useState<ClipTake[] | null>(null)
  const liveSlotId = liveSlot?.id
  useEffect(() => {
    if (!liveSlotId) {
      setTakes(null)
      return
    }
    let cancelled = false
    void ipc
      .listClipTakes({ projectId, clipSlotId: liveSlotId })
      .then(({ takes: rows }) => {
        if (!cancelled) setTakes(rows)
      })
      .catch(() => {
        if (!cancelled) setTakes([])
      })
    return () => {
      cancelled = true
    }
  }, [projectId, liveSlotId, currentVideoRevisionId])

  // Identity-QC scores per take, keyed off the same slot; the service pushes
  // an identityQcEvent per scored take, so a fetch on every matching event
  // keeps the strip live while a scoring pass runs.
  const [identityScores, setIdentityScores] = useState<TakeIdentityScore[]>([])
  const [scoringTakes, setScoringTakes] = useState(false)
  useEffect(() => {
    if (!liveSlotId) {
      setIdentityScores([])
      return
    }
    let cancelled = false
    const fetchScores = () =>
      void ipc
        .listTakeIdentityScores({ projectId, clipSlotId: liveSlotId })
        .then(({ scores }) => {
          if (!cancelled) setIdentityScores(scores)
        })
        .catch(() => {
          if (!cancelled) setIdentityScores([])
        })
    fetchScores()
    const unsubscribe = window.falmm.onIdentityQcEvent((event) => {
      if (event.clipSlotId !== liveSlotId) return
      setScoringTakes(false)
      fetchScores()
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [projectId, liveSlotId, currentVideoRevisionId])

  const qcResults = useClipQcStore((s) => s.resultsByProject[projectId] ?? EMPTY_CLIP_QC_RESULTS)
  const qcEvents = useClipQcStore((s) => s.eventsByProject[projectId] ?? EMPTY_CLIP_QC_EVENTS)
  const qcPreferences = useClipQcStore((s) => s.prefsByProject[projectId])
  const qcError = useClipQcStore((s) => s.error)
  const [runningQc, setRunningQc] = useState(false)
  useEffect(() => {
    const qc = useClipQcStore.getState()
    qc.init(projectId)
    const unsubscribe = qc.subscribe()
    void qc.fetchResults()
    void qc.fetchPreferences().catch(() => { /* Event maxAttempts remains authoritative. */ })
    return unsubscribe
  }, [projectId, liveSlotId, currentVideoRevisionId, clip.imageAssetRevisionId])

  const qcBusy = runningQc || [
    ...clipQcForSlot(qcResults, liveSlotId),
    ...clipQcForStoryboardClip(qcResults, clip.id),
    ...clipQcForSetup(qcResults, coverage?.setup?.id)
  ].some((row) => row.status === 'judging' || row.status === 'regenerating')
  const runQc = async () => {
    setRunningQc(true)
    setTakeActionError(null)
    try {
      await ipc.runClipQc({ projectId, clipIds: [clip.id], targets: ['still', 'video'], force: true })
      if (useClipQcStore.getState().projectId === projectId) await useClipQcStore.getState().fetchResults()
    } catch (error) {
      setTakeActionError((error as Error).message)
    } finally {
      setRunningQc(false)
    }
  }

  const entityNameById = useMemo(
    () => new Map(entities.map((e) => [e.entity.id, e.entity.name])),
    [entities]
  )

  const scoreTakes = async () => {
    if (!liveSlot) return
    setTakeActionError(null)
    setScoringTakes(true)
    try {
      const { queuedTakeIds } = await ipc.scoreClipTakes({
        projectId,
        clipSlotId: liveSlot.id,
        rescore: true
      })
      if (queuedTakeIds.length === 0) setScoringTakes(false)
    } catch (err) {
      setScoringTakes(false)
      setTakeActionError((err as Error).message)
    }
  }

  const switchTake = async (assetRevisionId: string) => {
    if (!liveSlot || assetRevisionId === liveSlot.activeAssetRevisionId) return
    setTakeActionError(null)
    await useProjectStore
      .getState()
      .execute(
        cmd.setSlotActiveRevision(liveSlot.id, assetRevisionId, liveSlot.activeAssetRevisionId)
      )
    const err = useProjectStore.getState().error
    if (err) setTakeActionError(err)
  }

  const download = async (
    revisionId: string,
    suggestedName: string,
    setError: (message: string | null) => void
  ) => {
    setError(null)
    try {
      await ipc.exportRevisionDialog({ projectId, revisionId, suggestedName })
    } catch (err) {
      setError((err as Error).message)
    }
  }

  // NEW = current media differs from the last one the user confirmed.
  const imageNew =
    clip.imageAssetRevisionId != null &&
    clip.imageAssetRevisionId !== clip.confirmedImageRevisionId
  const videoNew =
    liveSlot?.activeVideoTakeId != null &&
    liveSlot.activeVideoTakeId !== liveSlot.confirmedVideoTakeId
  const [confirming, setConfirming] = useState(false)
  const [editImageOpen, setEditImageOpen] = useState(false)
  const confirmMedia = async (media: 'image' | 'video') => {
    setConfirming(true)
    try {
      await ipc.confirmStoryboardClipMedia({ projectId, clipId: clip.id, media })
      await useStoryboardStore.getState().refresh()
      if (media === 'video') await useProjectStore.getState().refresh()
    } catch (err) {
      if (media === 'video') setTakeActionError((err as Error).message)
      else setImageActionError((err as Error).message)
    } finally {
      setConfirming(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(e) => scrimMouseDown(e, true, onClose)}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Clip — ${clip.title || 'Untitled'}`}
        tabIndex={-1}
        className="glass-panel-raised flex h-[85vh] w-[min(75rem,94vw)] overflow-hidden rounded-xl"
      >
        {/* ----- left: media viewer ----- */}
        <div className="flex min-w-0 flex-1 flex-col bg-black/40">
          <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.06] px-4 py-2.5">
            <h3 className="min-w-0 truncate text-sm font-medium text-neutral-200">
              {clip.title || 'Untitled clip'}
            </h3>
            {coverage?.setup && (
              <button
                type="button"
                title="This clip is covered by a scene card — open it"
                onClick={() => {
                  openCoverageSheet(coverage.sceneId)
                  onClose()
                }}
                className="flex min-w-0 shrink items-center gap-1.5 truncate rounded border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] text-purple-200 transition-colors hover:bg-accent/20"
              >
                <Clapperboard size={11} className="shrink-0" aria-hidden />
                <span className="truncate">
                  {coverage.setup.code} · {coverage.setup.name}
                  {Object.keys(coverage.row.blocking).length > 0 &&
                    ` · ${formatBlocking(coverage.row.blocking)}`}
                </span>
                {coverage.state === 'drifted' && (
                  <span className="shrink-0 text-amber-300">off-setup</span>
                )}
              </button>
            )}
            {hasVideo && hasImage && (
              <div className="ml-2 flex overflow-hidden rounded-md border border-white/[0.08]">
                {(['video', 'image'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPaneChoice(p)}
                    className={clsx(
                      'px-2.5 py-1 text-[11px] capitalize transition-colors',
                      pane === p
                        ? 'bg-white/[0.12] text-white'
                        : 'text-neutral-400 hover:bg-white/[0.06]'
                    )}
                  >
                    {p}
                  </button>
                ))}
              </div>
            )}
            <span className="ml-auto" />
            {((pane === 'video' && videoNew) || (pane === 'image' && imageNew)) && (
              <button
                type="button"
                disabled={confirming}
                onClick={() => void confirmMedia(pane)}
                title={`Mark this ${pane === 'video' ? 'take' : 'image'} as reviewed — clears the NEW badge`}
                className="flex items-center gap-1 rounded-md bg-amber-500/90 px-2 py-1 text-[11px] font-medium text-black transition-colors hover:bg-amber-400 disabled:opacity-50"
              >
                Confirm {pane === 'video' ? 'take' : 'image'}
              </button>
            )}
            <button
              type="button"
              aria-label="Close clip editor"
              onClick={onClose}
              className="rounded p-1 text-neutral-500 transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              <X size={16} aria-hidden />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 items-center justify-center p-4">
            {pane === 'video' && currentVideoRevisionId ? (
              <video
                key={currentVideoRevisionId}
                src={mediaUrl(projectId, currentVideoRevisionId)}
                controls
                className="max-h-full max-w-full rounded-md"
              />
            ) : hasImage && clip.imageAssetRevisionId ? (
              <img
                src={mediaUrl(projectId, clip.imageAssetRevisionId)}
                alt={clip.title}
                className="max-h-full max-w-full rounded-md object-contain"
              />
            ) : imageActive ? (
              <div className="flex items-center gap-2 text-sm text-neutral-400">
                <Loader2 size={15} className="animate-spin text-accent" aria-hidden />
                {clip.imageStatus}…
              </div>
            ) : (
              <p className="text-sm text-neutral-600">
                No media yet — generate or upload a storyboard image below.
              </p>
            )}
          </div>

          {/* takes strip: every video take of this slot, active = ring */}
          {liveSlot && takes !== null && takes.length > 0 && (
            <div className="shrink-0 border-t border-white/[0.06] px-4 py-2">
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                {takes.map((take) => {
                  const isActive = take.assetRevisionId === liveSlot.activeAssetRevisionId
                  const qcRow = clipQcForTake(qcResults, take.id)[0]
                  const qc = qcRow ? clipQcPresentation(qcRow, qcEvents[clipQcLineageKey(qcRow)], qcPreferences) : null
                  return (
                    <button
                      key={take.id}
                      type="button"
                      onClick={() => void switchTake(take.assetRevisionId)}
                      title={
                        isActive
                          ? 'Active take'
                          : `Make this the active take${take.durationSeconds !== undefined ? ` (${take.durationSeconds.toFixed(1)}s)` : ''}`
                      }
                      className={clsx(
                        'relative h-14 w-24 shrink-0 overflow-hidden rounded-md border transition-colors',
                        isActive
                          ? 'border-accent ring-1 ring-accent'
                          : 'border-white/[0.08] hover:border-white/30'
                      )}
                    >
                      <img
                        src={thumbUrl(projectId, take.assetRevisionId)}
                        alt=""
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                      {qc && (
                        <span
                          title={qc.title}
                          className={clsx(
                            'absolute top-0.5 right-1 inline-flex items-center gap-0.5 rounded bg-black/70 px-1 text-[9px]',
                            qc.tone,
                            qc.pulse && 'animate-pulse'
                          )}
                        >
                          {qc.spinning && <Loader2 size={9} className="animate-spin" aria-hidden />}
                          {qc.label}
                        </span>
                      )}
                      {isActive && videoNew && (
                        <span className="absolute left-0.5 top-0.5 rounded-full bg-amber-500/90 px-1 py-px text-[8px] uppercase tracking-wide text-black">
                          new
                        </span>
                      )}
                      {take.durationSeconds !== undefined && (
                        <span className="absolute bottom-0.5 right-1 rounded bg-black/70 px-1 text-[9px] text-neutral-300">
                          {take.durationSeconds.toFixed(1)}s
                        </span>
                      )}
                      {(() => {
                        const rows = identityScores.filter((s) => s.takeId === take.id)
                        if (rows.length === 0) return null
                        const scored = rows.filter(
                          (r) => r.status === 'scored' && r.score !== null
                        )
                        // The weakest mentioned character decides the tint: one
                        // drifting face is what the reviewer needs flagged.
                        const weakest =
                          scored.length > 0 ? Math.min(...scored.map((r) => r.score!)) : null
                        const detail = rows
                          .map(
                            (r) =>
                              `${entityNameById.get(r.entityId) ?? 'Unknown'}: ${
                                r.status === 'scored' && r.score !== null
                                  ? r.score.toFixed(2)
                                  : r.status.replaceAll('_', ' ')
                              }`
                          )
                          .join('\n')
                        return (
                          <span
                            title={`Identity match\n${detail}`}
                            className={clsx(
                              'absolute bottom-0.5 left-1 rounded bg-black/70 px-1 text-[9px]',
                              weakest === null
                                ? 'text-neutral-500'
                                : weakest >= COSINE_MATCH_THRESHOLD
                                  ? 'text-emerald-400'
                                  : 'text-red-400'
                            )}
                          >
                            {weakest !== null
                              ? weakest.toFixed(2)
                              : rows.every((r) => r.status === 'no_face_detected')
                                ? 'no face'
                                : '—'}
                          </span>
                        )
                      })()}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* actions for the visible pane */}
          <div className="shrink-0 border-t border-white/[0.06] px-4 py-3">
            {pane === 'video' && liveSlot ? (
              <>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={uploadingTake}
                    onClick={() => void uploadVideoTake()}
                    className={imageActionCls}
                  >
                    {uploadingTake ? (
                      <Loader2 size={12} className="animate-spin" aria-hidden />
                    ) : (
                      <Import size={12} aria-hidden />
                    )}
                    Upload video as take…
                  </button>
                  {takes !== null && takes.length > 0 && (
                    <button
                      type="button"
                      disabled={scoringTakes}
                      onClick={() => void scoreTakes()}
                      title="Score every take's faces against the mentioned characters' reference views"
                      className={imageActionCls}
                    >
                      {scoringTakes ? (
                        <Loader2 size={12} className="animate-spin" aria-hidden />
                      ) : (
                        <ScanFace size={12} aria-hidden />
                      )}
                      Score takes
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={qcBusy}
                    onClick={() => void runQc()}
                    title="Judge this clip's current still and video"
                    className={imageActionCls}
                  >
                    {qcBusy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <ShieldCheck size={12} aria-hidden />}
                    QC
                  </button>
                  {currentVideoRevisionId && (
                    <button
                      type="button"
                      onClick={() =>
                        void download(
                          currentVideoRevisionId,
                          `${clip.title || 'clip'} take`,
                          setTakeActionError
                        )
                      }
                      title="Save the active take to disk"
                      className={imageActionCls}
                    >
                      <Download size={12} aria-hidden /> Download
                    </button>
                  )}
                </div>
                {(takeActionError || qcError) && (
                  <p className="mt-1.5 text-[10px] text-red-400" role="alert">
                    {takeActionError || qcError}
                  </p>
                )}
                {takeUploadNote && (
                  <p className="mt-1.5 text-[10px] text-emerald-400" role="status">
                    {takeUploadNote}
                  </p>
                )}
                {!takeUploadNote && !takeActionError && (
                  <p className="mt-1.5 font-meta text-[10px] text-neutral-600">
                    Your own footage joins this clip’s takes and becomes the active video (it also
                    lands in Library → Media).
                  </p>
                )}
              </>
            ) : (
              <>
                {imageActive ? (
                  <div className="flex items-center gap-2 text-xs text-neutral-400">
                    <Loader2 size={13} className="animate-spin text-accent" aria-hidden />
                    {clip.imageStatus}…
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {/* Image actions stay live post-apply: main keeps the applied
                        slot's binding in sync with the swap. */}
                    <button
                      type="button"
                      onClick={() =>
                        coverageStamped
                          ? setConfirmRegenerate(true)
                          : void generateImages([clip.id])
                      }
                      className={imageActionCls}
                    >
                      {clip.imageAssetRevisionId || clip.imageStatus === 'failed' ? (
                        <>
                          <RefreshCw size={12} aria-hidden /> Regenerate
                        </>
                      ) : (
                        <>
                          <ImagePlus size={12} aria-hidden /> Generate
                        </>
                      )}
                    </button>
                    {clip.imageAssetRevisionId && (
                      <button
                        type="button"
                        onClick={() => setEditImageOpen(true)}
                        title="Send this image back through an image-edit model with an instruction"
                        className={imageActionCls}
                      >
                        <Wand2 size={12} aria-hidden /> Edit…
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setMediaPickerOpen(true)}
                      title="Pick an image from your Media library"
                      className={imageActionCls}
                    >
                      <FolderOpen size={12} aria-hidden /> From media
                    </button>
                    <button
                      type="button"
                      disabled={importing}
                      onClick={() => void uploadImage()}
                      title="Import an image from disk and use it"
                      className={imageActionCls}
                    >
                      {importing ? (
                        <Loader2 size={12} className="animate-spin" aria-hidden />
                      ) : (
                        <Import size={12} aria-hidden />
                      )}
                      Upload
                    </button>
                    {clip.imageAssetRevisionId && (
                      <button
                        type="button"
                        onClick={() =>
                          void download(
                            clip.imageAssetRevisionId as string,
                            clip.title || 'storyboard-image',
                            setImageActionError
                          )
                        }
                        title="Save the storyboard image to disk"
                        className={imageActionCls}
                      >
                        <Download size={12} aria-hidden /> Download
                      </button>
                    )}
                    {clip.imageAssetRevisionId && (
                      <button
                        type="button"
                        onClick={() => patch({ imageAssetRevisionId: null })}
                        title="Remove the storyboard image (stays in Media)"
                        className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-neutral-500 transition-colors hover:text-red-400 disabled:opacity-50"
                      >
                        <X size={11} aria-hidden /> Remove
                      </button>
                    )}
                  </div>
                )}
                {imageActionError && (
                  <p className="mt-2 rounded-md bg-red-950/50 px-2 py-1.5 text-[11px] leading-snug text-red-300">
                    {imageActionError}
                  </p>
                )}
                {clip.imageStatus === 'failed' && clip.imageError && (
                  <p className="mt-2 flex items-start gap-1.5 rounded-md bg-red-950/50 px-2 py-1.5 text-[11px] leading-snug text-red-300">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
                    {clip.imageError}
                  </p>
                )}
              </>
            )}
          </div>
        </div>

        {/* ----- right: fields ----- */}
        <div className="flex w-[26rem] shrink-0 flex-col gap-3 overflow-y-auto border-l border-white/[0.06] bg-surface/40 p-4">
          {applied && (
            <div className="rounded-md border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs text-neutral-400">
              Applied to the project — edits here update the applied clip live (regenerate its
              video to use them); adding or removing clips needs “Re-open draft”.
            </div>
          )}

          <Field label="Title">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => title !== clip.title && patch({ title })}
              onKeyDown={escapeBlurs}
              className={inputCls}
            />
          </Field>

          <Field
            label="Video prompt"
            action={
              <div className="flex items-center gap-1">
                {canRevert && enhanceUndo && (
                  <button
                    type="button"
                    onClick={() => {
                      void patch({ videoPromptDocument: enhanceUndo.before })
                      clearEnhanceUndo(clip.id)
                      setEnhanceWarning(null)
                    }}
                    className="rounded px-1.5 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
                  >
                    Revert
                  </button>
                )}
                <button
                  type="button"
                  disabled={enhancing}
                  title="Rewrite this prompt in the target video model's style, using its prompting guide"
                  onClick={() => void enhance()}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
                >
                  <Wand2 size={11} aria-hidden />
                  {enhancing ? 'Enhancing…' : 'Enhance'}
                </button>
              </div>
            }
          >
            <MentionEditor
              value={clip.videoPromptDocument}
              // Returns whether the write landed: `command` resolves false and
              // parks the message in the store's error state rather than
              // rejecting, so awaiting it proves nothing. False keeps the edit
              // pending in the editor for the next blur/flush to retry.
              onCommit={async (doc) => {
                if (documentsEqual(doc, clipRef.current.videoPromptDocument)) return true
                return await patch({ videoPromptDocument: doc })
              }}
              options={mentionOptions}
              placeholder="What happens in this clip — @ mentions characters, locations, and props…"
              ariaLabel="Video prompt"
              minRows={6}
              maxRows={16}
              ownerId={clip.id}
              autoCommitMs={600}
            />
            {enhanceError && (
              <p className="mt-1 text-xs text-red-400" role="alert">
                {enhanceError}
              </p>
            )}
            {enhanceWarning && (
              <p className="mt-1 text-xs text-amber-400" role="alert">
                {enhanceWarning}
              </p>
            )}
          </Field>

          <Field label="Dialogue">
            <textarea
              value={dialogue}
              onChange={(e) => setDialogue(e.target.value)}
              onBlur={() => {
                const trimmed = dialogue.trim()
                if ((trimmed || null) !== (clip.dialogue ?? null)) {
                  patch({ dialogue: trimmed ? dialogue : null })
                }
              }}
              onKeyDown={escapeBlurs}
              rows={6}
              placeholder={'MARA: We’re late.\nSAILOR: Then run.'}
              aria-label="Dialogue"
              className={clsx(inputCls, 'resize-y font-mono text-xs leading-relaxed')}
            />
            <p className="mt-1 font-meta text-[10px] text-neutral-600">
              Script metadata — not sent to the video model; for your script and future voice
              generation.
            </p>
          </Field>

          <Field label="Inner voice">
            <textarea
              value={monologue}
              onChange={(e) => setMonologue(e.target.value)}
              onBlur={() => {
                const trimmed = monologue.trim()
                if ((trimmed || null) !== (clip.monologue ?? null)) {
                  patch({ monologue: trimmed ? monologue : null })
                }
              }}
              onKeyDown={escapeBlurs}
              rows={6}
              placeholder={'MARA: I knew the harbor would remember me.'}
              aria-label="Inner voice"
              className={clsx(inputCls, 'resize-y font-mono text-xs leading-relaxed')}
            />
            <p className="mt-1 font-meta text-[10px] text-neutral-600">
              Spoken as the character&apos;s inner voice — becomes VO audio, never on-camera speech.
            </p>
            <GenerateInnerVoiceRow projectId={projectId} clip={clip} monologue={monologue} />
          </Field>

          <Field label="Image prompt">
            <MentionEditor
              value={clip.imagePromptDocument}
              onCommit={async (doc) => {
                if (documentsEqual(doc, clipRef.current.imagePromptDocument)) return true
                return await patch({ imagePromptDocument: doc })
              }}
              options={mentionOptions}
              placeholder="The still frame for this clip — @ mentions attach entity images…"
              ariaLabel="Image prompt"
              minRows={3}
              maxRows={10}
              ownerId={clip.id}
              autoCommitMs={600}
            />
          </Field>

          <Field label="Image role">
            <div className="flex overflow-hidden rounded-md border border-white/[0.08]">
              {(['first-frame', 'reference'] as const).map((role) => (
                <button
                  key={role}
                  type="button"
                  onClick={() => clip.imageRole !== role && patch({ imageRole: role })}
                  className={clsx(
                    'flex-1 px-2 py-1.5 text-xs transition-colors disabled:opacity-50',
                    clip.imageRole === role
                      ? 'bg-accent/80 text-white'
                      : 'text-neutral-400 hover:bg-white/[0.06]'
                  )}
                >
                  {role === 'first-frame' ? 'First frame' : 'Reference'}
                </button>
              ))}
            </div>
            <p className="mt-1 font-meta text-[10px] text-neutral-600">
              First frame: the video starts on this exact image. Reference: it only guides look
              and style.
            </p>
          </Field>

          <Field
            label="Extra video references"
            action={
              // Always present, disabled with the reason when it cannot act. An
              // absent button is indistinguishable from a missing feature.
              <button
                type="button"
                disabled={!liveSlot}
                title={
                  liveSlot
                    ? "Attach more images to this clip's video generation — every angle of a location, another character view, anything from Media"
                    : 'Apply the board first: references attach to the clip’s real slot'
                }
                onClick={() => setRefPickerOpen(true)}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <Plus size={11} aria-hidden /> Add
              </button>
            }
          >
            {!liveSlot ? (
              <p className="font-meta text-[10px] text-neutral-600">
                Apply the board first — references attach to the clip’s real slot. (Generating a
                video applies it for you.)
              </p>
            ) : extraReferences.length === 0 ? (
              <p className="font-meta text-[10px] text-neutral-600">
                None. The clip’s own still and its @mentions already travel; add more here when one
                clip needs them — every angle of a location for a montage, for instance.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {extraReferences.map((binding) => (
                  <div key={binding.id} className="group/ref relative">
                    <img
                      src={thumbUrl(projectId, binding.assetRevisionId)}
                      alt=""
                      draggable={false}
                      className="h-14 w-14 rounded-md border border-white/[0.08] object-cover"
                      loading="lazy"
                    />
                    <button
                      type="button"
                      aria-label="Remove this reference"
                      title="Remove this reference"
                      onClick={() => void removeExtraReference(binding)}
                      className="absolute -right-1 -top-1 rounded-full bg-black/80 p-0.5 text-neutral-400 opacity-0 transition-opacity hover:text-red-400 group-hover/ref:opacity-100"
                    >
                      <X size={10} aria-hidden />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </Field>

          <Field label="Video-to-video">
            {!liveSlot || !currentVideoRevisionId ? (
              <p className="font-meta text-[10px] text-neutral-600">
                Generate a video for this clip first — then attach it as the source and describe
                the change.
              </p>
            ) : (
              <>
                <button
                  type="button"
                  aria-pressed={sourceVideoAttached}
                  onClick={() => void toggleEditCurrentVideo()}
                  className={clsx(
                    'flex w-full items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors',
                    sourceVideoAttached
                      ? 'border-accent/60 bg-accent/20 text-purple-200'
                      : 'border-white/[0.08] text-neutral-400 hover:bg-white/[0.06] hover:text-neutral-200'
                  )}
                >
                  <Clapperboard size={12} aria-hidden />
                  {sourceVideoAttached ? 'Current video attached as source' : 'Edit current video…'}
                </button>
                {sourceVideoBinding && !sourceVideoAttached && (
                  <p className="mt-1 text-[10px] text-amber-400" role="alert">
                    An older take is attached as the v2v source — the next Generate edits THAT
                    video. Click above to re-attach the current one, or{' '}
                    <button
                      type="button"
                      onClick={() =>
                        void useProjectStore
                          .getState()
                          .execute(cmd.removeReference(sourceVideoBinding))
                      }
                      className="underline underline-offset-2 hover:text-amber-200"
                    >
                      detach it
                    </button>
                    .
                  </p>
                )}
                <p className="mt-1 font-meta text-[10px] text-neutral-600">
                  {sourceVideoAttached
                    ? '“It’s perfect except…” — Generate now edits this video instead of starting over. Describe only the change in the Video prompt; the old video stays as a take.'
                    : 'Attach the clip’s current video as the source, then Generate runs a video-to-video edit instead of a fresh render.'}
                </p>
              </>
            )}
          </Field>

          <Field label="Duration">
            <select
              value={clip.durationSeconds != null ? String(clip.durationSeconds) : ''}
              onChange={(e) =>
                patch({ durationSeconds: e.target.value === '' ? null : Number(e.target.value) })
              }
              className={clsx(inputCls, '[&>option]:bg-neutral-900')}
            >
              <option value="">Inherit</option>
              {DURATION_OPTIONS.map((d) => (
                <option key={d} value={d}>
                  {d}s
                </option>
              ))}
            </select>
          </Field>

          {liveSlot && (
            <Field label="Model">
              <EffectiveModelChip target={{ kind: 'slot', slotId: liveSlot.id }} />
              <p className="mt-1 font-meta text-[10px] text-neutral-600">
                Closest level wins: clip over scene over act over project. Open it to see and
                change every level.
              </p>
            </Field>
          )}

          <Field label="Characters & locations">
            <div className="flex flex-wrap items-center gap-1">
              {clip.entityTags.map((tag) => (
                <span
                  key={`${tag.entityType}:${tag.name}`}
                  className={clsx(
                    'group/tag flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px]',
                    tag.entityId
                      ? 'border-white/[0.12] text-neutral-300'
                      : 'border-yellow-700/50 text-yellow-500/80'
                  )}
                  title={tag.entityId ? undefined : 'No matching entity in the library'}
                >
                  {tag.name}
                  {!tag.entityId && ' (no match)'}
                  <button
                    type="button"
                    aria-label={`Remove ${tag.name}`}
                    onClick={() => removeTag(tag)}
                    className="rounded-full text-neutral-500 transition-colors hover:text-red-400"
                  >
                    <X size={9} aria-hidden />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className="flex items-center gap-0.5 rounded-full border border-dashed border-white/[0.15] px-2 py-0.5 text-[10px] text-neutral-400 transition-colors hover:border-white/30 hover:text-neutral-200"
              >
                <Plus size={9} aria-hidden /> Add
              </button>
            </div>
            <p className="mt-1 font-meta text-[10px] text-neutral-600">
              References feed image generation and become @mentions on apply, attaching each
              entity’s view image.
            </p>
          </Field>

          {!applied && (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="mt-auto flex items-center gap-1.5 self-start rounded-md px-2 py-1.5 text-xs text-neutral-500 transition-colors hover:text-red-400"
            >
              <Trash2 size={12} aria-hidden /> Delete clip
            </button>
          )}
        </div>
      </div>

      {mediaPickerOpen && (
        <MediaPicker
          projectId={projectId}
          kinds={['image']}
          title="Pick a storyboard image"
          onPick={(revisionId) => {
            setMediaPickerOpen(false)
            patch({ imageAssetRevisionId: revisionId })
          }}
          onClose={() => setMediaPickerOpen(false)}
        />
      )}

      {refPickerOpen && (
        <ReferencePicker
          projectId={projectId}
          attachedRevisionIds={attachedRevisionIds}
          onAdd={addExtraReferences}
          onClose={() => setRefPickerOpen(false)}
        />
      )}

      {pickerOpen && (
        <EntityTagPicker
          projectId={projectId}
          taggedEntityIds={new Set(clip.entityTags.flatMap((t) => (t.entityId ? [t.entityId] : [])))}
          onPick={addTag}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {editImageOpen && (
        <EditImageDialog
          projectId={projectId}
          clip={clip}
          onClose={() => setEditImageOpen(false)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title="Delete clip?"
          body={`"${clip.title || 'Untitled clip'}" will be removed from the storyboard draft.`}
          confirmLabel="Delete"
          danger
          onConfirm={() => {
            setConfirmDelete(false)
            onClose()
            void command({ type: 'clip.remove', clipId: clip.id })
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
      {confirmRegenerate && (
        <ConfirmDialog
          title="Take this clip off its setup?"
          body={`This clip is covered by setup ${coverage?.setup?.code ?? ''} — its image IS that setup's approved still, which is what keeps the scene's geometry consistent. Regenerating replaces it with a one-off composition; the scene card will flag the clip as off-setup and you can re-stamp any time.`}
          confirmLabel="Regenerate anyway"
          danger
          onConfirm={() => {
            setConfirmRegenerate(false)
            void generateImages([clip.id])
          }}
          onCancel={() => setConfirmRegenerate(false)}
        />
      )}
    </div>
  )
}

function EntityTagPicker({
  projectId,
  taggedEntityIds,
  onPick,
  onClose
}: {
  projectId: string
  taggedEntityIds: ReadonlySet<string>
  onPick: (entity: EntityWithViews) => void
  onClose: () => void
}) {
  const [entities, setEntities] = useState<EntityWithViews[] | null>(null)
  // Joins the shared escape stack so Escape closes THIS picker, not the clip
  // popup underneath it.
  const panelRef = useOverlay({ onDismiss: onClose })

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listEntities({ projectId, type: 'location' }),
      ipc.listEntities({ projectId, type: 'prop' })
    ]).then(([chars, locs, propEntities]) => {
      if (!cancelled) setEntities([...chars.entities, ...locs.entities, ...propEntities.entities])
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  const available = (entities ?? []).filter((e) => !taggedEntityIds.has(e.entity.id))

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => scrimMouseDown(e, true, onClose)}
    >
      <div ref={panelRef} tabIndex={-1} className="glass-panel-raised max-h-[70vh] w-[30rem] overflow-auto p-5">
        <h3 className="mb-3 text-base font-medium">Add character, location, or prop</h3>
        {entities === null ? (
          <p className="py-10 text-center text-sm text-neutral-500">Loading…</p>
        ) : available.length === 0 ? (
          <p className="py-10 text-center text-sm text-neutral-500">
            {entities.length === 0
              ? 'No characters, locations, or props in the library yet — create them on the Project tab.'
              : 'Everything in the library is already attached to this clip.'}
          </p>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            {available.map((e) => {
              const defaultView = e.views.find((v) => v.id === e.entity.defaultViewId)
              return (
                <button
                  key={e.entity.id}
                  type="button"
                  onClick={() => onPick(e)}
                  title={e.entity.description || e.entity.name}
                  className="overflow-hidden rounded-md border border-white/[0.08] text-left transition-colors hover:border-accent/60"
                >
                  <div className="flex aspect-square items-center justify-center bg-black/40">
                    {defaultView?.activeRevisionId ? (
                      <img
                        src={thumbUrl(projectId, defaultView.activeRevisionId)}
                        alt=""
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <span className="text-[10px] text-neutral-600">no image</span>
                    )}
                  </div>
                  <div className="px-2 py-1.5">
                    <p className="truncate text-xs text-neutral-200">{e.entity.name}</p>
                    <p className="text-[9px] uppercase tracking-wide text-neutral-500">
                      {e.entity.type}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

const imageActionCls =
  'flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50'

const inputCls =
  'w-full rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50'

function Field({
  label,
  action,
  children
}: {
  label: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <p className="font-meta text-[10px] uppercase tracking-wide text-neutral-500">{label}</p>
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
    </div>
  )
}

/**
 * One-clip inner-voice generation, riding the same monologueStore engine the
 * act panel uses — placement survives closing this popup. The speech model and
 * narrator fallback are the act panel's remembered picks; until a first run
 * sets them, the button points there instead of guessing a model.
 */
function GenerateInnerVoiceRow({
  projectId,
  clip,
  monologue
}: {
  projectId: string
  clip: StoryboardClip
  monologue: string
}) {
  const status = useMonologueStore((s) =>
    s.projectId === projectId ? s.status[clip.id] : undefined
  )
  const start = useMonologueStore((s) => s.start)
  const [error, setError] = useState<string | null>(null)
  const familyId = getProjectPref('monologueFamily', projectId)
  const fallback = getProjectPref('monologueFallback', projectId) ?? ''
  const busy =
    status?.phase === 'submitting' || status?.phase === 'generating' || status?.phase === 'placing'
  if (!monologue.trim() || !clip.appliedSlotId) return null

  const generate = async () => {
    if (!familyId) return
    setError(null)
    try {
      await start({
        projectId,
        clipIds: [clip.id],
        familyId,
        ...(fallback.startsWith('voice:') ? { fallbackVoiceId: fallback.slice(6) } : {}),
        ...(fallback.startsWith('preset:') ? { fallbackPresetVoice: fallback.slice(7) } : {})
      })
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <div className="mt-1.5 flex items-baseline gap-2">
      <button
        type="button"
        disabled={!familyId || busy}
        title={
          familyId
            ? 'Speak this clip’s inner voice and place it on the Film timeline'
            : 'Open the act’s Inner voice panel once to choose a speech model'
        }
        onClick={() => void generate()}
        className={imageActionCls}
      >
        {busy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
        Generate VO
      </button>
      {(status?.detail || error) && (
        <span
          className={clsx(
            'min-w-0 flex-1 truncate font-meta text-[10px]',
            status?.phase === 'placed'
              ? 'text-emerald-400/90'
              : status?.phase === 'failed' || error
                ? 'text-red-400/90'
                : 'text-neutral-500'
          )}
        >
          {error ?? status?.detail}
        </span>
      )}
    </div>
  )
}
