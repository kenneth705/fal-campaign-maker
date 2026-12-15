import { SceneQualityButton } from './SceneQualityButton'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AudioLines,
  ChevronDown,
  ChevronRight,
  Film,
  ImagePlus,
  MessageSquareText,
  Mic,
  PackageOpen,
  Play,
  Plus
} from 'lucide-react'
import {
  MAX_STORY_CHARS,
  type StoryboardClip,
  type StoryboardDraft
} from '@shared/domain/storyboard'
import type { ClipQcPreferences } from '@shared/domain/clip-qc'
import type { DialoguePerformance } from '@shared/domain/dialogue-performance'
import { planInsertAt, planReorder } from '@shared/util/reorder'
import { ipc } from '../../lib/ipc'
import { flushPendingEdits } from '../../lib/pendingEdits'
import { ConfirmDialog } from '../../ui/Dialog'
import { Button, Field, Popover, Select, toast } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { recordBatch } from '../activity/activityStore'
import { isJobActive, useQueueStore } from '../generation/queueStore'
import { useAppStore } from '../../app/store'
import { syncStoryboardToFilm } from '../assembly/assembleToEditorV2'
import { runAutoVoiceoverAfterSync } from '../assembly/autoVoiceoverRunner'
import { SyncChip, type SyncActScope } from '../assembly/SyncChip'
import { setActiveDocumentId } from '../editor/activeDocument'
import { EffectiveModelChip } from '../models/EffectiveModelChip'
import { ContextMenu, ContextMenuItem } from '../../ui/kit'
import { useStoryboardStore } from './storyboardStore'
import { useCoverageStore } from './coverageStore'
import { useClipQcStore } from './clipQcStore'
import { CoverageChip } from './CoverageChip'
import { SceneCardSheet } from './SceneCardSheet'
import { StoryboardClipCard, isClipDrag } from './StoryboardClipCard'
import { EditImageDialog } from './EditImageDialog'
import { TransitionDialog } from './TransitionDialog'
import { NarrationPanel } from './NarrationPanel'
import { MonologuePanel } from './MonologuePanel'
import { ActPreviewOverlay } from './ActPreviewOverlay'
import { GenerateMenu } from './GenerateMenu'
import { FilmPanel } from './FilmPanel'
import { LayerPanel, useLayerMentionOptions } from '../project/LayerPanel'
import { buildVideoRequestsForSlots, findPromptDrift } from './videoRequests'

// The draft board: act sections → scene panels → clip grids, with the apply /
// generate toolbars. Post-apply, cards map to real slots via appliedSlotId and
// video generation reuses the Gen Space request path (videoRequests.ts).

