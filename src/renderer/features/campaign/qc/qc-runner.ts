/**
 * Renderer-driven advisory QC runner. For every master/deliverable whose head
 * revision has no QC record yet, render exactly what the user would see
 * (statics: one frame; videos: three moments) through the same WebGPU path as
 * the previews and submit the PNGs to main, which asks the vision model and
 * records the verdict (and any bounded auto-fix). Serialized, one at a time,
 * deduped per (document, revision); a document that changed while it was
 * being rendered is skipped (its new head is picked up next). Failures are
 * not retried here — main records an 'error' verdict once.
 */
import { useEffect } from 'react'
import type { DeliverableView } from '@shared/campaign/domain'
import type { CampaignComposition } from '@shared/campaign/composition'
import { ipc } from '../../../lib/ipc'
import type { CampaignRenderer } from '../render/campaign-renderer'
import { useCampaignStore } from '../campaignStore'

/** Longest side sent to the vision model (keeps small text honest, uploads light). */
const MAX_SIDE = 1400

function frameTimes(doc: CampaignComposition): number[] {
  if (doc.output.kind !== 'video') return [0]
  const d = doc.output.duration
  return [0.2, 0.5, 0.92].map((f) => Math.round(d * f * 10) / 10)
}

export class QcRunner {
  private readonly done = new Set<string>()
  private queue: DeliverableView[] = []
  private running = false
  private disposed = false

  constructor(
    private readonly projectId: string,
    private readonly renderer: CampaignRenderer
  ) {}

  dispose(): void {
    this.disposed = true
    this.queue = []
  }

  /** Called with the latest board state; enqueues heads awaiting a check. */
  sync(deliverables: DeliverableView[]): void {
    if (this.disposed) return
    const waiting = deliverables
      .filter((d) => d.qc?.pending && !this.done.has(`${d.documentId}:${d.headRevision}`))
      // Masters first: they are what the user reviews before anything derives.
      .sort((a, b) => Number(b.isMaster) - Number(a.isMaster))
    this.queue = waiting
    void this.pump()
  }

  private async pump(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (!this.disposed && this.queue.length) {
        const next = this.queue.shift()!
        const key = `${next.documentId}:${next.headRevision}`
        if (this.done.has(key)) continue
        this.done.add(key)
        try {
          await this.check(next)
        } catch (error) {
          console.warn('[campaign-qc] check failed', key, error)
        }
      }
    } finally {
      this.running = false
    }
  }

  private async check(view: DeliverableView): Promise<void> {
    const { doc, revision } = await ipc.campaignGetDocument({ projectId: this.projectId, documentId: view.documentId })
    if (revision !== view.headRevision) return // changed meanwhile; the new head gets its own turn
    // HyperFrames design documents render in an iframe, not this WebGPU path:
    // not checked yet (the UI shows "QC not run", never a pass).
    if (doc.design) return
    const images: Array<{ label: string; mime: 'image/png'; bytes: Uint8Array<ArrayBuffer> }> = []
    const scale = Math.min(1, MAX_SIDE / Math.max(doc.output.width, doc.output.height))
    for (const t of frameTimes(doc)) {
      if (this.disposed) return
      const { image } = await this.renderer.capture(doc, t)
      const frame = new OffscreenCanvas(image.width, image.height)
      frame.getContext('2d')?.putImageData(image, 0, 0)
      const small = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)))
      const ctx = small.getContext('2d')
      if (!ctx) continue
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(frame, 0, 0, small.width, small.height)
      const blob = await small.convertToBlob({ type: 'image/png' })
      images.push({
        label: `App render · ${view.label} · r${revision}${doc.output.kind === 'video' ? ` · frame at ${t.toFixed(1)}s of ${doc.output.duration}s` : ' · still'} (full ${doc.output.width}×${doc.output.height} frame, shown at ${small.width}×${small.height})`,
        mime: 'image/png',
        bytes: new Uint8Array(await blob.arrayBuffer())
      })
    }
    if (this.disposed || images.length === 0) return
    await ipc.campaignQcSubmit({ projectId: this.projectId, documentId: view.documentId, revision, images })
  }
}

/** One runner per open campaign window, alive while the renderer is ready. */
export function useQcRunner(projectId: string, renderer: CampaignRenderer | null): void {
  useEffect(() => {
    if (!renderer) return
    const runner = new QcRunner(projectId, renderer)
    runner.sync(useCampaignStore.getState().state?.deliverables ?? [])
    const unsubscribe = useCampaignStore.subscribe((s, prev) => {
      if (s.state?.deliverables !== prev.state?.deliverables) runner.sync(s.state?.deliverables ?? [])
    })
    return () => {
      unsubscribe()
      runner.dispose()
    }
  }, [projectId, renderer])
}
