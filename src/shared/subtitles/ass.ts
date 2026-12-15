/**
 * Ported from OpenCut-classic (MIT) — apps/web/src/subtitles/ass.ts,
 * pinned cf5e79e9 — adapted to fal Movie Maker's text-style vocabulary.
 * See THIRD_PARTY_NOTICES.md.
 */

import type { ParseSubtitleResult, SubtitleCue, SubtitleStyleOverrides } from './types'

const ASS_DEFAULT_PLAY_RES_X = 384
const ASS_DEFAULT_PLAY_RES_Y = 288
const STYLE_SECTION_NAMES = new Set(['v4 styles', 'v4+ styles'])
const ALIGNMENT_MAP: Record<
  number,
  {
    align: NonNullable<SubtitleStyleOverrides['align']>
    verticalAlign: NonNullable<NonNullable<SubtitleStyleOverrides['placement']>['verticalAlign']>
  }
> = {
  1: { align: 'left', verticalAlign: 'bottom' },
  2: { align: 'center', verticalAlign: 'bottom' },
  3: { align: 'right', verticalAlign: 'bottom' },
  4: { align: 'left', verticalAlign: 'middle' },
  5: { align: 'center', verticalAlign: 'middle' },
  6: { align: 'right', verticalAlign: 'middle' },
  7: { align: 'left', verticalAlign: 'top' },
  8: { align: 'center', verticalAlign: 'top' },
  9: { align: 'right', verticalAlign: 'top' }
}

interface AssScriptInfo {
  playResX: number
  playResY: number
}

interface AssStyleRecord {
  name: string
  fontname?: string
  fontsize?: string
  primarycolour?: string
  backcolour?: string
  bold?: string
  italic?: string
  underline?: string
  strikeout?: string
  scalex?: string
  scaley?: string
  spacing?: string
  angle?: string
  borderstyle?: string
  outline?: string
  shadow?: string
  alignment?: string
  marginl?: string
  marginr?: string
  marginv?: string
}

export function parseAss({ input }: { input: string }): ParseSubtitleResult {
  const normalized = input.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return { cues: [], skippedCueCount: 0, warnings: [] }

  const scriptInfo: AssScriptInfo = {
    playResX: ASS_DEFAULT_PLAY_RES_X,
    playResY: ASS_DEFAULT_PLAY_RES_Y
  }
  const warnings = new Set<string>()
  const styles = new Map<string, SubtitleStyleOverrides>()
  const cues: SubtitleCue[] = []
  let currentSection = ''
  let styleFormat: string[] | null = null
  let eventFormat: string[] | null = null
  let skippedCueCount = 0
  let strippedInlineTagCueCount = 0
  let skippedNonDialogueEventCount = 0
  let ignoredEffectCount = 0
  let missingStyleCueCount = 0
  let usesHeavilyUnsupportedStyles = false

  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith(';')) continue

    const sectionMatch = line.match(/^\[(.+)\]$/)
    if (sectionMatch) {
      currentSection = sectionMatch[1]!.trim().toLowerCase()
      continue
    }

    if (currentSection === 'script info') {
      const [rawKey, ...rest] = line.split(':')
      if (!rawKey || rest.length === 0) continue
      const key = rawKey.trim().toLowerCase()
      const parsedValue = Number.parseFloat(rest.join(':').trim())
      if (!Number.isFinite(parsedValue) || parsedValue <= 0) continue
      if (key === 'playresx') scriptInfo.playResX = parsedValue
      if (key === 'playresy') scriptInfo.playResY = parsedValue
      continue
    }

    if (STYLE_SECTION_NAMES.has(currentSection)) {
      if (/^format:/i.test(line)) {
        styleFormat = parseAssFormat({ line })
        continue
      }
      if (/^style:/i.test(line) && styleFormat) {
        const values = splitAssFields({
          value: line.slice(line.indexOf(':') + 1).trim(),
          expectedFieldCount: styleFormat.length
        })
        if (values.length !== styleFormat.length) continue
        const record = mapFieldsToRecord<AssStyleRecord>({ fields: styleFormat, values })
        if (!record.name) continue
        const mapped = mapAssStyleToSubtitleStyle({ style: record, scriptInfo })
        usesHeavilyUnsupportedStyles ||= mapped.hasUnsupportedFeatures
        styles.set(record.name.toLowerCase(), mapped.style)
      }
      continue
    }

    if (currentSection !== 'events') continue
    if (/^format:/i.test(line)) {
      eventFormat = parseAssFormat({ line })
      continue
    }
    if (!eventFormat) continue

    if (/^dialogue:/i.test(line)) {
      const values = splitAssFields({
        value: line.slice(line.indexOf(':') + 1).trim(),
        expectedFieldCount: eventFormat.length
      })
      if (values.length !== eventFormat.length) {
        skippedCueCount += 1
        continue
      }
      const record = mapFieldsToRecord<Record<string, string>>({
        fields: eventFormat,
        values
      })
      const startTime = parseAssTimestamp({ input: record.start })
      const endTime = parseAssTimestamp({ input: record.end })
      const duration = endTime - startTime
      if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || duration <= 0) {
        skippedCueCount += 1
        continue
      }

      const strippedText = stripAssText({ input: record.text ?? '' })
      strippedInlineTagCueCount += strippedText.hadInlineTags ? 1 : 0
      if (!strippedText.text) {
        skippedCueCount += 1
        continue
      }
      if (record.effect?.trim()) ignoredEffectCount += 1

      const styleName = record.style?.trim().toLowerCase()
      const referencedStyle = styleName ? styles.get(styleName) : undefined
      if (styleName && !referencedStyle) missingStyleCueCount += 1
      cues.push({
        text: strippedText.text,
        startTime,
        duration,
        style: referencedStyle ?? styles.get('default')
      })
      continue
    }

    if (line.includes(':')) {
      skippedNonDialogueEventCount += 1
      skippedCueCount += 1
    }
  }

  if (strippedInlineTagCueCount > 0) {
    warnings.add(
      `Stripped unsupported ASS inline override tags from ${strippedInlineTagCueCount} subtitle cue(s).`
    )
  }
  if (ignoredEffectCount > 0) {
    warnings.add(`Ignored ASS event effects in ${ignoredEffectCount} subtitle cue(s).`)
  }
  if (missingStyleCueCount > 0) {
    warnings.add(
      `Fell back to default subtitle styling for ${missingStyleCueCount} cue(s) that referenced missing ASS styles.`
    )
  }
  if (skippedNonDialogueEventCount > 0) {
    warnings.add(`Ignored ${skippedNonDialogueEventCount} non-dialogue ASS event(s).`)
  }
  if (usesHeavilyUnsupportedStyles) {
    warnings.add(
      'Ignored unsupported ASS style features such as outline, shadow, rotation, or scaling.'
    )
  }

  return { cues, skippedCueCount, warnings: [...warnings] }
}