export function BoardView({ projectId, draft }: { projectId: string; draft: StoryboardDraft }) {
  const select = useStoryboardStore((s) => s.select)
  const selectedClipId = useStoryboardStore((s) => s.selectedClipId)
  const generateImages = useStoryboardStore((s) => s.generateImages)
  const discard = useStoryboardStore((s) => s.discard)
  const revise = useStoryboardStore((s) => s.revise)
  const snapshot = useProjectStore((s) => s.snapshot)
  const jobs = useQueueStore((s) => s.jobs)
  const jobForOwner = useQueueStore((s) => s.jobForOwner)
  void jobs // re-render on job updates

  const [confirm, setConfirm] = useState<'new' | null>(null)
  const [reviseOpen, setReviseOpen] = useState(false)
  const [reviseActId, setReviseActId] = useState<string | undefined>()
  const [filmOpen, setFilmOpen] = useState(false)
  /** Applied act/scene ids whose inline direction layer is expanded. */
  const [openLayers, setOpenLayers] = useState<ReadonlySet<string>>(new Set())
  const [videoBusy, setVideoBusy] = useState(false)
  const [assembleBusy, setAssembleBusy] = useState(false)
  /** Act the voiceover dialog is open for (live project act id, not the draft's). */
  const [voiceover, setVoiceover] = useState<{ actId: string; actName: string } | null>(null)
  /** DRAFT act id the Preview Act overlay is open for. */
  const [previewAct, setPreviewAct] = useState<string | null>(null)
  /** DRAFT act id the Inner voice panel is open for. */
  const [monologueAct, setMonologueAct] = useState<string | null>(null)
  /** The adjacent pair a camera-move transition is being inserted between. */
  const [transition, setTransition] = useState<{
    from: StoryboardClip
    to: StoryboardClip
  } | null>(null)
  /** Existing transition clip whose camera move / model is being changed. */
  const [editTransition, setEditTransition] = useState<StoryboardClip | null>(null)
  /** Clip being dragged. A ref, not state — a drag must not re-render the board. */
  const dragRef = useRef<{ clipId: string; sceneId: string } | null>(null)
  /** Bumped after every sync so the SyncChip re-checks without waiting for a
   *  board mutation. The chip's own dry-run replaces the old
   *  hasEditorDocument probe and its "re-assemble to update" notice fragments. */
  const [syncTick, setSyncTick] = useState(0)
  const navigate = useAppStore((s) => s.navigate)
  const layerMentionOptions = useLayerMentionOptions(projectId)
  const coverageCards = useCoverageStore((s) => s.cards)
  const coverageSceneId = useCoverageStore((s) => s.openSceneId)
  const closeCoverageSheet = useCoverageStore((s) => s.closeSheet)
  const initCoverage = useCoverageStore((s) => s.init)
  const subscribeCoverage = useCoverageStore((s) => s.subscribe)
  const initClipQc = useClipQcStore((s) => s.init)
  const subscribeClipQc = useClipQcStore((s) => s.subscribe)
  const fetchClipQc = useClipQcStore((s) => s.fetchResults)

  useEffect(() => {
    initCoverage(projectId)
    return subscribeCoverage()
  }, [projectId, initCoverage, subscribeCoverage])

  useEffect(() => {
    initClipQc(projectId)
    const unsubscribe = subscribeClipQc()
    void fetchClipQc()
    return unsubscribe
  }, [projectId, initClipQc, subscribeClipQc, fetchClipQc])

  const coverageScene = useMemo(
    () =>
      coverageSceneId
        ? (draft.acts.flatMap((a) => a.scenes).find((s) => s.id === coverageSceneId) ?? null)
        : null,
    [coverageSceneId, draft]
  )
  /** Setup code per ledgered clip — the S# badge on covered cards. */
  const setupCodeByClipId = useMemo(() => {
    const map = new Map<string, string>()
    for (const card of Object.values(coverageCards)) {
      if (!card) continue
      const codeBySetup = new Map(card.setups.map((s) => [s.id, s.code]))
      for (const row of card.ledger) {
        const code = row.setupId ? codeBySetup.get(row.setupId) : undefined
        if (code) map.set(row.clipId, code)
      }
    }
    return map
  }, [coverageCards])

  const toggleLayer = (id: string) =>
    setOpenLayers((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const allClips = useMemo(
    () => draft.acts.flatMap((a) => a.scenes).flatMap((s) => s.clips),
    [draft]
  )
  // A transition pairs a clip with the NEXT one in board order — across scene
  // (and act) boundaries too, since the bridge just joins two videos.
  const nextClipById = useMemo(() => {
    const map = new Map<string, StoryboardClip>()
    for (let i = 0; i < allClips.length - 1; i++) map.set(allClips[i]!.id, allClips[i + 1]!)
    return map
  }, [allClips])
  const applied = draft.status === 'applied'
  // Revise-accept can replace the whole act tree — a vanished act closes its
  // preview rather than leaving the overlay orphaned on stale clips.
  const previewActData = previewAct ? (draft.acts.find((a) => a.id === previewAct) ?? null) : null
  useEffect(() => {
    if (previewAct && !previewActData) setPreviewAct(null)
  }, [previewAct, previewActData])
  const monologueActData = monologueAct
    ? (draft.acts.find((a) => a.id === monologueAct) ?? null)
    : null
  useEffect(() => {
    if (monologueAct && !monologueActData) setMonologueAct(null)
  }, [monologueAct, monologueActData])
  // Undo-after-apply leaves appliedSlotId pointing at deleted slots — treat a
  // missing slot as "not applied" (no overlay, no crash).
  const slotById = useMemo(
    () => new Map((snapshot?.clipSlots ?? []).map((s) => [s.id, s])),
    [snapshot]
  )
  // A transition's slot carries a machine-minted `last-frame` reference — the
  // marker insertStoryboardTransition leaves and nothing else in the
  // storyboard flow creates.
  const transitionSlotIds = useMemo(
    () =>
      new Set(
        (snapshot?.referenceBindings ?? [])
          .filter((b) => b.ownerType === 'clip' && b.role === 'last-frame')
          .map((b) => b.ownerId)
      ),
    [snapshot]
  )
  const liveSlotFor = (clip: StoryboardClip) =>
    clip.appliedSlotId ? slotById.get(clip.appliedSlotId) : undefined
  const appliedSlotsExist = applied && allClips.some((c) => liveSlotFor(c))
  const clipsWithoutImage = allClips.filter((c) => c.imageStatus !== 'ready').length
  // What the SyncChip's per-act entries scope on: PROJECT act ids (the chip's
  // dry-run reports those) with each act's LIVE slot ids.
  const syncActs: SyncActScope[] = draft.acts.flatMap((act) =>
    act.appliedActId
      ? [
          {
            actId: act.appliedActId,
            title: act.title,
            slotIds: act.scenes
              .flatMap((s) => s.clips)
              .flatMap((c) => {
                const slot = liveSlotFor(c)
                return slot ? [slot.id] : []
              })
          }
        ]
      : []
  )

  /**
   * Reordering and inserting. Both ride `storyboardCommand`, which mirrors onto
   * the live project slots inside one transaction when the board is applied — so
   * a card cannot end up in a position the project does not have.
   *
   * v1 is within-scene only: cross-scene drops are refused with a toast, and
   * cross-ACT ones should stay refused even later, because the video model is
   * stamped act-level (`resolveEffectiveDefaults` is closest-wins), so dragging
   * across acts would silently change which model regenerates the clip.
   */
  const moveClip = async (
    scene: { id: string; clips: StoryboardClip[] },
    clipId: string,
    orderKey: string
  ) => {
    const clip = scene.clips.find((c) => c.id === clipId)
    if (!clip) return
    const previous = { sceneId: clip.sceneId, orderKey: clip.orderKey }
    const ok = await useStoryboardStore
      .getState()
      .command({ type: 'clip.move', clipId, sceneId: scene.id, orderKey })
    if (!ok) return
    const after = useStoryboardStore
      .getState()
      .draft?.acts.flatMap((a) => a.scenes)
      .find((s) => s.id === scene.id)
    const position = (after?.clips.findIndex((c) => c.id === clipId) ?? -1) + 1
    const total = after?.clips.length ?? 0
    toast({
      title: `Moved “${clip.title || 'Untitled clip'}” to ${position} of ${total}`,
      action: {
        label: 'Undo',
        // The move's own inverse, routed through the same entry point — so both
        // the board and the project always move back together.
        run: () =>
          void useStoryboardStore.getState().command({
            type: 'clip.move',
            clipId,
            sceneId: previous.sceneId,
            orderKey: previous.orderKey
          })
      }
    })
  }

  const handleDrop = async (
    scene: { id: string; clips: StoryboardClip[] },
    target: { clipId: string; side: 'before' | 'after' } | 'end'
  ) => {
    const source = dragRef.current
    dragRef.current = null
    if (!source) return
    if (source.sceneId !== scene.id) {
      toast({
        title: 'Clips can only be reordered within their own scene for now',
        tone: 'warning'
      })
      return
    }
    const orderKey =
      target === 'end'
        ? planReorder(scene.clips, source.clipId, scene.clips.at(-1)!.id, 'after')
        : planReorder(scene.clips, source.clipId, target.clipId, target.side)
    // null = dropped where it already was. No IPC at all, and no notice: nothing
    // happened, so saying something happened would be a lie.
    if (!orderKey) return
    await moveClip(scene, source.clipId, orderKey)
  }

  const nudgeClip = async (
    scene: { id: string; clips: StoryboardClip[] },
    clipId: string,
    direction: -1 | 1
  ) => {
    const index = scene.clips.findIndex((c) => c.id === clipId)
    const neighbour = scene.clips[index + direction]
    if (!neighbour) return
    const orderKey = planReorder(
      scene.clips,
      clipId,
      neighbour.id,
      direction === -1 ? 'before' : 'after'
    )
    if (!orderKey) return
    await moveClip(scene, clipId, orderKey)
  }

  const insertClipAfter = async (
    scene: { id: string; clips: StoryboardClip[] },
    afterClipId: string | null
  ) => {
    const index =
      afterClipId === null
        ? scene.clips.length
        : scene.clips.findIndex((c) => c.id === afterClipId) + 1
    const ok = await useStoryboardStore.getState().command({
      type: 'clip.add',
      clipId: crypto.randomUUID(),
      sceneId: scene.id,
      orderKey: planInsertAt(scene.clips, index)
    })
    if (!ok) return
    toast({ title: 'Added an empty clip — write its prompt, then generate' })
  }

  // Right-click on a card's image: one shared menu + edit dialog for the board.
  const [imageMenu, setImageMenu] = useState<{ x: number; y: number; clip: StoryboardClip } | null>(
    null
  )
  const [editImageClip, setEditImageClip] = useState<StoryboardClip | null>(null)

  const downloadClipImage = async (clip: StoryboardClip) => {
    if (!clip.imageAssetRevisionId) return
    try {
      await ipc.exportRevisionDialog({
        projectId,
        revisionId: clip.imageAssetRevisionId,
        suggestedName: clip.title || 'storyboard-image'
      })
    } catch (err) {
      toast({ title: 'Download failed', detail: (err as Error).message, tone: 'error' })
    }
  }

  /** Clear the NEW badge: stamp the confirmed pointer to the active media.
   *  Not undoable (an acknowledgment); video state lives on the slot, so the
   *  project snapshot needs a refresh too. */
  const confirmClipMedia = async (clipId: string, media: 'image' | 'video') => {
    try {
      await ipc.confirmStoryboardClipMedia({ projectId, clipId, media })
      await useStoryboardStore.getState().refresh()
      if (media === 'video') await useProjectStore.getState().refresh()
    } catch (err) {
      toast({ title: 'Confirm failed', detail: (err as Error).message, tone: 'error' })
    }
  }

  const generateVideos = async (
    clipIds: string[],
    opts?: {
      /** Operation metadata stamped into each request's normalizedSettings, by slot id. */
      extraProvenanceBySlotId?: ReadonlyMap<string, Record<string, unknown>>
      /** Overrides the model name in the toast — the transition dialog already
       *  knows which bridge model it stamped on the clip it just inserted. */
      modelLabel?: string
      /** Leads the toast, e.g. what a transition insert just did. */
      noticePrefix?: string
      /** Suppress the success/info toasts (the Preview Act overlay submits many
       *  times mid-playback). Error and warning toasts still fire — they render
       *  above the overlay and stay the error surface. */
      silent?: boolean
    }
  ): Promise<boolean> => {
    // False = the busy guard swallowed the call; callers that must not lose
    // work (the transition insert) surface that instead of assuming "queued".
    if (videoBusy) return false
    setVideoBusy(true)
    try {
      // Persist any edit still sitting in an open editor, THEN read state fresh.
      // The prompt that reaches fal comes from the slot on the project snapshot,
      // several async hops downstream of the keystroke — a render-time closure
      // here is how a deleted prompt got generated anyway.
      const { committedOwnerIds } = await flushPendingEdits()
      const sb0 = useStoryboardStore.getState()
      if (sb0.error) {
        toast({ title: sb0.error, tone: 'error' })
        return true
      }

      // Transition frames are DERIVED state: before requests are built, re-cut
      // any stale ones from the neighbors' CURRENT videos (a neighbor may have
      // a new take since the transition was made). Loud, never stale: a
      // transition whose frames cannot be refreshed is dropped from this run.
      const wanted = new Set(clipIds)
      const preSnapshot = useProjectStore.getState().snapshot
      const preTransitionSlots = new Set(
        (preSnapshot?.referenceBindings ?? [])
          .filter((b) => b.ownerType === 'clip' && b.role === 'last-frame')
          .map((b) => b.ownerId)
      )
      let refreshedFrames = 0
      for (const clip of (sb0.draft ?? draft).acts
        .flatMap((a) => a.scenes)
        .flatMap((s) => s.clips)) {
        if (!wanted.has(clip.id)) continue
        if (!clip.appliedSlotId || !preTransitionSlots.has(clip.appliedSlotId)) continue
        try {
          const { changed } = await ipc.refreshStoryboardTransitionFrames({
            projectId,
            clipId: clip.id
          })
          if (changed) refreshedFrames += 1
        } catch (err) {
          wanted.delete(clip.id)
          toast({
            title: `“${clip.title || 'Transition'}”: frames could not be re-cut from the neighboring clips — not generated`,
            detail: (err as Error).message,
            tone: 'error'
          })
        }
      }
      if (refreshedFrames > 0) {
        await useStoryboardStore.getState().refresh()
        await useProjectStore.getState().refresh()
        if (!opts?.silent) {
          toast({
            title: `${refreshedFrames} transition${refreshedFrames === 1 ? "'s" : "s'"} frames re-cut from the updated neighboring clips`
          })
        }
      }

      const sb = useStoryboardStore.getState()
      const curDraft = sb.draft ?? draft
      const curSnapshot = useProjectStore.getState().snapshot
      if (!curSnapshot) return true
      // The board is always live — a not-yet-accepted proposal never renders
      // this view, so there is no silent apply here anymore.
      if (curDraft.status !== 'applied') {
        toast({ title: 'Accept the breakdown first — the board is not applied', tone: 'warning' })
        return true
      }
      const freshSlotById = new Map(curSnapshot.clipSlots.map((s) => [s.id, s]))

      // Belt-and-braces on the whole flush chain (spec §12): if a clip we just
      // committed still disagrees with its live slot, the prompt that would
      // reach fal is not the one on screen. Scoped to the clips this action
      // committed — the Gen Space inspector edits slot documents without
      // touching the draft, so unscoped this would block legitimate work.
      const drifted = findPromptDrift({
        draft: curDraft,
        slotById: freshSlotById,
        ownerIds: committedOwnerIds
      })
      if (drifted.length > 0) {
        toast({
          title: `Your edit to “${drifted[0]!.clipTitle}” hasn’t reached the project yet — nothing was generated. Try again.`,
          tone: 'error'
        })
        return true
      }

      // Complete spoken performances are prepared after transition refresh and
      // drift validation, before any video request is built. A failed TTS line
      // drops its clip from this run; only explicit fallbacks use voice samples.
      const performanceBySlotId = new Map<string, DialoguePerformance>()
      const preparationInputs = JSON.stringify([curDraft, curSnapshot])
      let preparedDialogue = false
      const preparationInputsAreCurrent = async (): Promise<boolean> => {
        if (!preparedDialogue) return true
        const isCurrentProject = () =>
          useProjectStore.getState().projectId === projectId &&
          useStoryboardStore.getState().projectId === projectId
        if (isCurrentProject()) await flushPendingEdits()
        const currentBoard = useStoryboardStore.getState()
        const currentProject = useProjectStore.getState()
        if (
          isCurrentProject() &&
          !currentBoard.error &&
          !currentProject.error &&
          JSON.stringify([currentBoard.draft, currentProject.snapshot]) === preparationInputs
        )
          return true
        toast({
          title: 'The project or generation inputs changed during dialogue preparation — no video jobs queued',
          detail: 'Completed dialogue tracks are preserved for reuse. Review your changes, then generate again.',
          tone: 'warning'
        })
        return false
      }
      for (const clip of curDraft.acts.flatMap((a) => a.scenes).flatMap((s) => s.clips)) {
        if (!wanted.has(clip.id) || !clip.dialogue?.trim() || !clip.appliedSlotId) continue
        if (!freshSlotById.has(clip.appliedSlotId) || isJobActive(jobForOwner(clip.appliedSlotId)))
          continue
        preparedDialogue = true
        try {
          const { result } = await ipc.prepareDialoguePerformance({ projectId, clipId: clip.id })
          if (result.status === 'ready') {
            performanceBySlotId.set(clip.appliedSlotId, result.performance)
            if (result.reason) {
              toast({ title: `${clip.title || 'Clip'}: ${result.reason}`, tone: 'warning' })
            }
          } else if (result.status === 'fallback') {
            toast({
              title: `${clip.title || 'Clip'}: using per-voice samples — ${result.reason}`,
              tone: 'warning'
            })
          }
        } catch (err) {
          wanted.delete(clip.id)
          toast({
            title: `“${clip.title || 'Clip'}”: dialogue performance could not be prepared — not generated`,
            detail: (err as Error).message,
            tone: 'error'
          })
        }
      }
      if (!(await preparationInputsAreCurrent())) return true

      // What generates each slot is the visible project→act→scene→clip chain and
      // nothing else — every level of it is editable from the model chips on the
      // cards, the inspector and the act headers.
      const slots = curDraft.acts
        .flatMap((a) => a.scenes)
        .flatMap((s) => s.clips)
        .filter((c) => wanted.has(c.id))
        .map((c) => (c.appliedSlotId ? freshSlotById.get(c.appliedSlotId) : undefined))
        .filter((s): s is NonNullable<typeof s> => Boolean(s))
        .filter((s) => !isJobActive(jobForOwner(s.id)))
      if (slots.length === 0) {
        toast({ title: 'Nothing to generate — the chosen clips are busy or missing slots' })
        return true
      }
      const [chars, locs, propEntities, fams] = await Promise.all([
        ipc.listEntities({ projectId, type: 'character' }),
        ipc.listEntities({ projectId, type: 'location' }),
        ipc.listEntities({ projectId, type: 'prop' }),
        ipc.listModelFamilies()
      ])
      // Dialogue lives on the draft clip and is never mirrored onto the slot, so
      // it travels separately — it is what decides whether a character's voice
      // sample rides along. Without it, a silent shot ships a voice and the model
      // makes the character speak.
      const dialogueBySlotId = new Map<string, string | null>(
        curDraft.acts
          .flatMap((a) => a.scenes)
          .flatMap((s) => s.clips)
          .flatMap((c) => (c.appliedSlotId ? [[c.appliedSlotId, c.dialogue ?? null] as const] : []))
      )
      const outcome = await buildVideoRequestsForSlots({
        snapshot: curSnapshot,
        entities: [...chars.entities, ...locs.entities, ...propEntities.entities],
        families: fams.families.filter((f) => f.enabled),
        slots,
        dialogueBySlotId,
        performanceBySlotId,
        extraProvenanceBySlotId: opts?.extraProvenanceBySlotId
      })
      if (!(await preparationInputsAreCurrent())) return true
      const [firstRequest] = outcome.requests
      // Name the model that actually ran, read back off the built requests —
      // each slot resolved its own family from the chain, so a single toolbar
      // pick could only ever have been a guess.
      const ranFamilyIds = [...new Set(outcome.requests.map((r) => r.familyId))]
      const modelLabel =
        opts?.modelLabel ??
        (ranFamilyIds.length === 1
          ? (fams.families.find((f) => f.id === ranFamilyIds[0])?.displayName ?? 'unknown model')
          : `${ranFamilyIds.length} models`)
      if (outcome.requests.length === 1 && firstRequest) {
        const { job } = await ipc.submitGeneration({ request: firstRequest })
        recordBatch({ title: `1 video — ${modelLabel}`, jobIds: [job.id], projectId })
      } else if (outcome.requests.length > 1) {
        const { jobs } = await ipc.submitGenerationBatch({ requests: outcome.requests })
        recordBatch({
          title: `${jobs.length} videos — ${modelLabel}`,
          jobIds: jobs.map((j) => j.id),
          projectId
        })
      }
      const detail: string[] = []
      for (const skip of outcome.skipped) detail.push(`${skip.slotName}: ${skip.reason}`)
      if (outcome.omittedReferences > 0)
        detail.push(`${outcome.omittedReferences} reference(s) omitted before submission`)
      if (outcome.supersededLocations.length > 0)
        detail.push(
          `Location image(s) left out — the clip's own still stands in: ${outcome.supersededLocations.join(', ')}`
        )
      if (outcome.voicesAttached.length > 0)
        detail.push(`Voice sample(s) sent: ${outcome.voicesAttached.join(', ')}`)
      if (outcome.performanceAttachedCount > 0)
        detail.push(`${outcome.performanceAttachedCount} complete dialogue performance track(s) sent`)
      detail.push(...outcome.performanceNotices)
      for (const voice of outcome.voicesDropped)
        detail.push(`${voice.characterName}'s voice sample not sent — ${voice.reason}`)
      // Always name the model that actually ran — an act-level default silently
      // overriding the project one is exactly how this went wrong before.
      // Silent mode still surfaces the nothing-queued warning (a submit that did
      // nothing with no trace would read as a queued job that never lands) and any
      // skip/omission detail — drops are never silent (spec §12).
      if (opts?.silent && outcome.requests.length > 0 && detail.length === 0) return true
      toast({
        title:
          (opts?.noticePrefix ? `${opts.noticePrefix} — ` : '') +
          (outcome.requests.length > 0
            ? `${outcome.requests.length} video job(s) queued on ${modelLabel}`
            : 'No video jobs queued'),
        ...(detail.length ? { detail: detail.join(' · ') } : {}),
        tone: outcome.requests.length > 0 ? 'success' : 'warning'
      })
    } catch (err) {
      toast({ title: 'Video generation failed', detail: (err as Error).message, tone: 'error' })
    } finally {
      setVideoBusy(false)
    }
    return true
  }

  // The ONE sync verb: diff the applied hierarchy against the persisted Film
  // timeline and write bound clips onto the managed track. Safe here by
  // construction — the editor tab is unmounted while this runs.
  // `act` scopes the sync to one act: only its clips are inserted/retargeted,
  // the rest of the timeline is left alone (the engine still sees the whole film,
  // so the act lands in its right place rather than at zero).
  const sync = async (act?: { title: string; slotIds: string[] }) => {
    if (assembleBusy) return
    // Slot names ride into the timeline's markers and clip labels.
    await flushPendingEdits()
    const currentSnapshot = useProjectStore.getState().snapshot
    if (!currentSnapshot) return
    if (act && act.slotIds.length === 0) {
      // An empty scope would sync NOTHING while still looking successful — the
      // failure mode that shipped once already (a storyboard act id was passed
      // where project slot ids were wanted, so the scope matched no slot).
      toast({ title: `${act.title}: no applied clips to sync yet`, tone: 'warning' })
      return
    }
    setAssembleBusy(true)
    try {
      const scope = act ? { onlySlotIds: new Set(act.slotIds) } : {}
      const parts: string[] = []
      const summary = await syncStoryboardToFilm({
        projectId,
        snapshot: currentSnapshot,
        ...scope
      })
      void runAutoVoiceoverAfterSync(projectId)
      setActiveDocumentId(projectId, summary.documentId)
      if (!summary.alreadyInSync) await useProjectStore.getState().refresh()
      if (summary.inserted) parts.push(`${summary.inserted} added`)
      if (summary.replaced) parts.push(`${summary.replaced} takes updated`)
      if (summary.placeholders) parts.push(`${summary.placeholders} placeholders`)
      toast({
        title: summary.alreadyInSync
          ? 'Timeline already in sync'
          : act
            ? `${act.title} synced to the Film timeline`
            : 'Film timeline synced',
        ...(parts.length ? { detail: parts.join(' · ') } : {}),
        tone: 'success',
        action: { label: 'Open editor', run: () => navigate('editor') }
      })
    } catch (err) {
      toast({ title: 'Sync failed', detail: (err as Error).message, tone: 'error' })
    } finally {
      setAssembleBusy(false)
      setSyncTick((t) => t + 1)
    }
  }

  const exportAct = async (storyboardActId: string, title: string) => {
    try {
      const result = await ipc.exportActPackage({ projectId, storyboardActId, outputPath: null })
      if (!result.path) return // user cancelled the save dialog
      toast({ title: `${title} exported`, detail: result.path, tone: 'success' })
    } catch (err) {
      toast({ title: 'Act export failed', detail: (err as Error).message, tone: 'error' })
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/[0.06] px-6 py-3">
        <ToolbarButton icon={Film} label="Film" onClick={() => setFilmOpen(true)} />
        <GenerateMenu
          clips={allClips}
          liveSlotFor={liveSlotFor}
          busy={videoBusy}
          onGenerateImages={(clipIds) => void generateImages(clipIds)}
          onGenerateVideos={(clipIds) => void generateVideos(clipIds)}
        />
        <ToolbarButton
          icon={MessageSquareText}
          label="Revise…"
          onClick={() => {
            setReviseActId(undefined)
            setReviseOpen(true)
          }}
        />
        <span className="font-meta text-[10px] text-neutral-600">
          {allClips.length} clips
          {clipsWithoutImage > 0 && ` · ${clipsWithoutImage} without an image`}
        </span>
        {!appliedSlotsExist && (
          <span className="text-xs text-yellow-500/90">
            The board’s clips were undone from the project — redo (⇧⌘Z), or start a new storyboard.
          </span>
        )}
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => setConfirm('new')}
          className="rounded-md px-2.5 py-1.5 text-sm text-neutral-500 transition-colors hover:text-white"
        >
          Start new storyboard
        </button>
        {appliedSlotsExist && (
          <SyncChip
            projectId={projectId}
            acts={syncActs}
            busy={assembleBusy}
            refreshKey={syncTick}
            onSyncAll={() => void sync()}
            onSyncAct={(scope) => void sync(scope)}
            onOpenEditor={() => navigate('editor')}
          />
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-8 overflow-auto p-6">
        {draft.acts.map((act) => {
          return (
            <section key={act.id}>
              <div className="mb-3 flex items-center gap-3">
                <h2 className="text-base font-medium text-neutral-100">{act.title}</h2>
                <span className="font-meta text-[10px] text-neutral-600">
                  {act.scenes.reduce((n, s) => n + s.clips.length, 0)} clips
                </span>
                {applied && act.appliedActId && (
                  <EffectiveModelChip target={{ kind: 'act', actId: act.appliedActId }} />
                )}
                {applied && act.appliedActId && (
                  <button
                    type="button"
                    aria-expanded={openLayers.has(act.appliedActId)}
                    title="This act's creative direction, references, and defaults"
                    onClick={() => toggleLayer(act.appliedActId as string)}
                    className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-neutral-500 transition-colors hover:bg-white/[0.06] hover:text-neutral-300"
                  >
                    {openLayers.has(act.appliedActId) ? (
                      <ChevronDown size={11} aria-hidden />
                    ) : (
                      <ChevronRight size={11} aria-hidden />
                    )}
                    Direction
                  </button>
                )}
                <span className="ml-auto" />
                <button
                  type="button"
                  onClick={() => {
                    setReviseActId(act.id)
                    setReviseOpen(true)
                  }}
                  className="flex items-center gap-1 rounded px-2 py-1 text-xs text-neutral-400 hover:bg-white/[0.06] hover:text-neutral-200"
                >
                  <MessageSquareText size={11} aria-hidden /> Revise act
                </button>
                <button
                  type="button"
                  disabled={act.scenes.every((s) => s.clips.length === 0)}
                  title={
                    act.scenes.every((s) => s.clips.length === 0)
                      ? 'No clips in this act yet'
                      : 'Play this act start to finish — clips without a take hold on their storyboard image, and you can regenerate any clip while it plays'
                  }
                  onClick={() => setPreviewAct(act.id)}
                  className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-neutral-200 disabled:opacity-50"
                >
                  <Play size={11} aria-hidden /> Preview
                </button>
                <GenerateMenu
                  clips={act.scenes.flatMap((s) => s.clips)}
                  scopeLabel={act.title}
                  liveSlotFor={liveSlotFor}
                  busy={videoBusy}
                  size="sm"
                  onGenerateImages={(clipIds) => void generateImages(clipIds)}
                  onGenerateVideos={(clipIds) => void generateVideos(clipIds)}
                />
                {applied && act.appliedActId && (
                  <button
                    type="button"
                    title="Write narration for this act with the AI writer, speak it in a Voice Library voice, and drop it onto the Film timeline's VO track — the conversation is saved per act"
                    onClick={() =>
                      setVoiceover({ actId: act.appliedActId as string, actName: act.title })
                    }
                    className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-neutral-200 disabled:opacity-50"
                  >
                    <Mic size={11} aria-hidden /> Narration
                  </button>
                )}
                {(() => {
                  const monologueCount = act.scenes.reduce(
                    (n, s) => n + s.clips.filter((c) => c.monologue?.trim()).length,
                    0
                  )
                  return monologueCount > 0 ? (
                    <button
                      type="button"
                      title="Speak every clip's inner voice — each character's own assigned voice, placed on the Film timeline's Monologue track at the clip's picture"
                      onClick={() => setMonologueAct(act.id)}
                      className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-neutral-200 disabled:opacity-50"
                    >
                      <AudioLines size={11} aria-hidden /> Inner voice ({monologueCount})
                    </button>
                  ) : null
                })()}
                {applied && (
                  <button
                    type="button"
                    title="Save this act — scenes, clips, generated takes, and its referenced characters, locations, and props — as a package you can import into another project"
                    onClick={() => void exportAct(act.id, act.title)}
                    className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-neutral-200 disabled:opacity-50"
                  >
                    <PackageOpen size={11} aria-hidden /> Export
                  </button>
                )}
              </div>
              {act.appliedActId &&
                openLayers.has(act.appliedActId) &&
                (() => {
                  const liveAct = snapshot?.acts.find((a) => a.id === act.appliedActId)
                  return liveAct ? (
                    <div className="mb-4">
                      <LayerPanel
                        title={null}
                        subtitle={`Applies to every clip in ${liveAct.name}`}
                        ownerType="act"
                        ownerId={liveAct.id}
                        document={liveAct.promptDocument}
                        bindings={(snapshot?.referenceBindings ?? []).filter(
                          (b) => b.ownerId === liveAct.id
                        )}
                        mentionOptions={layerMentionOptions}
                        defaults={liveAct.defaultSettings ?? {}}
                      />
                    </div>
                  ) : null
                })()}
              <div className="space-y-4">
                {act.scenes.map((scene) => (
                  <div key={scene.id} className="glass-panel space-y-3 p-4">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0">
                        <h3 className="text-sm text-neutral-200">{scene.title}</h3>
                        {scene.description && (
                          <p className="mt-0.5 text-xs leading-snug text-neutral-500">
                            {scene.description}
                          </p>
                        )}
                      </div>
                      <div className="ml-auto flex shrink-0 items-center gap-2">
                        <CoverageChip scene={scene} />
                        <SceneQualityButton projectId={projectId} sceneId={scene.id} />
                        <AutoQcPreferencesButton key={projectId} projectId={projectId} />
                        {scene.appliedSceneId && (
                          <button
                            type="button"
                            aria-expanded={openLayers.has(scene.appliedSceneId)}
                            title="This scene's creative direction, references, and defaults"
                            onClick={() => toggleLayer(scene.appliedSceneId as string)}
                            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-neutral-500 transition-colors hover:bg-white/[0.06] hover:text-neutral-300"
                          >
                            {openLayers.has(scene.appliedSceneId) ? (
                              <ChevronDown size={11} aria-hidden />
                            ) : (
                              <ChevronRight size={11} aria-hidden />
                            )}
                            Direction
                          </button>
                        )}
                      </div>
                    </div>
                    {scene.appliedSceneId &&
                      openLayers.has(scene.appliedSceneId) &&
                      (() => {
                        const liveScene = snapshot?.scenes.find(
                          (s) => s.id === scene.appliedSceneId
                        )
                        return liveScene ? (
                          <LayerPanel
                            title={null}
                            subtitle={`Applies to every clip in ${liveScene.name}`}
                            ownerType="scene"
                            ownerId={liveScene.id}
                            document={liveScene.promptDocument}
                            bindings={(snapshot?.referenceBindings ?? []).filter(
                              (b) => b.ownerId === liveScene.id
                            )}
                            mentionOptions={layerMentionOptions}
                            defaults={liveScene.defaultSettings ?? {}}
                          />
                        ) : null
                      })()}
                    <div
                      className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3"
                      // Bubbling fallback: a drop on the grid's padding appends to
                      // this scene rather than silently doing nothing.
                      // preventDefault regardless — a file dropped on the window
                      // would otherwise navigate it away — but only OUR drags
                      // are read as a reorder.
                      onDragOver={(e) => {
                        e.preventDefault()
                        if (!isClipDrag(e.dataTransfer)) e.dataTransfer.dropEffect = 'none'
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        if (!isClipDrag(e.dataTransfer)) return
                        void handleDrop(scene, 'end')
                      }}
                    >
                      {scene.clips.map((clip, clipIndex) => {
                        const slot = liveSlotFor(clip)
                        // Bridgeable once this clip AND the next one (any scene)
                        // both have videos — the transition needs a real last
                        // frame and a real first frame to interpolate between.
                        const nextClip = nextClipById.get(clip.id)
                        // Also parked while a video submission runs — the insert
                        // ends in generateVideos, whose busy guard would swallow it.
                        const canBridge = Boolean(
                          !videoBusy &&
                          slot?.activeVideoTakeId &&
                          nextClip &&
                          liveSlotFor(nextClip)?.activeVideoTakeId
                        )
                        const isTransition = Boolean(slot && transitionSlotIds.has(slot.id))
                        return (
                          <StoryboardClipCard
                            key={clip.id}
                            projectId={projectId}
                            clip={clip}
                            setupCode={setupCodeByClipId.get(clip.id) ?? null}
                            selected={clip.id === selectedClipId}
                            applied={Boolean(slot)}
                            slotId={slot?.id ?? null}
                            videoRevisionId={
                              slot?.activeVideoTakeId ? (slot.activeAssetRevisionId ?? null) : null
                            }
                            videoJob={slot ? jobForOwner(slot.id) : undefined}
                            imageNew={
                              clip.imageAssetRevisionId != null &&
                              clip.imageAssetRevisionId !== clip.confirmedImageRevisionId
                            }
                            videoNew={
                              slot?.activeVideoTakeId != null &&
                              slot.activeVideoTakeId !== slot.confirmedVideoTakeId
                            }
                            onConfirm={(media) => void confirmClipMedia(clip.id, media)}
                            onImageContextMenu={(e) => {
                              e.preventDefault()
                              e.stopPropagation()
                              setImageMenu({ x: e.clientX, y: e.clientY, clip })
                            }}
                            onSelect={() => select(clip.id === selectedClipId ? null : clip.id)}
                            onGenerateVideo={
                              slot ? () => void generateVideos([clip.id]) : undefined
                            }
                            reorder={
                              scene.clips.length > 1
                                ? {
                                    onDragStart: () => {
                                      dragRef.current = { clipId: clip.id, sceneId: scene.id }
                                    },
                                    // Drop OR cancel — the identity never
                                    // outlives the drag that created it.
                                    onDragEnd: () => {
                                      dragRef.current = null
                                    },
                                    onDrop: (side) =>
                                      void handleDrop(scene, { clipId: clip.id, side }),
                                    onNudge: (direction) =>
                                      void nudgeClip(scene, clip.id, direction),
                                    canNudge: {
                                      earlier: clipIndex > 0,
                                      later: clipIndex < scene.clips.length - 1
                                    }
                                  }
                                : undefined
                            }
                            onInsertAfter={() => void insertClipAfter(scene, clip.id)}
                            onBridge={
                              !isTransition && canBridge && nextClip
                                ? () => setTransition({ from: clip, to: nextClip })
                                : undefined
                            }
                            onEditTransition={
                              isTransition && !videoBusy ? () => setEditTransition(clip) : undefined
                            }
                          />
                        )
                      })}
                      <button
                        type="button"
                        title="Add an empty clip at the end of this scene"
                        onClick={() => void insertClipAfter(scene, null)}
                        // Also a drop target: dropping here moves a clip to the end.
                        onDragOver={(e) => {
                          e.preventDefault()
                          if (!isClipDrag(e.dataTransfer)) e.dataTransfer.dropEffect = 'none'
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          if (!isClipDrag(e.dataTransfer)) return
                          void handleDrop(scene, 'end')
                        }}
                        className="flex aspect-video items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/[0.12] text-xs text-neutral-500 transition-colors hover:border-white/25 hover:text-neutral-300"
                      >
                        <Plus size={13} aria-hidden /> New clip
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )
        })}
      </div>

      {transition && (
        <TransitionDialog
          projectId={projectId}
          fromClip={{ id: transition.from.id, title: transition.from.title }}
          toClip={{ id: transition.to.id, title: transition.to.title }}
          onCancel={() => setTransition(null)}
          onInserted={(result) => {
            const pair = transition
            setTransition(null)
            void (async () => {
              // Both stores must hold the new clip and its slot BEFORE the
              // generate path reads them — it resolves slots from store state.
              await useStoryboardStore.getState().refresh()
              await useProjectStore.getState().refresh()
              const ran = await generateVideos([result.clipId], {
                extraProvenanceBySlotId: new Map(
                  result.slotId
                    ? [
                        [
                          result.slotId,
                          {
                            operation: 'transition',
                            cameraMove: result.cameraMove,
                            fromSlotId: pair.from.appliedSlotId ?? null,
                            toSlotId: pair.to.appliedSlotId ?? null
                          }
                        ] as const
                      ]
                    : []
                ),
                modelLabel: result.familyName,
                noticePrefix: `Transition “${result.moveLabel}” inserted (${result.durationSeconds}s)`
              })
              if (!ran) {
                toast({
                  title: `Transition “${result.moveLabel}” inserted, but another generation was busy — use the clip's Generate button to queue it.`,
                  tone: 'warning'
                })
              }
            })()
          }}
        />
      )}
      {editTransition && (
        <TransitionDialog
          projectId={projectId}
          edit={{
            clipId: editTransition.id,
            slotId: editTransition.appliedSlotId ?? null,
            title: editTransition.title,
            familyId:
              (editTransition.appliedSlotId
                ? slotById.get(editTransition.appliedSlotId)?.defaultSettings.videoModelFamilyId
                : null) ?? null
          }}
          onCancel={() => setEditTransition(null)}
          onInserted={(result) => {
            setEditTransition(null)
            void (async () => {
              await useStoryboardStore.getState().refresh()
              await useProjectStore.getState().refresh()
              const ran = await generateVideos([result.clipId], {
                ...(result.slotId
                  ? {
                      extraProvenanceBySlotId: new Map([
                        [result.slotId, { operation: 'transition', cameraMove: result.cameraMove }]
                      ])
                    }
                  : {}),
                modelLabel: result.familyName,
                noticePrefix: `Transition changed to “${result.moveLabel}” (${result.durationSeconds}s)`
              })
              if (!ran) {
                toast({
                  title: `Transition changed to “${result.moveLabel}”, but another generation was busy — use the clip's Generate button to queue it.`,
                  tone: 'warning'
                })
              }
            })()
          }}
        />
      )}
      {imageMenu && (
        <ContextMenu x={imageMenu.x} y={imageMenu.y} onClose={() => setImageMenu(null)}>
          <ContextMenuItem
            disabled={
              !imageMenu.clip.imageAssetRevisionId ||
              imageMenu.clip.imageStatus === 'queued' ||
              imageMenu.clip.imageStatus === 'generating'
            }
            title={
              imageMenu.clip.imageAssetRevisionId
                ? imageMenu.clip.imageStatus === 'queued' ||
                  imageMenu.clip.imageStatus === 'generating'
                  ? 'An image job for this clip is already running'
                  : 'Send this image back through an image-edit model with an instruction'
                : 'This clip has no storyboard image yet'
            }
            onSelect={() => {
              const clip = imageMenu.clip
              setImageMenu(null)
              setEditImageClip(clip)
            }}
          >
            Edit this image…
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!imageMenu.clip.imageAssetRevisionId}
            onSelect={() => {
              const clip = imageMenu.clip
              setImageMenu(null)
              void downloadClipImage(clip)
            }}
          >
            Download image
          </ContextMenuItem>
          <ContextMenuItem
            disabled={
              imageMenu.clip.imageStatus === 'queued' || imageMenu.clip.imageStatus === 'generating'
            }
            onSelect={() => {
              const clip = imageMenu.clip
              setImageMenu(null)
              void generateImages([clip.id])
            }}
          >
            {imageMenu.clip.imageAssetRevisionId ? 'Regenerate image' : 'Generate image'}
          </ContextMenuItem>
        </ContextMenu>
      )}
      {editImageClip && (
        <EditImageDialog
          projectId={projectId}
          clip={editImageClip}
          onClose={() => setEditImageClip(null)}
        />
      )}
      {voiceover && (
        <NarrationPanel
          projectId={projectId}
          actId={voiceover.actId}
          actName={voiceover.actName}
          onClose={() => setVoiceover(null)}
        />
      )}
      {monologueActData && (
        <MonologuePanel
          projectId={projectId}
          actId={monologueActData.id}
          actName={monologueActData.title}
          clips={monologueActData.scenes.flatMap((s) => s.clips)}
          onClose={() => setMonologueAct(null)}
        />
      )}
      {previewActData && (
        <ActPreviewOverlay
          projectId={projectId}
          act={previewActData}
          onClose={() => setPreviewAct(null)}
          onRegenerate={(clipId) => generateVideos([clipId], { silent: true })}
        />
      )}
      {filmOpen && <FilmPanel onClose={() => setFilmOpen(false)} />}
      {coverageScene && (
        <SceneCardSheet projectId={projectId} scene={coverageScene} onClose={closeCoverageSheet} />
      )}
      {reviseOpen && (
        <ReviseDialog
          actTitle={draft.acts.find((act) => act.id === reviseActId)?.title}
          onSubmit={(feedback) => {
            setReviseOpen(false)
            void revise(feedback, reviseActId)
          }}
          onCancel={() => setReviseOpen(false)}
        />
      )}
      {confirm === 'new' && (
        <ConfirmDialog
          title="Archive this storyboard and start a new one?"
          body="This puts the CURRENT board away — it disappears from this tab. Nothing is deleted: its acts, clips, and generated media stay in the project, and you can bring the board back any time with Restore on the storyboard start screen. (Looking for a new editor timeline instead? Those are created in the Editor tab.)"
          confirmLabel="Archive & start new"
          danger
          onConfirm={() => {
            setConfirm(null)
            void discard()
          }}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  )
}

function AutoQcPreferencesButton({ projectId }: { projectId: string }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  return (
    <>
      <Button
        size="sm"
        aria-expanded={anchor !== null}
        aria-haspopup="dialog"
        title="Automatic clip quality checks for this project"
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        Auto QC
      </Button>
      {anchor && (
        <Popover
          anchorEl={anchor}
          onClose={() => setAnchor(null)}
          role="dialog"
          align="end"
          autoFocus
        >
          <AutoQcPreferencesPanel projectId={projectId} />
        </Popover>
      )}
    </>
  )
}

function AutoQcPreferencesPanel({ projectId }: { projectId: string }) {
  const preferences = useClipQcStore((s) => s.prefsByProject[projectId])
  const fetchPreferences = useClipQcStore((s) => s.fetchPreferences)
  const setPreferences = useClipQcStore((s) => s.setPreferences)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)

  useEffect(() => {
    let cancelled = false
    mounted.current = true
    void fetchPreferences()
      .catch((failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      mounted.current = false
    }
  }, [fetchPreferences])

  const save = async (patch: Partial<ClipQcPreferences>) => {
    setSaving(true)
    setError(null)
    try {
      await setPreferences(patch)
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  return (
    <div className="w-64 space-y-3 p-3">
      <div>
        <h3 className="text-sm font-medium text-neutral-200">Auto QC</h3>
        <p className="mt-1 text-xs text-neutral-500">Applies to all clips in this project.</p>
      </div>
      {loading ? (
        <p role="status" className="text-xs text-neutral-400">
          Loading preferences…
        </p>
      ) : preferences ? (
        <fieldset disabled={saving} className="space-y-3 disabled:opacity-60">
          {(
            [
              ['autoJudgeVideos', 'Judge new videos'],
              ['autoJudgeStills', 'Judge new stills'],
              ['autoRegen', 'Auto-regenerate failures']
            ] as const
          ).map(([name, label]) => (
            <label
              key={name}
              className="flex items-center justify-between gap-3 text-xs text-neutral-300"
            >
              {label}
              <input
                type="checkbox"
                checked={preferences[name]}
                onChange={(event) => void save({ [name]: event.currentTarget.checked })}
                className="h-3.5 w-3.5 accent-accent"
              />
            </label>
          ))}
          <Field label="Max retries">
            <Select
              value={Math.min(preferences.maxRegens, 2)}
              onChange={(event) => void save({ maxRegens: Number(event.currentTarget.value) })}
            >
              <option value={0}>0</option>
              <option value={1}>1</option>
              <option value={2}>2</option>
            </Select>
          </Field>
        </fieldset>
      ) : null}
      {saving && (
        <p role="status" className="text-xs text-neutral-400">
          Saving…
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}
    </div>
  )
}

export function ReviseDialog({
  onSubmit,
  onCancel,
  actTitle
}: {
  onSubmit: (feedback: string) => void
  onCancel: () => void
  actTitle?: string
}) {
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={onCancel}
      role="presentation"
    >
      <div
        className="glass-panel-raised w-[28rem] p-5"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Revise breakdown"
      >
        <h3 className="mb-1 text-base font-medium">
          {actTitle ? `Revise ${actTitle}` : 'Revise the breakdown'}
        </h3>
        <p className="mb-3 text-sm text-neutral-400">
          {actTitle
            ? 'Describe the changes to this act. Every other act is preserved exactly.'
            : 'Tell the model what to change. Generated images are kept for unchanged clips.'}
        </p>
        <textarea
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          rows={4}
          autoFocus
          maxLength={MAX_STORY_CHARS}
          placeholder="e.g. Act 1 should feature Rabbit, not the stranger. Merge scenes 2 and 3."
          aria-label="What should change"
          className="mb-1 w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm leading-relaxed placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
        />
        <p className="mb-3 text-right text-[11px] text-neutral-600">
          {feedback.length > MAX_STORY_CHARS - 5_000
            ? `${feedback.length.toLocaleString()} / ${MAX_STORY_CHARS.toLocaleString()} characters`
            : ' '}
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-white/[0.08] px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!feedback.trim()}
            onClick={() => onSubmit(feedback.trim())}
            className="rounded-md bg-accent/90 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent disabled:opacity-40"
          >
            Revise
          </button>
        </div>
      </div>
    </div>
  )
}

function ToolbarButton({
  icon: Icon,
  label,
  onClick
}: {
  icon: typeof ImagePlus
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06]"
    >
      <Icon size={13} aria-hidden /> {label}
    </button>
  )
}
