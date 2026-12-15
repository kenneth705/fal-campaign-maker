/**
 * Ported from OpenCut-classic (MIT) — apps/web/src/subtitles/index.ts,
 * pinned cf5e79e9 — adapted to fal Movie Maker's text-style vocabulary.
 * See THIRD_PARTY_NOTICES.md.
 */

export { parseSubtitleFile } from './parse'
export type {
  ParseSubtitleResult,
  SubtitleCue,
  SubtitlePlacement,
  SubtitleStyleOverrides
} from './types'
