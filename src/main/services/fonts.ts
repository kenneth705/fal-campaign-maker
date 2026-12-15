import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'

/**
 * Bundled font registry (RF-EDIT W8). The curated set in `resources/fonts`
 * is the ONLY font source — no runtime Google Fonts. Three consumers share
 * it: the `falmm-media://font/<file>` route (renderer @font-face / canvas),
 * ffmpeg drawtext (`resolveFamilyFile` → fontfile=), and W10's font picker
 * (`fonts.json` served over the same route).
 *
 * Serving is manifest-whitelisted: only file names listed in fonts.json ever
 * resolve, so the route needs no path containment beyond the manifest.
 */

const fontVariantsSchema = z
  .object({
    regular: z.string().min(1),
    bold: z.string().min(1).optional(),
    italic: z.string().min(1).optional(),
    boldItalic: z.string().min(1).optional()
  })
  .strict()

const fontsManifestSchema = z
  .object({
    comment: z.string().optional(),
    families: z
      .array(z.object({ family: z.string().min(1), variants: fontVariantsSchema }).strict())
      .min(1)
  })
  .strict()

export type FontVariants = z.infer<typeof fontVariantsSchema>
export type FontFamilyEntry = { family: string; variants: FontVariants }

export interface FontFile {
  absolutePath: string
  mimeType: string
  byteSize: number
}

export class FontService {
  private readonly fontsDir: string
  private families: FontFamilyEntry[] | null = null
  private byFamily = new Map<string, FontVariants>()
  private knownFiles = new Set<string>()

  constructor(opts: { fontsDir: string }) {
    this.fontsDir = opts.fontsDir
  }

  /** Lazy on first use: bootstrap stays I/O-free, and a broken bundle fails
   *  LOUDLY at the first font access (a packaging bug, spec §12) instead of
   *  taking the whole app down at startup. */
  private ensureLoaded(): FontFamilyEntry[] {
    if (this.families) return this.families
    const raw = readFileSync(join(this.fontsDir, 'fonts.json'), 'utf8')
    const manifest = fontsManifestSchema.parse(JSON.parse(raw))
    this.families = manifest.families
    this.byFamily = new Map(manifest.families.map((entry) => [entry.family, entry.variants]))
    this.knownFiles = new Set(manifest.families.flatMap((entry) => Object.values(entry.variants)))
    return this.families
  }

  listFamilies(): FontFamilyEntry[] {
    return this.ensureLoaded()
  }

  /** Serve a manifest-listed font file (or the manifest itself) by name. */
  getFontFile(fileName: string): FontFile {
    this.ensureLoaded()
    if (fileName === 'fonts.json') {
      const path = join(this.fontsDir, fileName)
      return { absolutePath: path, mimeType: 'application/json', byteSize: statSync(path).size }
    }
    if (!this.knownFiles.has(fileName)) {
      throw new AppError('NOT_FOUND', `Unknown font file: ${fileName}`)
    }
    const path = join(this.fontsDir, fileName)
    return { absolutePath: path, mimeType: 'font/ttf', byteSize: statSync(path).size }
  }

  /**
   * Family + style → bundled font file path for ffmpeg drawtext. Style falls
   * back WITHIN the family (boldItalic → bold → italic → regular); an unknown
   * FAMILY returns null — the caller decides how loudly to fail.
   */
  resolveFamilyFile(
    family: string,
    style: { bold: boolean; italic: boolean }
  ): string | null {
    this.ensureLoaded()
    const variants = this.byFamily.get(family)
    if (!variants) return null
    const fileName =
      style.bold && style.italic
        ? (variants.boldItalic ?? variants.bold ?? variants.italic ?? variants.regular)
        : style.bold
          ? (variants.bold ?? variants.regular)
          : style.italic
            ? (variants.italic ?? variants.regular)
            : variants.regular
    return join(this.fontsDir, fileName)
  }

  /** Preflight: which of these families are NOT in the bundle. */
  unknownFamilies(families: string[]): string[] {
    this.ensureLoaded()
    return [...new Set(families.filter((family) => !this.byFamily.has(family)))]
  }
}
