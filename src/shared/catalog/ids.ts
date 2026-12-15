/** Stable UUID-shaped identifier derived only from a catalog family key. */
export function catalogFamilyId(key: string): string {
  const value = `fal-movie-maker:catalog-family:${key}`
  // Four independently seeded FNV-1a rounds keep this helper platform-neutral
  // while providing a stable 128-bit UUID-shaped catalog namespace.
  const hash32 = (seed: number): string => {
    let hash = seed >>> 0
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16).padStart(8, '0')
  }
  const hex = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35].map(hash32).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((Number.parseInt(hex[16] ?? '0', 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