function parseAssFormat({ line }: { line: string }): string[] {
  return line
    .slice(line.indexOf(':') + 1)
    .split(',')
    .map((field) => field.trim().toLowerCase())
}

function splitAssFields({
  value,
  expectedFieldCount
}: {
  value: string
  expectedFieldCount: number
}): string[] {
  if (expectedFieldCount <= 1) return [value]
  const result: string[] = []
  let current = ''
  for (const character of value) {
    if (character === ',' && result.length < expectedFieldCount - 1) {
      result.push(current.trim())
      current = ''
    } else {
      current += character
    }
  }
  result.push(current.trim())
  return result
}

function mapFieldsToRecord<T extends object>({
  fields,
  values
}: {
  fields: string[]
  values: string[]
}): T {
  const record = {} as Record<string, string | undefined>
  for (let index = 0; index < fields.length; index += 1) {
    record[fields[index]!] = values[index]
  }
  return record as T
}

function parseAssTimestamp({ input }: { input: string | undefined }): number {
  if (!input) return Number.NaN
  const match = input.trim().match(/^(\d+):(\d{2}):(\d{2})[.](\d{1,2}|\d{3})$/)
  if (!match) return Number.NaN
  const [, hours, minutes, seconds, fraction] = match
  return (
    Number.parseInt(hours!, 10) * 3600 +
    Number.parseInt(minutes!, 10) * 60 +
    Number.parseInt(seconds!, 10) +
    Number.parseInt(fraction!.padEnd(3, '0'), 10) / 1000
  )
}

function stripAssText({ input }: { input: string }): {
  text: string
  hadInlineTags: boolean
} {
  const hadInlineTags = /\{[^}]*\}/.test(input)
  return {
    text: input
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/gi, '\n')
      .replace(/\\h/g, ' ')
      .replace(/\\n/g, '\n')
      .trim(),
    hadInlineTags
  }
}

