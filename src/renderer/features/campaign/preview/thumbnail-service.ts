/**
 * Thumbnail pipeline for campaign previews: fetch the immutable document
 * revision, capture one frame through the CampaignRenderer (the only pixel
 * path), downscale, and hand out object URLs. Work runs one item at a time;
 * results are cached by content hash + revision + time and URLs are revoked on
 * eviction or disposal.
 */
import { brandFontSignature } from '../render/campaign-fonts'
import type { CampaignComposition } from '@shared/campaign/composition'
import { ipc } from '../../../lib/ipc'
import type { CampaignRenderer } from '../render/campaign-renderer'

export interface FetchedDocument {
  doc: CampaignComposition
  revision: number
  contentHash: string
}

export interface ThumbnailResult {
  url: string
  missingFonts: string[]
  width: number
  height: number
}

const MAX_ENTRIES = 160
const MAX_EDGE = 640

/** Representative frame: show a completed end card when one exists. */
export function thumbnailTime(doc: CampaignComposition): number {
  if (doc.output.kind !== 'video') return 0
  const duration = doc.output.duration
  const endCard = doc.layers.find(
    (layer) => layer.timing && (layer.id === 'headline-outro' || /end card|lockup/i.test(layer.name))
  )
  if (endCard?.timing) {
    return Math.max(
      endCard.timing.start,
      Math.min(endCard.timing.start + 1.5, endCard.timing.end - 0.1, duration - 0.1)
    )
  }
  return duration * 0.6
}

export class ThumbnailService {
  private readonly docs = new Map<string, Promise<FetchedDocument>>()
  private readonly thumbs = new Map<string, ThumbnailResult>()
  private readonly pending = new Map<string, Promise<ThumbnailResult>>()
  private chain: Promise<unknown> = Promise.resolve()
  private disposed = false
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly projectId: string,
    private readonly renderer: CampaignRenderer
  ) {}

  /** Revisions are immutable, so a (documentId, revision) fetch caches forever. */
  getDocument(documentId: string, revision?: number): Promise<FetchedDocument> {
    if (revision === undefined) {
      return ipc.campaignGetDocument({ projectId: this.projectId, documentId })
    }
    const key = `${documentId}@${revision}`
    let p = this.docs.get(key)
    if (!p) {
      p = ipc.campaignGetDocument({ projectId: this.projectId, documentId, revision })
      p.catch(() => this.docs.delete(key))
      this.docs.set(key, p)
    }
    return p
  }

  /** Fires after each capture: the shared compositor canvas was just redrawn. */
  onCaptured(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  peek(fetched: FetchedDocument, t: number): ThumbnailResult | undefined {
    return this.thumbs.get(this.key(fetched, t))
  }

  thumbnail(fetched: FetchedDocument, t: number): Promise<ThumbnailResult> {
    const key = this.key(fetched, t)
    const hit = this.thumbs.get(key)
    if (hit) {
      // LRU touch.
      this.thumbs.delete(key)
      this.thumbs.set(key, hit)
      return Promise.resolve(hit)
    }
    const inflight = this.pending.get(key)
    if (inflight) return inflight
    const job = this.chain.then(() => this.capture(fetched, t))
    this.chain = job.catch(() => undefined)
    this.pending.set(key, job)
    job.then(
      (result) => {
        this.pending.delete(key)
        if (this.disposed) {
          URL.revokeObjectURL(result.url)
          return
        }
        this.store(key, result)
      },
      () => this.pending.delete(key)
    )
    return job
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.thumbs.values()) URL.revokeObjectURL(entry.url)
    this.thumbs.clear()
    this.docs.clear()
    this.listeners.clear()
  }

  private key(fetched: FetchedDocument, t: number): string {
    return `${fetched.doc.id}|${fetched.contentHash}|${fetched.revision}|${t.toFixed(3)}|${brandFontSignature()}`
  }

  private store(key: string, result: ThumbnailResult): void {
    this.thumbs.set(key, result)
    while (this.thumbs.size > MAX_ENTRIES) {
      const oldest = this.thumbs.keys().next().value
      if (oldest === undefined) break
      const evicted = this.thumbs.get(oldest)
      this.thumbs.delete(oldest)
      if (evicted) URL.revokeObjectURL(evicted.url)
    }
  }

  private async capture(fetched: FetchedDocument, t: number): Promise<ThumbnailResult> {
    if (this.disposed) throw new Error('Preview closed')
    const { image, missingFonts } = await this.renderer.capture(fetched.doc, t)
    for (const listener of this.listeners) listener()
    const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height))
    const width = Math.max(1, Math.round(image.width * scale))
    const height = Math.max(1, Math.round(image.height * scale))
    const full = document.createElement('canvas')
    full.width = image.width
    full.height = image.height
    const fullCtx = full.getContext('2d')
    if (!fullCtx) throw new Error('Could not draw the preview')
    fullCtx.putImageData(image, 0, 0)
    const small = document.createElement('canvas')
    small.width = width
    small.height = height
    const ctx = small.getContext('2d')
    if (!ctx) throw new Error('Could not draw the preview')
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(full, 0, 0, width, height)
    const blob = await new Promise<Blob | null>((resolve) => small.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('Could not encode the preview')
    return { url: URL.createObjectURL(blob), missingFonts, width, height }
  }
}
