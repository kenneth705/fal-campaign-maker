/**
 * Renderer-side bundled-font readiness (RF-EDIT W10).
 *
 * Text rasterization must never measure/draw with a fallback face — the
 * contentHash would cache the wrong glyphs. Families resolve against the W8
 * bundled manifest (`falmm-media://font/fonts.json`, session-free) with the
 * same within-family fallback as main's FontService (boldItalic → bold →
 * italic → regular). Unknown families warn once and render the sans-serif
 * fallback — the preview and the compositor export then agree (WYSIWYG);
 * the ffmpeg drawtext path still THROWS on unknown families by design.
 */

interface FontManifestFamily {
  family: string
  variants: Partial<Record<'regular' | 'bold' | 'italic' | 'boldItalic', string>>
}

let manifestPromise: Promise<FontManifestFamily[]> | null = null
const loadedFaces = new Map<string, Promise<void>>()
const warned = new Set<string>()

async function loadManifest(): Promise<FontManifestFamily[]> {
  if (!manifestPromise) {
    manifestPromise = fetch('falmm-media://font/fonts.json')
      .then(async (response) => {
        if (!response.ok) throw new Error(`fonts.json ${response.status}`)
        const parsed = (await response.json()) as { families?: FontManifestFamily[] }
        return parsed.families ?? []
      })
      .catch((error) => {
        manifestPromise = null
        throw error
      })
  }
  return manifestPromise
}

/** The bundled family names, for pickers. */
export async function listEditorFontFamilies(): Promise<string[]> {
  return (await loadManifest()).map((entry) => entry.family)
}

function variantFile(
  entry: FontManifestFamily,
  bold: boolean,
  italic: boolean
): string | null {
  const v = entry.variants
  if (bold && italic) return v.boldItalic ?? v.bold ?? v.italic ?? v.regular ?? null
  if (bold) return v.bold ?? v.regular ?? null
  if (italic) return v.italic ?? v.regular ?? null
  return v.regular ?? null
}

/** Resolves when the family/style face is usable by canvas text calls.
 *  Unknown family or load failure resolves anyway (warn once — fallback face). */
export function ensureEditorFont(
  family: string,
  { bold, italic }: { bold: boolean; italic: boolean }
): Promise<void> {
  const key = `${family}|${bold ? 'b' : ''}${italic ? 'i' : ''}`
  const existing = loadedFaces.get(key)
  if (existing) return existing
  const promise = (async () => {
    try {
      const manifest = await loadManifest()
      const entry = manifest.find((candidate) => candidate.family === family)
      const file = entry ? variantFile(entry, bold, italic) : null
      if (!file) {
        if (!warned.has(family)) {
          warned.add(family)
          console.warn(`[preview-engine] unknown text font family "${family}" — using fallback`)
        }
        return
      }
      const face = new FontFace(family, `url("falmm-media://font/${file}")`, {
        weight: bold ? '700' : '400',
        style: italic ? 'italic' : 'normal'
      })
      await face.load()
      document.fonts.add(face)
    } catch (error) {
      if (!warned.has(key)) {
        warned.add(key)
        console.warn(`[preview-engine] font load failed for "${family}":`, error)
      }
    }
  })()
  loadedFaces.set(key, promise)
  return promise
}
