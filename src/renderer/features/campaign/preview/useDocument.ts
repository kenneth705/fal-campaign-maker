import { useEffect, useState } from 'react'
import { useCampaignRenderer } from './RendererProvider'
import type { FetchedDocument } from './thumbnail-service'
import { errorText } from '../lib/errors'
import { ipc } from '../../../lib/ipc'

export type DocumentState =
  | { kind: 'loading' }
  | { kind: 'ready'; fetched: FetchedDocument }
  | { kind: 'error'; message: string }

/** One exact document revision (cached through the thumbnail service when available). */
export function useDocument(
  projectId: string,
  documentId: string,
  revision: number
): DocumentState {
  const status = useCampaignRenderer()
  const thumbnails = status.kind === 'ready' ? status.thumbnails : null
  const [state, setState] = useState<DocumentState>({ kind: 'loading' })

  useEffect(() => {
    let live = true
    setState({ kind: 'loading' })
    const request = thumbnails
      ? thumbnails.getDocument(documentId, revision)
      : ipc.campaignGetDocument({ projectId, documentId, revision })
    request.then(
      (fetched) => live && setState({ kind: 'ready', fetched }),
      (e: unknown) => live && setState({ kind: 'error', message: errorText(e) })
    )
    return () => {
      live = false
    }
  }, [thumbnails, projectId, documentId, revision])

  return state
}
