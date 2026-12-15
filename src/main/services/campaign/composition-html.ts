/**
 * Compiled HyperFrames preview HTML for one exact campaign document revision
 * (`falmm-media://comp/...`, see `@shared/campaign/comp-url`). Loads the
 * immutable revision body, compiles its campaign-design-v1 `design` with the
 * vendored runtime + GSAP + Campaign Maker bridge inlined, and points every
 * asset at the existing `falmm-media://` routes, which keep doing Range and
 * path authorization:
 *   media/audio → falmm-media://media/<projectId>/<revisionId>
 *   fonts       → falmm-media://brandfont/<libraryRevisionId> for brand-library
 *                 fonts, else the project media route.
 * The response carries its own strict CSP (COMPOSITION_CSP).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import type { CampaignComposition } from '@shared/campaign/composition'
import { compileDesign } from '@shared/campaign/design-compile'
import { HF_BRIDGE_JS } from '@shared/campaign/hf-bridge'
import type { CompositionRequest } from '@shared/campaign/comp-url'

/**
 * Sandboxed (opaque-origin) iframe document policy. Inline scripts/styles are
 * the compiler's own output (no model-produced code reaches them). connect-src
 * allows falmm-media: only because the runtime's Web Audio transport fetch()es
 * the <audio> sources it decodes; nothing can leave the machine.
 */
export const COMPOSITION_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src falmm-media: data: blob:',
  'media-src falmm-media: data: blob:',
  'font-src falmm-media: data: blob:',
  'connect-src falmm-media:',
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'"
].join('; ')

export interface CompositionHtmlDeps {
  /** Throws NOT_FOUND when the project is not open or the revision is unknown. */
  documentRevision(projectId: string, documentId: string, revision: number): CampaignComposition
  /** True when the id is a brand-library font revision (served by `brandfont`). */
  isBrandFont(revisionId: string): boolean
  /** Whether a media revision has an audio stream (footage / gameplay clip sound). */
  hasAudio?(projectId: string, revisionId: string): boolean
  /** Directory holding hyperframe.runtime.iife.js + gsap.min.js. */
  hyperframesDir: string
}

export function mediaUrlFor(projectId: string, revisionId: string): string {
  return `falmm-media://media/${encodeURIComponent(projectId)}/${encodeURIComponent(revisionId)}`
}

export class CompositionHtmlService {
  private vendored: { runtimeJs: string; gsapJs: string } | null = null

  constructor(private readonly deps: CompositionHtmlDeps) {}

  private vendor(): { runtimeJs: string; gsapJs: string } {
    if (!this.vendored) {
      this.vendored = {
        runtimeJs: readFileSync(join(this.deps.hyperframesDir, 'hyperframe.runtime.iife.js'), 'utf8'),
        gsapJs: readFileSync(join(this.deps.hyperframesDir, 'gsap.min.js'), 'utf8')
      }
    }
    return this.vendored
  }

  html(req: CompositionRequest): string {
    const doc = this.deps.documentRevision(req.projectId, req.documentId, req.revision)
    if (!doc.design) throw new AppError('NOT_FOUND', 'This document has no HyperFrames design')
    const { runtimeJs, gsapJs } = this.vendor()
    const media = (rev: string) => mediaUrlFor(req.projectId, rev)
    const font = (rev: string) => {
      let brand = false
      try {
        brand = this.deps.isBrandFont(rev)
      } catch {
        brand = false
      }
      return brand ? `falmm-media://brandfont/${encodeURIComponent(rev)}` : media(rev)
    }
    return compileDesign(doc.design, {
      target: 'preview',
      mode: req.mode,
      ...(req.family ? { family: req.family } : {}),
      ...(req.placementId ? { placementId: req.placementId } : {}),
      mediaUrl: media,
      fontUrl: font,
      hasAudio: (rev: string) => this.deps.hasAudio?.(req.projectId, rev) ?? false,
      runtimeJs,
      gsapJs,
      bridgeJs: HF_BRIDGE_JS
    })
  }

  response(req: CompositionRequest): Response {
    let body: string
    try {
      body = this.html(req)
    } catch (error) {
      if (error instanceof AppError && (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED_PATH')) {
        return new Response('Not found', { status: 404 })
      }
      const message = error instanceof Error ? error.message : String(error)
      return new Response(`Composition could not be compiled: ${message}`, {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': COMPOSITION_CSP }
      })
    }
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': COMPOSITION_CSP,
        'X-Content-Type-Options': 'nosniff',
        // Revisions are immutable, but the runtime/bridge may change between builds.
        'Cache-Control': 'no-store'
      }
    })
  }
}
