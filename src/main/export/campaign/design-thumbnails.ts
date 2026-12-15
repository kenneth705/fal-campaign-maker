/**
 * Cached JPEG thumbnails of HyperFrames design documents (settled static
 * frame), captured by the hidden capture window instead of one live iframe
 * per tile. Revisions are immutable, so the key (project, document, revision,
 * family, edge) never goes stale; concurrent requests share one capture.
 */
import type { CompositionRequest } from '@shared/campaign/comp-url'
import type { HtmlCaptureService } from './html-capture'

export interface DesignThumbnailRequest {
  projectId: string
  documentId: string
  revision: number
  family?: CompositionRequest['family']
  placementId?: string
  maxEdge: number
}

export interface DesignThumbnail {
  bytes: Uint8Array<ArrayBuffer>
  width: number
  height: number
  failedFonts: string[]
}

const MAX_ENTRIES = 240

export class DesignThumbnailService {
  private readonly cache = new Map<string, DesignThumbnail>()
  private readonly inflight = new Map<string, Promise<DesignThumbnail>>()

  constructor(private readonly capture: Pick<HtmlCaptureService, 'captureFrame'>) {}

  static key(r: DesignThumbnailRequest): string {
    return [r.projectId, r.documentId, r.revision, r.family ?? '', r.placementId ?? '', Math.round(r.maxEdge)].join('|')
  }

  async get(r: DesignThumbnailRequest): Promise<DesignThumbnail> {
    const key = DesignThumbnailService.key(r)
    const hit = this.cache.get(key)
    if (hit) {
      this.cache.delete(key)
      this.cache.set(key, hit)
      return hit
    }
    const pending = this.inflight.get(key)
    if (pending) return pending
    const job = this.capture
      .captureFrame({
        projectId: r.projectId,
        documentId: r.documentId,
        revision: r.revision,
        mode: 'static',
        t: 0,
        format: 'jpeg',
        quality: 86,
        maxEdge: r.maxEdge,
        ...(r.family ? { family: r.family } : {}),
        ...(r.placementId ? { placementId: r.placementId } : {})
      })
      .then((frame) => {
        const thumb: DesignThumbnail = { bytes: new Uint8Array(frame.bytes), width: frame.width, height: frame.height, failedFonts: frame.failedFonts }
        this.cache.set(key, thumb)
        while (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!)
        return thumb
      })
      .finally(() => this.inflight.delete(key))
    this.inflight.set(key, job)
    return job
  }
}
