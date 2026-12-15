import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontService } from '../../src/main/services/fonts'

/** Runs against the REAL bundled set — resources/fonts is a shipped artifact,
 *  so this doubles as a packaging freshness check (manifest ↔ files). */
const service = new FontService({
  fontsDir: resolve(import.meta.dirname, '../../resources/fonts')
})

describe('FontService', () => {
  it('loads the curated manifest with Inter first', () => {
    const families = service.listFamilies().map((entry) => entry.family)
    expect(families[0]).toBe('Inter')
    expect(families).toContain('Playfair Display')
    expect(families.length).toBeGreaterThanOrEqual(5)
  })

  it('every manifest variant file exists on disk and serves as font/ttf', () => {
    for (const entry of service.listFamilies()) {
      for (const fileName of Object.values(entry.variants)) {
        const file = service.getFontFile(fileName)
        expect(file.mimeType).toBe('font/ttf')
        expect(file.byteSize).toBeGreaterThan(1000)
      }
    }
  })

  it('serves fonts.json itself (the W10 picker reads it over the route)', () => {
    expect(service.getFontFile('fonts.json').mimeType).toBe('application/json')
  })

  it('refuses files outside the manifest whitelist (traversal-proof)', () => {
    expect(() => service.getFontFile('../catalog-seed/whatever.json')).toThrow(/Unknown font/)
    expect(() => service.getFontFile('Evil.ttf')).toThrow(/Unknown font/)
  })

  it('resolves family+style with within-family fallback', () => {
    expect(service.resolveFamilyFile('Inter', { bold: true, italic: true })).toMatch(
      /Inter-BoldItalic\.ttf$/
    )
    // Oswald has no italic cut — falls back to regular, never errors.
    expect(service.resolveFamilyFile('Oswald', { bold: false, italic: true })).toMatch(
      /Oswald-Regular\.ttf$/
    )
    expect(service.resolveFamilyFile('Oswald', { bold: true, italic: true })).toMatch(
      /Oswald-Bold\.ttf$/
    )
  })

  it('returns null for a family outside the bundle', () => {
    expect(service.resolveFamilyFile('Comic Sans MS', { bold: false, italic: false })).toBeNull()
    expect(service.unknownFamilies(['Inter', 'Comic Sans MS'])).toEqual(['Comic Sans MS'])
  })
})
