import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit'
import { clipDuration, TIMELINE_EPSILON_SECONDS } from '@shared/editor/query'
import type { EditorStoreState } from '../store/types'
import { swapGroupSource } from './takeSwap'
import { useTakeDecisionStore, type TakeDecisionChoice } from './takeDecision'

/**
 * Take landing while the editor is OPEN (WP-A2): when a video generation
 * succeeds on a slot that is bound in this document, mirror the assembly
 * executor's replaceSource semantics in-store —
 * - binding UNPINNED → the bound group's source swaps to the new take
 *   (one undo entry, persisted by the normal revision-guarded autosave);
 * - binding PINNED → the timeline is untouched; the new take waits in the
 *   take browser.
 * A take LONGER than what's placed asks first (Update & ripple / Handle
 * manually) — a background rewrite that shifts everything downstream is not
 * silent territory. Same-or-shorter takes swap silently, as before.
 * A mount-time sweep runs the same handler for every bound slot whose active
 * revision drifted while the editor was closed, so takes generated with the
 * editor unmounted land (with the same gate) on next open.
 * This also catches takes generated in Gen Space / the storyboard while the
 * editor is open — the next assemble then sees matching sources and no-ops.
 */
export function useTakeLanding(store: StoreApi<EditorStoreState>): void {
  useEffect(() => {
    const { projectId, documentId } = {
      projectId: store.getState().doc.projectId,
      documentId: store.getState().documentId
    }
    // Serialize handlers: a slow fetch for take A must never apply on top of a
    // newer take B that already landed.
    let queue: Promise<void> = Promise.resolve()
    // Unmount (timeline switch) must also cancel QUEUED work — a handler that
    // resumes after its awaits would mutate the destroyed store (edits nobody
    // persists) and rebind the slot to member ids the stored document lacks.
    let disposed = false
    const unsubscribe = window.falmm.onGenerationEvent(({ projectId: eventProject, job }) => {
      if (eventProject !== projectId) return
      if (job.state !== 'succeeded' || job.mediaKind !== 'video') return
      // attach_to_slot isn't surfaced on the job row; the fresh snapshot read
      // below is the truth — if the slot's active revision didn't change, the
      // swap no-ops on the revision equality check.
      if (job.ownerType !== 'clip' || !job.ownerId) return
      const slotId = job.ownerId
      queue = queue.then(() =>
        disposed
          ? undefined
          : handleLanding(store, projectId, documentId, slotId, () => disposed).catch((error) => {
              console.error('Failed to land generated take on the timeline', error)
              toast({
                title: "New take landed but couldn't be placed on the timeline",
                detail: 'Reopen the editor or sync to retry.',
                tone: 'error',
                sticky: true
              })
            })
      )
    })

    // Mount sweep: takes that landed while the editor was CLOSED emitted their
    // events into the void. One snapshot read finds every unpinned bound slot
    // whose active revision no longer matches the placed clip, then each goes
    // through the normal (gated) landing path.
    queue = queue.then(async () => {
      if (disposed) return
      try {
        await store.getState().refreshBindings()
        const { snapshot } = await ipc.getProjectSnapshot({ projectId })
        if (disposed) return
        const state = store.getState()
        const slotById = new Map(snapshot.clipSlots.map((slot) => [slot.id, slot]))
        const pinnedSlots = new Set(
          snapshot.assemblyBindings
            .filter((b) => b.editorDocumentId === documentId && b.pinned)
            .map((b) => b.clipSlotId)
        )
        const staleSlotIds = new Set<string>()
        for (const [clipId, info] of state.bindings.entries()) {
          if (pinnedSlots.has(info.slotId)) continue
          const clip = state.doc.timeline.clips.find((c) => c.id === clipId)
          if (!clip || clip.kind !== 'video') continue
          const slot = slotById.get(info.slotId)
          if (!slot?.activeAssetRevisionId) continue
          if (clip.source.revisionId !== slot.activeAssetRevisionId) staleSlotIds.add(info.slotId)
        }
        for (const slotId of staleSlotIds) {
          if (disposed) return
          await handleLanding(store, projectId, documentId, slotId, () => disposed).catch(
            (error) => {
              console.warn(`Failed to land take for slot ${slotId} during mount sweep`, error)
            }
          )
        }
      } catch (error) {
        // Sweep is best-effort; live events and SyncChip still cover the gap.
        console.warn('Failed to sweep landed takes on editor mount', error)
      }
    })

    return () => {
      disposed = true
      unsubscribe()
      // A dialog left open across a timeline switch must not hang its handler
      // (the disposed guard makes the resolution a no-op) or haunt the next mount.
      if (useTakeDecisionStore.getState().pending) {
        useTakeDecisionStore.getState().settle('manual')
      }
    }
  }, [store])
}

