/**
 * Character display colors for the editor timeline.
 *
 * A character's stored `color` (migration 0020) always wins; characters
 * without one get a deterministic palette pick hashed from their id, so the
 * same character reads as the same hue across sessions without writing
 * anything to the DB. The palette deliberately avoids the timeline's semantic
 * hues: indigo (video), sky (image/selection), emerald (untagged audio),
 * violet (text).
 */

export const CHARACTER_COLOR_PALETTE = [
  '#ef4444', // red
  '#f97316', // orange
  '#f59e0b', // amber
  '#eab308', // yellow
  '#84cc16', // lime
  '#06b6d4', // cyan
  '#3b82f6', // blue
  '#d946ef', // fuchsia
  '#ec4899', // pink
  '#f43f5e' // rose
] as const

export const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i

/** FNV-1a over the id — stable across processes, no Math.random. */
export function autoCharacterColor(characterId: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < characterId.length; i++) {
    hash ^= characterId.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return CHARACTER_COLOR_PALETTE[(hash >>> 0) % CHARACTER_COLOR_PALETTE.length] ?? '#ef4444'
}

/** Stored color if set, else the deterministic fallback. */
export function effectiveCharacterColor(character: { id: string; color: string | null }): string {
  return character.color && HEX_COLOR_PATTERN.test(character.color)
    ? character.color
    : autoCharacterColor(character.id)
}

/** #rrggbb → rgba() string for inline-tinting timeline cards. */
export function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}
