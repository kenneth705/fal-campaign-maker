/**
 * Text rasterization (RF-EDIT W10).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/text/{primitives,layout}.ts,
 * pinned cf5e79e9 — adapted to OUR textStyleSchema: fontSize / letterSpacing /
 * background paddings and cornerRadius are DOCUMENT pixels (at
 * doc.settings height), scaled by `fontScale` = renderHeight / docHeight so
 * exports at other resolutions stay proportional; alignment anchors the block
 * center at the clip's normalized position; explicit '\n' only (no wrapping —
 * upstream parity). Their textDecoration / transform-scale-rotate / offset
 * params have no counterpart in our schema and were dropped.
 * See THIRD_PARTY_NOTICES.md.
 *
 * Measurement and drawing MUST set identical font/letterSpacing state — that
 * invariant (upstream's) is what keeps backgrounds hugging the glyphs.
 */
import type { TextClip } from '@shared/editor/document'

type TextStyle = TextClip['style']
type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

export interface MeasuredText {
  lines: string[]
  lineWidths: number[]
  scaledFontSize: number
  lineHeightPx: number
  /** Block box around all glyph lines (no background padding). */
  blockWidth: number
  blockHeight: number
  /** Full visual box including background padding when enabled. */
  visualWidth: number
  visualHeight: number
  paddingX: number
  paddingY: number
}

export function textFontString(style: TextStyle, scaledFontSize: number): string {
  const fontStyle = style.italic ? 'italic' : 'normal'
  const family = `"${style.fontFamily.replace(/"/g, '\\"')}"`
  return `${fontStyle} ${style.fontWeight} ${scaledFontSize}px ${family}, sans-serif`
}

let measurementCtx: OffscreenCanvasRenderingContext2D | null = null
function getMeasurementCtx(): OffscreenCanvasRenderingContext2D {
  if (!measurementCtx) {
    const ctx = new OffscreenCanvas(1, 1).getContext('2d')
    if (!ctx) throw new Error('text measurement 2d context unavailable')
    measurementCtx = ctx
  }
  return measurementCtx
}

function setLetterSpacing(ctx: Ctx, px: number): void {
  if ('letterSpacing' in ctx) {
    ;(ctx as Ctx & { letterSpacing: string }).letterSpacing = `${px}px`
  }
}

export function measureText({
  content,
  style,
  fontScale
}: {
  content: string
  style: TextStyle
  fontScale: number
}): MeasuredText {
  const scaledFontSize = style.fontSize * fontScale
  const lineHeightPx = scaledFontSize * style.lineHeight
  const lines = content.split('\n')
  const ctx = getMeasurementCtx()
  ctx.save()
  ctx.font = textFontString(style, scaledFontSize)
  ctx.textBaseline = 'middle'
  setLetterSpacing(ctx, style.letterSpacing * fontScale)
  const lineWidths = lines.map((line) => ctx.measureText(line).width)
  ctx.restore()

  const blockWidth = Math.max(1, ...lineWidths)
  const blockHeight = lines.length * lineHeightPx
  const paddingX = style.background.enabled ? style.background.paddingX * fontScale : 0
  const paddingY = style.background.enabled ? style.background.paddingY * fontScale : 0
  return {
    lines,
    lineWidths,
    scaledFontSize,
    lineHeightPx,
    blockWidth,
    blockHeight,
    visualWidth: blockWidth + paddingX * 2,
    visualHeight: blockHeight + paddingY * 2,
    paddingX,
    paddingY
  }
}

/** Draw the measured block centered on (originX, originY). */
export function drawText({
  ctx,
  measured,
  style,
  fontScale,
  originX,
  originY
}: {
  ctx: Ctx
  measured: MeasuredText
  style: TextStyle
  fontScale: number
  originX: number
  originY: number
}): void {
  ctx.save()
  ctx.translate(originX, originY)
  ctx.font = textFontString(style, measured.scaledFontSize)
  ctx.textAlign = style.align
  ctx.textBaseline = 'middle'
  setLetterSpacing(ctx, style.letterSpacing * fontScale)

  if (style.background.enabled && style.background.color !== 'transparent') {
    const radius = Math.min(
      style.background.cornerRadius * fontScale,
      Math.min(measured.visualWidth, measured.visualHeight) / 2
    )
    ctx.fillStyle = style.background.color
    ctx.beginPath()
    ctx.roundRect(
      -measured.visualWidth / 2,
      -measured.visualHeight / 2,
      measured.visualWidth,
      measured.visualHeight,
      radius
    )
    ctx.fill()
  }

  // Line origins: textAlign does per-line horizontal placement relative to x;
  // pick x so lines align within the block (upstream's textAlignToLeft table,
  // recentered because our origin is the block center).
  const x =
    style.align === 'left'
      ? -measured.blockWidth / 2
      : style.align === 'right'
        ? measured.blockWidth / 2
        : 0
  const firstLineY = -((measured.lines.length - 1) * measured.lineHeightPx) / 2
  ctx.fillStyle = style.color
  for (let index = 0; index < measured.lines.length; index++) {
    ctx.fillText(measured.lines[index]!, x, firstLineY + index * measured.lineHeightPx)
  }
  ctx.restore()
}
