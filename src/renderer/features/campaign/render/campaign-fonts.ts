/**
 * Campaign font readiness. Brand fonts (e.g. fal's Focal / HAL Timezone) are
 * brand-library assets served by main over a validated route; bundled editor
 * fonts (Inter …) still load through the editor manifest.
 *
 * Text must never be measured with a silent fallback face: `ensureFontsFor`
 * reports every family that did not load so the UI can show a visible
 * substitute issue instead of claiming the brand typeface (spec §4).
 */
import type { CampaignComposition } from '@shared/campaign/composition'
import { ensureEditorFont } from '../../editor/preview-engine/font-loader'

export interface BrandFontSource {
  family: string
  url: string
  /** CSS weight or range, e.g. '300 900' for a variable font. */
  weight: string
  style: 'normal' | 'italic'
}

const registered = new Map<string, BrandFontSource[]>()
const loads = new Map<string, Promise<boolean>>()

export function registerBrandFonts(sources: BrandFontSource[]): void {
  for (const source of sources) {
    const list = registered.get(source.family) ?? []
    if (!list.some((s) => s.url === source.url)) {
      list.push(source)
      // A family checked before its file was registered must be re-tried.
      for (const key of [...loads.keys()]) if (key.startsWith(`${source.family}|`)) loads.delete(key)
    }
    registered.set(source.family, list)
  }
}

/** Families currently registered as brand fonts (for cache keys). */
export function brandFontSignature(): string {
  return [...registered.entries()].map(([family, list]) => `${family}:${list.length}`).sort().join(',')
}

async function loadFamily(family: string, weight: number, italic: boolean): Promise<boolean> {
  const brand = registered.get(family)
  if (brand?.length) {
    const wanted = brand.filter((s) => s.style === (italic ? 'italic' : 'normal'))
    for (const source of wanted.length ? wanted : brand) {
      const face = new FontFace(family, `url("${source.url}")`, {
        weight: source.weight,
        style: source.style
      })
      await face.load()
      document.fonts.add(face)
    }
  } else {
    await ensureEditorFont(family, { bold: weight >= 600, italic })
  }
  return document.fonts.check(`${italic ? 'italic ' : ''}${weight} 16px "${family}"`)
}

export function ensureFont(family: string, weight: number, italic: boolean): Promise<boolean> {
  const key = `${family}|${weight}|${italic}`
  let promise = loads.get(key)
  if (!promise) {
    promise = loadFamily(family, weight, italic)
      .then((ok) => {
        // Only success is cached; a miss is re-checked next time.
        if (!ok) loads.delete(key)
        return ok
      })
      .catch((error) => {
        console.warn(`[campaign] font ${family} failed to load`, error)
        loads.delete(key)
        return false
      })
    loads.set(key, promise)
  }
  return promise
}

/** Loads every text face a document needs; returns the families that are missing. */
export async function ensureFontsFor(doc: CampaignComposition): Promise<string[]> {
  const styles = doc.layers.flatMap((l) => (l.kind === 'text' ? [l.style] : []))
  if (doc.captions) styles.push(doc.captions.style)
  const missing = new Set<string>()
  await Promise.all(
    styles.map(async (s) => {
      if (!(await ensureFont(s.fontFamily, s.fontWeight, s.italic))) missing.add(s.fontFamily)
    })
  )
  return [...missing]
}
