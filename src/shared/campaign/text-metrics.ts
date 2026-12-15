/**
 * Font-free text size ESTIMATES for layout decisions (fit-to-width headlines,
 * stacking copy blocks) in pure shared code.
 *
 * The renderer remains the only measurement authority: `text-layout.ts` wraps
 * with the loaded font and that result is what preview/PSD/AE draw. Layout
 * only needs to predict line counts well enough to size and stack blocks, so
 * it uses per-character advance tables measured from the real brand fonts in
 * the app renderer (scripts/qa-design-lab.mjs --measure, 2026-09-30) and a
 * conservative average for unknown faces. Kerning is ignored (small, and fits
 * target a fill below 100% so estimates err towards fewer real lines).
 */
import { wrapLines } from './text-layout'

const CHARS = ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~'

/** Advance widths in 1/1000 em for CHARS, per `family|weight`. */
const TABLES: Record<string, number[]> = {
  'focal|500': [240, 224, 375, 665, 595, 832, 747, 209, 361, 361, 405, 486, 198, 333, 224, 362, 704, 386, 585, 615, 628, 601, 617, 537, 612, 617, 223, 224, 471, 478, 471, 504, 828, 734, 667, 758, 785, 599, 576, 792, 795, 298, 442, 689, 592, 1019, 801, 844, 650, 845, 686, 591, 643, 767, 747, 1030, 695, 675, 635, 327, 362, 327, 560, 273, 501, 528, 593, 548, 592, 548, 352, 584, 567, 251, 252, 554, 251, 863, 567, 594, 591, 590, 395, 486, 358, 559, 537, 760, 512, 533, 467, 390, 229, 390, 481],
  'focal|600': [235, 231, 385, 676, 603, 865, 754, 213, 368, 368, 410, 488, 209, 336, 231, 382, 714, 395, 592, 624, 634, 607, 626, 542, 621, 626, 230, 231, 471, 481, 471, 518, 829, 748, 675, 762, 788, 604, 583, 795, 799, 303, 446, 701, 596, 1031, 802, 848, 660, 849, 693, 599, 649, 768, 756, 1039, 708, 685, 638, 339, 382, 339, 563, 273, 501, 532, 599, 553, 598, 554, 357, 592, 571, 256, 257, 567, 255, 866, 571, 602, 598, 597, 402, 490, 364, 564, 544, 761, 522, 543, 468, 399, 237, 399, 482],
  'hal timezone|400': [250, 303, 422, 690, 551, 899, 875, 270, 345, 345, 480, 625, 304, 371, 291, 394, 611, 376, 530, 512, 564, 506, 546, 492, 540, 538, 368, 382, 643, 612, 640, 484, 923, 746, 661, 675, 774, 713, 655, 743, 855, 388, 453, 769, 592, 987, 805, 740, 656, 744, 695, 570, 616, 840, 691, 1008, 730, 684, 655, 290, 394, 290, 535, 577, 281, 527, 555, 495, 591, 499, 455, 518, 578, 305, 268, 587, 291, 863, 601, 560, 586, 561, 438, 437, 362, 571, 524, 768, 559, 504, 504, 389, 288, 391, 692]
}

/** Unknown faces: a slightly wide average so fits stay inside their box. */
const FALLBACK_EM = 0.6
const FALLBACK_SPACE_EM = 0.27

export interface FontRef {
  family: string
  weight: number
}

function table(font: FontRef): number[] | null {
  const family = font.family.trim().toLowerCase()
  const candidates = Object.keys(TABLES).filter((k) => k.startsWith(`${family}|`))
  if (candidates.length === 0) return null
  // Nearest measured weight (variable fonts widen slightly with weight).
  candidates.sort((a, b) => Math.abs(Number(a.split('|')[1]) - font.weight) - Math.abs(Number(b.split('|')[1]) - font.weight))
  return TABLES[candidates[0]!]!
}

/** Width in px of `text` on one line at `fontPx`, with tracking in em/1000. */
export function estimateTextWidth(text: string, font: FontRef, fontPx: number, tracking = 0): number {
  const t = table(font)
  let em = 0
  for (const ch of text) {
    const i = CHARS.indexOf(ch)
    if (t && i >= 0) em += t[i]! / 1000
    else em += ch === ' ' ? FALLBACK_SPACE_EM : FALLBACK_EM
  }
  const chars = [...text].length
  return (em + (tracking / 1000) * chars) * fontPx
}

export interface TextFitInput {
  text: string
  font: FontRef
  /** Box width available for the text (px, excluding any pill padding). */
  boxW: number
  /** Max block height (px). */
  maxH: number
  maxFontPx: number
  minFontPx: number
  maxLines: number
  /** Fraction of the box the widest line may use (< 1 leaves estimate headroom). */
  fill: number
  lineHeight: number
  tracking: number
}

export interface TextFit {
  fontPx: number
  lines: string[]
  /** Estimated widest line (px). */
  width: number
  /** lines × line height (px). */
  height: number
}

export function estimateLines(text: string, font: FontRef, fontPx: number, maxWidth: number, tracking = 0): string[] {
  return wrapLines(text, maxWidth, (s) => estimateTextWidth(s, font, fontPx, tracking))
}

function fitAt(input: TextFitInput, fontPx: number): TextFit {
  // Wrap exactly like the renderer (full box width); `fill` only caps the
  // widest line, so real glyph widths can't push a word onto an extra line.
  const lines = estimateLines(input.text, input.font, fontPx, input.boxW, input.tracking)
  const width = Math.max(0, ...lines.map((l) => estimateTextWidth(l, input.font, fontPx, input.tracking)))
  return { fontPx, lines, width, height: lines.length * fontPx * input.lineHeight }
}

function ok(input: TextFitInput, fit: TextFit): boolean {
  return fit.lines.length <= input.maxLines && fit.height <= input.maxH && fit.width <= input.boxW * input.fill + 0.5
}

/**
 * Largest font size (≤ maxFontPx) whose estimated wrap fits the box: at most
 * `maxLines`, block height ≤ maxH, widest line ≤ fill × boxW. Falls back to
 * minFontPx (the renderer still wraps anything that overflows).
 */
export function fitText(input: TextFitInput): TextFit {
  // Not monotonic (a size can overfill one line yet fit well on two), so walk
  // down from the maximum in 1.5% steps and take the first size that fits.
  const hi = Math.max(input.minFontPx, input.maxFontPx)
  for (let px = hi; px >= input.minFontPx; px *= 0.985) {
    const fit = fitAt(input, px)
    if (ok(input, fit)) return fit
  }
  return fitAt(input, input.minFontPx)
}