export async function handleLanding(
  store: StoreApi<EditorStoreState>,
  projectId: string,
  documentId: string,
  slotId: string,
  isDisposed: () => boolean = () => false,
  askLongerTake: (input: {
    slotId: string
    clipName: string | null
    deltaSeconds: number
  }) => Promise<TakeDecisionChoice> = (input) => useTakeDecisionStore.getState().ask(input)
): Promise<void> {
  const boundClipIds = [...store.getState().bindings.entries()]
    .filter(([, info]) => info.slotId === slotId)
    .map(([clipId]) => clipId)
  const docClipIds = new Set(store.getState().doc.timeline.clips.map((clip) => clip.id))
  const target = boundClipIds.find((clipId) => docClipIds.has(clipId))
  if (!target) return

  // The queue already wrote the take + active revision; read the fresh truth.
  const { snapshot } = await ipc.getProjectSnapshot({ projectId })
  const slot = snapshot.clipSlots.find((candidate) => candidate.id === slotId)
  const binding = snapshot.assemblyBindings.find(
    (candidate) => candidate.editorDocumentId === documentId && candidate.clipSlotId === slotId
  )
  if (!slot?.activeAssetRevisionId) return
  if (isDisposed()) return // timeline switched away while the snapshot loaded

  await store.getState().refreshBindings()
  if (binding?.pinned) return // pinned: keep the timeline; the take browser shows it

  await store.getState().refreshMediaIndex()
  const media = store.getState().mediaIndex.get(slot.activeAssetRevisionId)
  if (!media || media.durationSeconds === undefined) return
  if (isDisposed()) return // never mutate a store whose editor has unmounted
  const current = store.getState().doc.timeline.clips.find((clip) => clip.id === target)
  if (!current || current.kind === 'placeholder') {
    // Placeholder conversion needs the executor's insert semantics — leave it
    // to the next assemble rather than half-minting here.
    return
  }
  if (current.kind === 'video' && current.source.revisionId === slot.activeAssetRevisionId) return

  // Longer than what's placed → ask before rewriting the timeline. The placed
  // length is the visible truth (source duration may be unknown for the old
  // revision), so compare against clipDuration.
  const placedSeconds = clipDuration(current)
  const deltaSeconds = media.durationSeconds - placedSeconds
  if (deltaSeconds > TIMELINE_EPSILON_SECONDS) {
    const choice = await askLongerTake({ slotId, clipName: slot.name || null, deltaSeconds })
    if (isDisposed()) return // switched away while the dialog was open
    if (choice === 'manual') {
      toast({
        title: 'Timeline left unchanged',
        detail:
          'The new take is active on the slot — place it from the clip’s take browser (double-click the clip → Takes), or pin the binding to keep this cut.',
        tone: 'warning'
      })
      return
    }
  }

  const { memberIds, outcome } = swapGroupSource(store, target, slot.activeAssetRevisionId, media)
  if (outcome === 'clamped') {
    toast({
      title: 'New take was trimmed to fit',
      detail:
        'A downstream clip blocked the ripple, so the swapped take keeps the old extent. Free the space and re-place it from the take browser for the full length.',
      tone: 'warning',
      sticky: true
    })
  }
  if (memberIds.length > 0) {
    // Membership can change with the take's audio stream. The binding must
    // never name members that the durably stored document does not have.
    await store.getState().flushSave()
    const { save } = store.getState()
    if (save.dirty || save.conflict) {
      throw new Error('The take was not rebound because the timeline is not saved')
    }
    if (isDisposed()) return
    await ipc.projectCommand({
      projectId,
      command: {
        type: 'assembly.bind',
        editorDocumentId: documentId,
        clipSlotId: slotId,
        timelineItemIds: memberIds,
        pinned: binding?.pinned ?? false
      }
    })
    await store.getState().refreshBindings()
  }
}
