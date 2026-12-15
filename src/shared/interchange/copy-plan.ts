export interface MediaCopyPlanEntry {
  revisionId: string
  targetRelativePath: string
}

const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/** A portable, human-readable filename stem (without an extension). */
export function sanitizeFileStem(value: string): string {
  let stem = [...value]
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/^[. ]+|[. ]+$/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 80)
    .replace(/[. ]+$/g, '')
  if (!stem) stem = 'clip'
  if (WINDOWS_RESERVED_BASENAME.test(stem.split('.')[0] ?? stem)) stem = `_${stem}`
  return stem
}

function cleanExtension(extension: string): string {
  const cleaned = [...extension]
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .replace(/^\.+/, '')
    .replace(/[\\/:*?"<>|]/g, '')
  return cleaned || 'bin'
}

export function buildMediaCopyPlan(
  entries: Array<{ revisionId: string; displayName: string; extension: string }>
): MediaCopyPlanEntry[] {
  const unique = new Map<string, { revisionId: string; displayName: string; extension: string }>()
  const ordered = [...entries].sort((left, right) =>
    left.revisionId < right.revisionId
      ? -1
      : left.revisionId > right.revisionId
        ? 1
        : left.displayName < right.displayName
          ? -1
          : left.displayName > right.displayName
            ? 1
            : left.extension < right.extension
              ? -1
              : left.extension > right.extension
                ? 1
                : 0
  )
  for (const entry of ordered) {
    if (!unique.has(entry.revisionId)) unique.set(entry.revisionId, entry)
  }

  const used = new Set<string>()
  return [...unique.values()]
    .map((entry) => {
      const stem = `${sanitizeFileStem(entry.displayName)}-${entry.revisionId.slice(0, 8)}`
      const extension = cleanExtension(entry.extension)
      let filename = `${stem}.${extension}`
      let suffix = 2
      while (used.has(filename.toLocaleLowerCase('en-US'))) {
        filename = `${stem}-${suffix}.${extension}`
        suffix += 1
      }
      used.add(filename.toLocaleLowerCase('en-US'))
      return { revisionId: entry.revisionId, targetRelativePath: `media/${filename}` }
    })
}
