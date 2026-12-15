/**
 * Ported from OpenCut-classic (MIT) — apps/web/src/subtitles/types.ts,
 * pinned cf5e79e9 — adapted to fal Movie Maker's text-style vocabulary.
 * See THIRD_PARTY_NOTICES.md.
 */

export interface SubtitlePlacement {
  verticalAlign?: 'top' | 'middle' | 'bottom'
  marginLeftRatio?: number
  marginRightRatio?: number
  marginVerticalRatio?: number
}

export interface SubtitleStyleOverrides {
  /** App units (same space as textStyleSchema.fontSize). */
  fontSize?: number
  /** Fraction of the source script's play height (ASS); takes precedence
   *  over fontSize when both are present — the consumer converts. */
  fontSizeRatioOfPlayHeight?: number
  fontFamily?: string
  color?: string
  background?: { enabled: boolean; color: string }
  align?: 'left' | 'center' | 'right'
  bold?: boolean
  italic?: boolean
  letterSpacing?: number
  lineHeight?: number
  placement?: SubtitlePlacement
}

export interface SubtitleCue {
  text: string
  /** Seconds. */
  startTime: number
  /** Seconds, > 0. */
  duration: number
  style?: SubtitleStyleOverrides
}

export interface ParseSubtitleResult {
  cues: SubtitleCue[]
  skippedCueCount: number
  warnings: string[]
}
