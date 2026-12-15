/**
 * Decoded still cache for image clips (RF-EDIT W8). Images come over
 * `falmm-media://` like every other revision but never touch the mediabunny
 * decoder — one fetch + createImageBitmap per revision, drawn into an
 * OffscreenCanvas (the compositor's required upload source).
 */
const MAX_STILLS = 24

export class StillCache {
  private stills = new Map<string, Promise<OffscreenCanvas | null>>()

  constructor(private readonly urlFor: (revisionId: string) => string) {}

  getStill(revisionId: string): Promise<OffscreenCanvas | null> {
    const cached = this.stills.get(revisionId)
    if (cached) return cached
    if (this.stills.size >= MAX_STILLS) {
      const oldest = this.stills.keys().next().value
      if (oldest !== undefined) this.stills.delete(oldest)
    }
    const loading = (async (): Promise<OffscreenCanvas | null> => {
      const response = await fetch(this.urlFor(revisionId))
      if (!response.ok) throw new Error(`still fetch failed: ${response.status}`)
      const bitmap = await createImageBitmap(await response.blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
      return canvas
    })().catch((error) => {
      // Loud + retryable: the next frame re-fetches instead of caching failure.
      console.warn(`[preview-engine] still decode failed for ${revisionId}:`, error)
      this.stills.delete(revisionId)
      return null
    })
    this.stills.set(revisionId, loading)
    return loading
  }

  clearAll(): void {
    this.stills.clear()
  }
}
