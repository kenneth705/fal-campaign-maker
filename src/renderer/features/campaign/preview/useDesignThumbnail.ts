import { useEffect, useState } from 'react'
import { ipc } from '../../../lib/ipc'
import { errorText } from '../lib/errors'

export type DesignThumbState =
  | { kind: 'pending' }
  | { kind: 'ready'; url: string; failedFonts: string[] }
  | { kind: 'error'; message: string }

/** Object URLs of captured design-doc stills, per immutable revision (never revoked: tiny, reused). */
const urls = new Map<string, { url: string; failedFonts: string[] }>()
const inflight = new Map<string, Promise<{ url: string; failedFonts: string[] }>>()

function load(projectId: string, documentId: string, revision: number, maxEdge: number) {
  const key = `${projectId}|${documentId}|${revision}|${maxEdge}`
  const hit = urls.get(key)
  if (hit) return Promise.resolve(hit)
  let job = inflight.get(key)
  if (!job) {
    job = ipc
      .campaignDesignThumbnail({ projectId, documentId, revision, maxEdge })
      .then((r) => {
        const value = { url: URL.createObjectURL(new Blob([r.bytes], { type: 'image/jpeg' })), failedFonts: r.failedFonts }
        urls.set(key, value)
        return value
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, job)
  }
  return job
}

/**
 * Settled static frame of a HyperFrames design document, captured once in
 * main (hidden Chromium window) and cached — instead of a live iframe per tile.
 */
export function useDesignThumbnail(projectId: string | null, documentId: string, revision: number, enabled: boolean, maxEdge = 640): DesignThumbState {
  const [state, setState] = useState<DesignThumbState>({ kind: 'pending' })
  useEffect(() => {
    if (!enabled || !projectId) {
      setState({ kind: 'pending' })
      return
    }
    let live = true
    const key = `${projectId}|${documentId}|${revision}|${maxEdge}`
    const hit = urls.get(key)
    setState(hit ? { kind: 'ready', ...hit } : { kind: 'pending' })
    if (hit) return
    load(projectId, documentId, revision, maxEdge).then(
      (r) => live && setState({ kind: 'ready', ...r }),
      (error: unknown) => live && setState({ kind: 'error', message: errorText(error) })
    )
    return () => {
      live = false
    }
  }, [projectId, documentId, revision, enabled, maxEdge])
  return state
}
