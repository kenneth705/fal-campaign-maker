/**
 * The ONE text layout algorithm (spec §4 "test wrapping across preview, PSD
 * and AE"). Measurement is injected (renderer: Canvas2D with the loaded brand
 * font), so this module stays pure. The result — explicit lines — is what the
 * compositor draws AND what the PSD/AE adapters write, so line breaks can never
 * differ between preview and handoff.
 */
import type { ResolvedText } from './resolve'

export type MeasureFn = (text: string) => number

export interface TextLayoutResult {
  lines: string[]
  lineWidths: number[]
  /** Widest line. */
  blockWidth: number
  /** lines × lineHeightPx. */
  blockHeight: number
  /** Box including optional background padding. */
  visualWidth: number
  visualHeight: number
}

export function wrapLines(text: string, maxWidth: number, measure: MeasureFn): string[] {
  const out: string[] = []
  for (const paragraph of text.split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean)
    if (words.length === 0) {
      out.push('')
      continue
    }
    let line = words[0]!
    for (const word of words.slice(1)) {
      const candidate = `${line} ${word}`
      if (measure(candidate) <= maxWidth) line = candidate
      else {
        out.push(line)
        line = word
      }
    }
    out.push(line)
  }
  return out
}

/**
 * Like CSS `text-wrap: balance`: the narrowest width that keeps the same line
 * count, so headlines don't end on a one-word orphan.
 */
export function balancedLines(text: string, maxWidth: number, measure: MeasureFn): string[] {
  const greedy = wrapLines(text, maxWidth, measure)
  if (greedy.length < 2) return greedy
  let lo = maxWidth * 0.4
  let hi = maxWidth
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2
    if (wrapLines(text, mid, measure).length > greedy.length) lo = mid
    else hi = mid
  }
  return wrapLines(text, hi, measure)
}

export function layoutText(layer: ResolvedText, measure: MeasureFn): TextLayoutResult {
  const padX = layer.background?.paddingX ?? 0
  const padY = layer.background?.paddingY ?? 0
  const maxWidth = Math.max(1, layer.w - padX * 2)
  const lines = balancedLines(layer.text, maxWidth, measure)
  const lineWidths = lines.map(measure)
  const blockWidth = Math.max(1, ...lineWidths)
  const blockHeight = lines.length * layer.lineHeightPx
  return {
    lines,
    lineWidths,
    blockWidth,
    blockHeight,
    visualWidth: blockWidth + padX * 2,
    visualHeight: blockHeight + padY * 2
  }
}
