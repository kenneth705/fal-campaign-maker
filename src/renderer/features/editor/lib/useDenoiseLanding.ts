import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import type { AudioDenoiseRun } from '@shared/domain/audio-denoise'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit/Toast'
import type { EditorStoreState } from '../store/types'
import { insertDenoise } from './insertDenoise'

export function useDenoiseLanding(store: StoreApi<EditorStoreState>): void {
  useEffect(() => {
    const { projectId } = store.getState().doc
    const documentId = store.getState().documentId
    let queue: Promise<void> = Promise.resolve()
    let disposed = false

    const land = async (run: AudioDenoiseRun): Promise<void> => {
      if (disposed) return
      try {
        const outcome = await insertDenoise(store, run, () => disposed)
        if (disposed) return
        if (outcome === 'placed') {
          toast({
            title: 'Cleaned audio placed',
            detail: 'The original clip is muted on its track — unmute it to A/B.',
            tone: 'success'
          })
        } else {
          toast({
            title: 'Cleaned audio not placed',
            detail: 'The original clip is no longer on this timeline.',
            tone: 'warning',
            sticky: true
          })
        }
      } catch (error) {
        if (disposed) return
        toast({
          title: 'Cleaned audio not placed',
          detail: error instanceof Error ? error.message : String(error),
          tone: 'warning',
          sticky: true
        })
      }
    }

    const enqueue = (work: () => Promise<void>): void => {
      queue = queue.then(async () => {
        if (disposed) return
        try {
          await work()
        } catch (error) {
          if (disposed) return
          toast({
            title: 'Could not check cleaned audio',
            detail: error instanceof Error ? error.message : String(error),
            tone: 'warning',
            sticky: true
          })
        }
      })
    }

    const unsubscribe = window.falmm.onAudioDenoiseEvent((event) => {
      if (event.projectId !== projectId || event.run.editorDocumentId !== documentId) return
      if (event.phase === 'succeeded') {
        enqueue(() => land(event.run))
      } else if (event.phase === 'failed') {
        toast({
          title: 'Audio cleanup failed',
          detail: event.run.errorMessage ?? 'The denoiser did not return usable audio.',
          tone: 'error'
        })
      }
    })

    enqueue(async () => {
      const { runs } = await ipc.listAudioDenoiseRuns({ projectId })
      for (const run of runs) {
        if (
          disposed ||
          run.editorDocumentId !== documentId ||
          run.state !== 'succeeded' ||
          run.placedAt !== null
        ) {
          continue
        }
        await land(run)
      }
    })

    return () => {
      disposed = true
      unsubscribe()
    }
  }, [store])
}
