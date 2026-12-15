/**
 * Read-only design QA lab (dev/QA harness only, like `window.__campaignQa`).
 *
 * Renders `buildComposition` outputs through the REAL CampaignRenderer (the
 * single WebGPU picture path) from media/font bytes handed in by the harness,
 * so layout arrangements can be looked at without standing up a campaign.
 * No IPC, no privileged access, no persistence: pixels out only. It takes the
 * compositor lease for the duration of one call and releases it, so it must
 * not be called while a campaign preview is open (it throws if it is).
 */
import { buildComposition, type BuildOptions as LayoutOptions, type BuildTarget, type CreativeContent } from '@shared/campaign/layout'
import { CampaignRenderer } from '../render/campaign-renderer'

interface LabFont {
  family: string
  /** CSS weight or range ('300 900'). */
  weight: string
  b64: string
}

interface LabJob {
  name: string
  content: CreativeContent
  target: BuildTarget
  options?: LayoutOptions
}

interface LabRequest {
  fonts: LabFont[]
  media: Record<string, string>
  jobs: LabJob[]
}

const SCHEME = 'qa-lab://'

function fromB64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function toB64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

async function loadFonts(fonts: LabFont[]): Promise<void> {
  for (const f of fonts) {
    const face = new FontFace(f.family, fromB64(f.b64).buffer, { weight: f.weight, style: 'normal' })
    await face.load()
    document.fonts.add(face)
  }
}

async function render(req: LabRequest): Promise<Array<{ name: string; png: string; layers: unknown }>> {
  await loadFonts(req.fonts)
  const originalFetch = window.fetch
  // Media come from the harness as bytes; answer the renderer's still fetches in-page.
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith(SCHEME)) {
      const b64 = req.media[url.slice(SCHEME.length)]
      if (!b64) return new Response(null, { status: 404 })
      return new Response(new Blob([fromB64(b64)]), { status: 200 })
    }
    return originalFetch(input, init)
  }
  const renderer = new CampaignRenderer((rev) => `${SCHEME}${rev}`)
  const out: Array<{ name: string; png: string; layers: unknown }> = []
  try {
    await renderer.attach()
    for (const job of req.jobs) {
      const doc = buildComposition(job.content, job.target, job.options)
      const { image, textLayouts } = await renderer.capture(doc, 0)
      const canvas = new OffscreenCanvas(image.width, image.height)
      canvas.getContext('2d')?.putImageData(image, 0, 0)
      const blob = await canvas.convertToBlob({ type: 'image/png' })
      out.push({
        name: job.name,
        png: toB64(new Uint8Array(await blob.arrayBuffer())),
        layers: { arrangement: doc.arrangement, lines: Object.fromEntries(Object.entries(textLayouts).map(([k, v]) => [k, v.lines])) }
      })
    }
  } finally {
    renderer.dispose()
    window.fetch = originalFetch
  }
  return out
}

/** Advance widths (px at 1000px) of each char — calibrates the shared text estimate. */
async function measure(req: { fonts: LabFont[]; family: string; weight: number; chars: string }): Promise<number[]> {
  await loadFonts(req.fonts)
  await document.fonts.load(`${req.weight} 1000px "${req.family}"`)
  const ctx = new OffscreenCanvas(1, 1).getContext('2d')!
  ctx.font = `${req.weight} 1000px "${req.family}"`
  return [...req.chars].map((c) => Math.round(ctx.measureText(c).width))
}

/** Contact sheet for review only (QA evidence, never a deliverable). */
async function sheet(req: { pngs: string[]; height: number; gap: number }): Promise<string> {
  const bitmaps = await Promise.all(req.pngs.map((p) => createImageBitmap(new Blob([fromB64(p)], { type: 'image/png' }))))
  const scaled = bitmaps.map((b) => {
    const k = Math.min(req.height / b.height, (req.height * 2.4) / b.width)
    return { b, w: Math.round(b.width * k), h: Math.round(b.height * k) }
  })
  const width = scaled.reduce((a, s) => a + s.w + req.gap, req.gap)
  const canvas = new OffscreenCanvas(width, req.height + req.gap * 2)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#777777'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  let x = req.gap
  for (const s of scaled) {
    ctx.drawImage(s.b, x, req.gap + (req.height - s.h) / 2, s.w, s.h)
    x += s.w + req.gap
  }
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  return toB64(new Uint8Array(await blob.arrayBuffer()))
}

export function installDesignLab(): void {
  ;(window as unknown as { __campaignDesignLab?: unknown }).__campaignDesignLab = { render, measure, sheet }
}
