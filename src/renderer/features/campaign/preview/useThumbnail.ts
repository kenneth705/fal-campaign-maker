import { useEffect, useState } from 'react'
import { useCampaignRenderer } from './RendererProvider'
import { thumbnailTime, type ThumbnailResult } from './thumbnail-service'
import { errorText } from '../lib/errors'

export type ThumbnailState =
  | { kind: 'pending' }
  | { kind: 'ready'; result: ThumbnailResult }
  | { kind: 'error'; message: string }
  | { kind: 'unavailable'; reason: string }

/**
 * Captured still of one exact document revision. `skip` (HyperFrames design
 * documents, or while that is still unknown) avoids a WebGPU capture.
 */
export function useThumbnail(documentId: string, revision: number, skip = false): ThumbnailState {
  const status = useCampaignRenderer()
  const [state, setState] = useState<ThumbnailState>({ kind: 'pending' })

  useEffect(() => {
    if (skip) {
      setState({ kind: 'pending' })
      return
    }
    if (status.kind === 'unavailable') {
      setState({ kind: 'unavailable', reason: status.reason })
      return
    }
    if (status.kind !== 'ready') {
      setState({ kind: 'pending' })
      return
    }
    let live = true
    setState({ kind: 'pending' })
    const { thumbnails } = status
    thumbnails
      .getDocument(documentId, revision)
      .then((fetched) => thumbnails.thumbnail(fetched, thumbnailTime(fetched.doc)))
      .then(
        (result) => {
          if (live) setState({ kind: 'ready', result })
        },
        (error: unknown) => {
          if (live) setState({ kind: 'error', message: errorText(error) })
        }
      )
    return () => {
      live = false
    }
  }, [status, documentId, revision, skip])

  return state
}
