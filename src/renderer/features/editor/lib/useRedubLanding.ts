import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import { toast } from '../../../ui/kit/Toast'
import type { EditorStoreState } from '../store/types'
import { placeFinishedRedubs, toastRedubPlacement } from './insertRedub'

/**
 * Redub landing while the editor is OPEN, plus a mount-time sweep for batches
 * that finished while it was closed — same serialized-queue/disposed
 * discipline as useDisassemblyLanding. placed_at keeps every path idempotent
 * (user-deleted redub clips stay deleted).
 */
export function useRedubLanding(store: StoreApi<EditorStoreState>): void {
  useEffect(() => {
    const projectId = store.getState().doc.projectId
    let queue: Promise<void> = Promise.resolve()
    let disposed = false

    const land = async (): Promise<void> => {
      if (disposed) return
      const outcome = await placeFinishedRedubs(store, projectId, () => disposed)
      toastRedubPlacement(outcome)
    }

    const enqueue = (work: () => Promise<void>): void => {
      queue = queue.then(() => (disposed ? undefined : work().catch(() => undefined)))
    }

    const unsubscribe = window.falmm.onAudioRedubEvent((event) => {
      if (event.projectId !== projectId) return
      if (event.phase === 'succeeded') {
        if ((event.failed ?? 0) > 0) {
          toast({
            title: 'Some lines failed to redub',
            detail: event.message ?? 'Re-run Redub to retry the failed lines.',
            tone: 'warning',
            sticky: true
          })
        }
        enqueue(land)
      } else if (event.phase === 'failed') {
        toast({
          title: 'Redub failed',
          detail: event.message ?? 'Unknown error — try again from the Redub button.',
          tone: 'error'
        })
      }
    })

    // Mount sweep: place finished-but-unplaced redubs for this timeline.
    enqueue(land)

    return () => {
      disposed = true
      unsubscribe()
    }
  }, [store])
}
