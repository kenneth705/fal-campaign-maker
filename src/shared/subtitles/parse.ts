/**
 * Ported from OpenCut-classic (MIT) — apps/web/src/subtitles/parse.ts,
 * pinned cf5e79e9 — adapted to fal Movie Maker's text-style vocabulary.
 * See THIRD_PARTY_NOTICES.md.
 */

import { parseAss } from './ass'
import { parseSrt } from './srt'
import type { ParseSubtitleResult } from './types'

export function parseSubtitleFile({
  fileName,
  input
}: {
  fileName: string
  input: string
}): ParseSubtitleResult {
  const extension = fileName.split('.').pop()?.toLowerCase() ?? ''
  if (extension === 'srt') return parseSrt({ input })
  if (extension === 'ass') return parseAss({ input })
  throw new Error(`Unsupported subtitle format: ${extension}`)
}
