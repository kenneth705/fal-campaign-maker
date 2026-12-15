import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import { toast } from '../../../ui/kit/Toast'
import { ipc } from '../../../lib/ipc'
import type { EditorStoreState } from '../store/types'
import { placeFinishedDisassembly } from './insertDisassembly'

/**
 * Disassembly landing while the editor is OPEN, plus the mount-time sweep for
 * runs that finished while the editor was closed: succeeded + never-placed
 * disassemblies whose source take is on this timeline get placed exactly once
 * (placed_at guards re-insertion — user-deleted stems stay deleted).
 * Same serialized-queue/disposed discipline as useTakeLanding: a slow fetch
 * must never apply on top of newer work or mutate an unmounted store.
 */
export function useDisassemblyLanding(store: StoreApi<EditorStoreState>): void {
  useEffect(() => {
    const projectId = store.getState().doc.projectId
    let queue: Promise<void> = Promise.resolve()
    let disposed = false

    const land = async (revisionId: string): Promise<void> => {
      if (disposed) return
      const placement = await placeFinishedDisassembly(
        store,
        projectId,
        revisionId,
        () => disposed
      )
      if (placement === 'not-ready' || placement === 'already-placed') return
      if (placement === 'placed') {
        toast({
          title: 'Audio disassembled',
          detail: 'Dialogue, music and SFX stems are on the timeline — dialogue is cut per line.',
          tone: 'success'
        })
      } else if (placement === 'overlap') {
        toast({
          title: 'Stems not placed',
          detail: 'The stem tracks are occupied at that spot — clear them and disassemble again.',
          tone: 'warning',
          sticky: true
        })
      } else if (placement === 'missing-stems') {
        toast({
          title: 'Stems not placed',
          detail: 'The disassembled stems are missing from the library — re-run Disassemble.',
          tone: 'warning'
        })
      }
      // 'no-video': the take isn't on this timeline — stay unplaced, no noise;
      // the mount sweep of whichever timeline holds it will place it.
    }

    const enqueue = (work: () => Promise<void>): void => {
      queue = queue.then(() => (disposed ? undefined : work().catch(() => undefined)))
    }

    const unsubscribe = window.falmm.onAudioDisassemblyEvent((event) => {
      if (event.projectId !== projectId) return
      if (event.phase === 'succeeded') {
        enqueue(() => land(event.revisionId))
      } else if (event.phase === 'failed') {
        toast({
          title: 'Audio disassembly failed',
          detail: event.message ?? 'Unknown error — try again from the clip menu.',
          tone: 'error'
        })
      }
    })

    // Mount sweep: place finished-but-unplaced runs for takes on this timeline.
    enqueue(async () => {
      const { disassemblies } = await ipc.listAudioDisassemblies({ projectId })
      const revisionsInDoc = new Set(
        store
          .getState()
          .doc.timeline.clips.flatMap((clip) =>
            clip.kind === 'video' ? [clip.source.revisionId] : []
          )
      )
      for (const disassembly of disassemblies) {
        if (disassembly.state !== 'succeeded' || disassembly.placedAt !== null) continue
        if (!revisionsInDoc.has(disassembly.sourceRevisionId)) continue
        if (disposed) return
        await land(disassembly.sourceRevisionId)
      }
    })

    return () => {
      disposed = true
      unsubscribe()
    }
  }, [store])
}
