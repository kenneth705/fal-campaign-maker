import { useEffect, useState } from 'react'
import { ipc } from '../lib/ipc'
import { toast } from '../ui/kit'
import { documentCoordinator } from '../features/editor/store/documentCoordinator'

export function useCloseRequest(): boolean {
  const [closing, setClosing] = useState(false)
  useEffect(() => {
    let lease: { release: () => void } | null = null
    const release = (): void => {
      lease?.release()
      lease = null
    }
    const off = window.falmm.onCloseRequested(({ requestId }) => {
      setClosing(true)
      void (async () => {
        try {
          lease = await documentCoordinator.beginExit()
          await ipc.resolveCloseRequest({ requestId, saved: true })
        } catch (error) {
          release()
          setClosing(false)
          toast({
            title: 'The window is staying open',
            detail: error instanceof Error ? error.message : String(error),
            tone: 'error'
          })
          await ipc.resolveCloseRequest({ requestId, saved: false })
        }
      })().catch(() => {
        release()
        setClosing(false)
      })
    })
    const offDeferred = window.falmm.onCloseDeferred(({ message }) => {
      release()
      setClosing(false)
      toast({ title: 'The window is staying open', detail: message, tone: 'error' })
    })
    return () => {
      off()
      offDeferred()
      release()
    }
  }, [])
  return closing
}
