/**
 * `falmm-media://comp/<projectId>/<documentId>/<revision>?mode=&family=&placement=`
 * — the compiled HyperFrames preview of one exact document revision. Shared
 * by the main protocol route (parse) and the renderer player (build). Pure.
 */
import { DESIGN_FAMILIES, type DesignFamily } from './design'

export interface CompositionRequest {
  projectId: string
  documentId: string
  revision: number
  mode: 'static' | 'video'
  family?: DesignFamily
  placementId?: string
}

const SEGMENT = /^[A-Za-z0-9_.-]{1,160}$/

export function compositionPreviewUrl(req: CompositionRequest): string {
  const params = new URLSearchParams({ mode: req.mode })
  if (req.family) params.set('family', req.family)
  if (req.placementId) params.set('placement', req.placementId)
  return `falmm-media://comp/${encodeURIComponent(req.projectId)}/${encodeURIComponent(req.documentId)}/${req.revision}?${params.toString()}`
}

/** Null for anything that is not a well-formed comp URL. */
export function parseCompositionUrl(raw: string): CompositionRequest | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'falmm-media:' || url.hostname !== 'comp') return null
  const segments = url.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return ''
    }
  })
  if (segments.length !== 3) return null
  const [projectId, documentId, rev] = segments as [string, string, string]
  if (!SEGMENT.test(projectId) || !SEGMENT.test(documentId) || !/^[1-9]\d{0,8}$/.test(rev)) return null
  const mode = url.searchParams.get('mode') ?? 'video'
  if (mode !== 'static' && mode !== 'video') return null
  const family = url.searchParams.get('family')
  if (family !== null && !(DESIGN_FAMILIES as readonly string[]).includes(family)) return null
  const placement = url.searchParams.get('placement')
  if (placement !== null && !SEGMENT.test(placement)) return null
  return {
    projectId,
    documentId,
    revision: Number(rev),
    mode,
    ...(family ? { family: family as DesignFamily } : {}),
    ...(placement ? { placementId: placement } : {})
  }
}