function mapAssStyleToSubtitleStyle({
  style,
  scriptInfo
}: {
  style: AssStyleRecord
  scriptInfo: AssScriptInfo
}): { style: SubtitleStyleOverrides; hasUnsupportedFeatures: boolean } {
  const fontSize = Number.parseFloat(style.fontsize ?? '')
  const primaryColor = parseAssColor({ input: style.primarycolour })
  const backColor = parseAssColor({ input: style.backcolour })
  const bold = parseAssBoolean({ input: style.bold })
  const italic = parseAssBoolean({ input: style.italic })
  const underline = parseAssBoolean({ input: style.underline })
  const strikeOut = parseAssBoolean({ input: style.strikeout })
  const borderStyle = Number.parseFloat(style.borderstyle ?? '')
  const spacing = Number.parseFloat(style.spacing ?? '')
  const alignment = Number.parseFloat(style.alignment ?? '')
  const marginLeft = Number.parseFloat(style.marginl ?? '')
  const marginRight = Number.parseFloat(style.marginr ?? '')
  const marginVertical = Number.parseFloat(style.marginv ?? '')
  const fontSizeRatioOfPlayHeight = Number.isFinite(fontSize)
    ? Math.round((fontSize / scriptInfo.playResY) * 1000) / 1000
    : null
  const mappedAlignment = ALIGNMENT_MAP[Math.round(alignment)] ?? ALIGNMENT_MAP[2]!
  const placement =
    Number.isFinite(marginLeft) ||
    Number.isFinite(marginRight) ||
    Number.isFinite(marginVertical) ||
    mappedAlignment.verticalAlign !== 'bottom'
      ? {
          verticalAlign: mappedAlignment.verticalAlign,
          marginLeftRatio: Number.isFinite(marginLeft)
            ? marginLeft / scriptInfo.playResX
            : undefined,
          marginRightRatio: Number.isFinite(marginRight)
            ? marginRight / scriptInfo.playResX
            : undefined,
          marginVerticalRatio: Number.isFinite(marginVertical)
            ? marginVertical / scriptInfo.playResY
            : undefined
        }
      : undefined

  const styleOverrides: SubtitleStyleOverrides = {
    ...(style.fontname ? { fontFamily: style.fontname.trim() } : {}),
    ...(fontSizeRatioOfPlayHeight !== null && fontSizeRatioOfPlayHeight > 0
      ? { fontSizeRatioOfPlayHeight }
      : {}),
    ...(primaryColor ? { color: primaryColor.cssColor } : {}),
    ...(bold ? { bold: true } : {}),
    ...(italic ? { italic: true } : {}),
    ...(Number.isFinite(spacing) ? { letterSpacing: spacing } : {}),
    align: mappedAlignment.align,
    ...(placement ? { placement } : {}),
    ...(backColor && Math.round(borderStyle) === 3
      ? { background: { enabled: true, color: backColor.cssColor } }
      : {})
  }

  const outline = Number.parseFloat(style.outline ?? '')
  const shadow = Number.parseFloat(style.shadow ?? '')
  const angle = Number.parseFloat(style.angle ?? '')
  const scaleX = Number.parseFloat(style.scalex ?? '')
  const scaleY = Number.parseFloat(style.scaley ?? '')
  const hasUnsupportedFeatures =
    Boolean(underline || strikeOut) ||
    (Number.isFinite(borderStyle) &&
      Math.round(borderStyle) !== 1 &&
      Math.round(borderStyle) !== 3) ||
    (Number.isFinite(outline) && outline > 0) ||
    (Number.isFinite(shadow) && shadow > 0) ||
    (Number.isFinite(angle) && angle !== 0) ||
    (Number.isFinite(scaleX) && scaleX !== 100) ||
    (Number.isFinite(scaleY) && scaleY !== 100)

  return { style: styleOverrides, hasUnsupportedFeatures }
}

function parseAssBoolean({ input }: { input: string | undefined }): boolean | null {
  if (input === undefined || !input.trim()) return null
  const parsed = Number.parseInt(input.trim(), 10)
  return Number.isFinite(parsed) ? parsed !== 0 : null
}

function parseAssColor({
  input
}: {
  input: string | undefined
}): { cssColor: string; alpha: number } | null {
  if (!input) return null
  const normalized = input.trim().replace(/^&?H/i, '').replace(/&$/, '').padStart(8, '0')
  if (!/^[0-9a-fA-F]{8}$/.test(normalized)) return null
  const alphaHex = normalized.slice(0, 2)
  const blueHex = normalized.slice(2, 4)
  const greenHex = normalized.slice(4, 6)
  const redHex = normalized.slice(6, 8)
  const red = Number.parseInt(redHex, 16)
  const green = Number.parseInt(greenHex, 16)
  const blue = Number.parseInt(blueHex, 16)
  const alpha = 1 - Number.parseInt(alphaHex, 16) / 255
  return {
    cssColor:
      alpha >= 1
        ? `#${redHex}${greenHex}${blueHex}`.toLowerCase()
        : `rgba(${red}, ${green}, ${blue}, ${Math.round(alpha * 1000) / 1000})`,
    alpha
  }
}
