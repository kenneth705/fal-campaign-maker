/**
 * "What the user is looking at", for the agent: renders of the tiles in view
 * through the same WebGPU path as the previews. Videos become a strip of
 * frames across time so motion problems (a broken triangle mid-animation, a
 * late logo) are visible to a vision model, not just the first frame.
 */
import type { DeliverableView } from '@shared/campaign/domain'
import type { CampaignComposition } from '@shared/campaign/composition'
import { ipc } from '../../../lib/ipc'
import type { CampaignRenderer } from '../render/campaign-renderer'
import type { ChatImage } from '../campaignStore'

const SHEET_HEIGHT = 720

function frameTimes(doc: CampaignComposition): number[] {
  if (doc.output.kind !== 'video') return [0]
  const d = doc.output.duration
  return [0.15, 0.5, 0.9].map((f) => Math.round(d * f * 10) / 10)
}

/** One labelled image per frame (videos: several moments), so the vision
 *  model never confuses frame boundaries with the ad's own edges. */
export async function renderViews(
  renderer: CampaignRenderer,
  projectId: string,
  view: DeliverableView
): Promise<ChatImage[]> {
  const { doc, revision } = await ipc.campaignGetDocument({ projectId, documentId: view.documentId })
  if (doc.design) {
    // HyperFrames design documents have no WebGPU layers (layers: []), so the
    // compositor would hand the agent a blank frame: use the HTML capture.
    const shot = await ipc.campaignDesignThumbnail({ projectId, documentId: view.documentId, revision, maxEdge: 1024 })
    const blob = new Blob([shot.bytes as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
    return [
      {
        name: `App render · ${view.label} · r${revision} · ${doc.output.kind === 'video' ? 'settled end frame of the video' : 'still'} (full ${doc.output.width}×${doc.output.height} frame)`,
        mime: 'image/jpeg',
        bytes: shot.bytes,
        previewUrl: URL.createObjectURL(blob),
        source: 'app'
      }
    ]
  }
  const times = frameTimes(doc)
  const scale = Math.min(1, SHEET_HEIGHT / doc.output.height)
  const out: ChatImage[] = []
  for (const t of times) {
    const { image } = await renderer.capture(doc, t)
    const frame = new OffscreenCanvas(image.width, image.height)
    frame.getContext('2d')?.putImageData(image, 0, 0)
    const small = new OffscreenCanvas(Math.round(image.width * scale), Math.round(image.height * scale))
    small.getContext('2d')?.drawImage(frame, 0, 0, small.width, small.height)
    const blob = await small.convertToBlob({ type: 'image/png' })
    out.push({
      name: `App render · ${view.label} · r${revision}${doc.output.kind === 'video' ? ` · frame at ${t.toFixed(1)}s of ${doc.output.duration}s` : ' · still'} (full ${doc.output.width}×${doc.output.height} frame)`,
      mime: 'image/png',
      bytes: new Uint8Array(await blob.arrayBuffer()),
      previewUrl: URL.createObjectURL(blob),
      source: 'app'
    })
  }
  return out
}

/** Legacy single-image sheet (QA hook): frames joined left→right. */
export async function renderSheet(renderer: CampaignRenderer, projectId: string, view: DeliverableView): Promise<ChatImage> {
  const frames = await renderViews(renderer, projectId, view)
  const bitmaps = await Promise.all(frames.map((f) => createImageBitmap(new Blob([f.bytes], { type: 'image/png' }))))
  const w = bitmaps.reduce((a, b) => a + b.width + 8, -8)
  const h = Math.max(...bitmaps.map((b) => b.height))
  const sheet = new OffscreenCanvas(Math.max(1, w), Math.max(1, h))
  const ctx = sheet.getContext('2d')
  let x = 0
  for (const b of bitmaps) {
    ctx?.drawImage(b, x, 0)
    x += b.width + 8
  }
  for (const f of frames) URL.revokeObjectURL(f.previewUrl)
  const blob = await sheet.convertToBlob({ type: 'image/png' })
  return { name: frames[0]?.name ?? view.label, mime: 'image/png', bytes: new Uint8Array(await blob.arrayBuffer()), previewUrl: URL.createObjectURL(blob), source: 'app' }
}

/** Tiles in view: the selection, else the masters (max 3). */
export function tilesInView(deliverables: DeliverableView[], selection: string[]): DeliverableView[] {
  const selected = deliverables.filter((d) => selection.includes(d.id))
  const pick = selected.length ? selected : deliverables.filter((d) => d.isMaster)
  return pick.slice(0, 3)
}
