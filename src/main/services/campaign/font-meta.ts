/**
 * Minimal OpenType/TrueType name + fvar reader, so an authorized brand font can
 * be registered with its exact family / PostScript identity (spec §4). Adobe
 * apps address fonts by PostScript name; variable fonts without stored
 * instance names are named <family>-<instance> by Adobe's convention — that
 * derivation is flagged `derived` and must be confirmed in Photoshop/AE.
 */
import { readFileSync } from 'node:fs'

export interface FontInstance {
  subfamily: string
  weight: number
  postscriptName: string
  /** true when the PostScript name was derived, not read from the font. */
  derived: boolean
}

export interface FontMeta {
  family: string
  subfamily: string
  postscriptName: string
  italic: boolean
  variable: boolean
  /** CSS weight or range for FontFace ('400' or '300 900'). */
  cssWeight: string
  instances: FontInstance[]
}

export function readFontMeta(path: string): FontMeta {
  const b = readFileSync(path)
  const tag = b.toString('latin1', 0, 4)
  if (tag === 'wOFF' || tag === 'wOF2') throw new Error('WOFF fonts are not supported yet; supply TTF/OTF')
  const numTables = b.readUInt16BE(4)
  const tables = new Map<string, number>()
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16
    tables.set(b.toString('latin1', o, o + 4), b.readUInt32BE(o + 8))
  }
  const nameOff = tables.get('name')
  if (nameOff === undefined) throw new Error('Font has no name table')
  const count = b.readUInt16BE(nameOff + 2)
  const strOff = nameOff + b.readUInt16BE(nameOff + 4)
  const names = new Map<number, string>()
  for (let i = 0; i < count; i++) {
    const r = nameOff + 6 + i * 12
    const platform = b.readUInt16BE(r)
    const id = b.readUInt16BE(r + 6)
    const len = b.readUInt16BE(r + 8)
    const off = b.readUInt16BE(r + 10)
    if (platform === 3 && !names.has(id)) {
      let s = ''
      for (let j = 0; j + 1 < len; j += 2) s += String.fromCharCode(b.readUInt16BE(strOff + off + j))
      names.set(id, s)
    } else if (platform === 1 && !names.has(id)) {
      names.set(id, b.toString('latin1', strOff + off, strOff + off + len))
    }
  }
  const family = names.get(16) ?? names.get(1) ?? 'Unknown'
  const subfamily = names.get(17) ?? names.get(2) ?? 'Regular'
  const postscriptName = names.get(6) ?? `${family.replace(/\s+/g, '')}-${subfamily.replace(/\s+/g, '')}`
  const italic = /italic|oblique/i.test(subfamily) || /italic/i.test(postscriptName)
  const instances: FontInstance[] = []
  const fvar = tables.get('fvar')
  let cssWeight = String(weightOf(subfamily))
  if (fvar !== undefined) {
    const axesOff = b.readUInt16BE(fvar + 4)
    const axisCount = b.readUInt16BE(fvar + 8)
    const axisSize = b.readUInt16BE(fvar + 10)
    const instCount = b.readUInt16BE(fvar + 12)
    const instSize = b.readUInt16BE(fvar + 14)
    let wghtIndex = -1
    let min = 400
    let max = 400
    for (let i = 0; i < axisCount; i++) {
      const a = fvar + axesOff + i * axisSize
      if (b.toString('latin1', a, a + 4) === 'wght') {
        wghtIndex = i
        min = b.readInt32BE(a + 4) / 65536
        max = b.readInt32BE(a + 12) / 65536
      }
    }
    if (wghtIndex >= 0) cssWeight = `${min} ${max}`
    const base = fvar + axesOff + axisCount * axisSize
    const psPrefix = names.get(25) ?? family.replace(/\s+/g, '')
    for (let i = 0; i < instCount; i++) {
      const o = base + i * instSize
      const sub = names.get(b.readUInt16BE(o)) ?? `Instance ${i}`
      const weight = wghtIndex >= 0 ? b.readInt32BE(o + 4 + wghtIndex * 4) / 65536 : 400
      const psId = instSize >= 6 + axisCount * 4 ? b.readUInt16BE(o + 4 + axisCount * 4) : 0xffff
      const stored = psId !== 0xffff ? names.get(psId) : undefined
      const suffix = sub.replace(/\s+/g, '')
      instances.push({
        subfamily: sub,
        weight,
        postscriptName: stored ?? `${psPrefix}-${italic && !/italic/i.test(suffix) ? `${suffix}Italic` : suffix}`,
        derived: stored === undefined
      })
    }
  }
  return { family, subfamily, postscriptName, italic, variable: fvar !== undefined, cssWeight, instances }
}

function weightOf(subfamily: string): number {
  const s = subfamily.toLowerCase()
  if (s.includes('thin')) return 100
  if (s.includes('extralight')) return 200
  if (s.includes('light')) return 300
  if (s.includes('medium')) return 500
  if (s.includes('semibold')) return 600
  if (s.includes('extrabold')) return 800
  if (s.includes('bold')) return 700
  if (s.includes('black')) return 900
  return 400
}

/** PostScript name for a family weight (variable-instance aware). */
export function postscriptFor(meta: FontMeta, weight: number): { name: string; derived: boolean } {
  if (meta.instances.length === 0) return { name: meta.postscriptName, derived: false }
  const best = [...meta.instances].sort((a, b) => Math.abs(a.weight - weight) - Math.abs(b.weight - weight))[0]!
  return { name: best.postscriptName, derived: best.derived }
}
