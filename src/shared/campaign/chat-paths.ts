const localPrefix = '(?:file:\\/\\/|\\/Users\\/|\\/Volumes\\/|\\/private\\/|~\\/)'
const quotedLocalPath = new RegExp(`["'“‘](${localPrefix}[^"'”’]+)["'”’]`, 'g')
const unquotedLocalPath = new RegExp(`${localPrefix}(?:\\\\ |[^\\s"'<>])+`, 'g')
const webLink = /https?:\/\/[^\s<>"']+/gi

function cleanEnd(value: string): string {
  return value.replace(/[.,;:!?)}\]]+$/, '')
}

function normalizeCandidate(candidate: string): string {
  const value = cleanEnd(candidate.trim().replaceAll('\\ ', ' '))
  if (!value.startsWith('file://')) return value
  try {
    const url = new URL(value)
    return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : value
  } catch {
    return value
  }
}

export function extractLocalPathCandidates(text: string): string[] {
  const found = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    // A pasted path may contain ordinary spaces without quoting or escaping them.
    if (/^(?:file:\/\/|\/Users\/|\/Volumes\/|\/private\/|~\/)/.test(trimmed) &&
      trimmed.includes(' ') && !trimmed.includes('\\ ')) {
      found.add(normalizeCandidate(trimmed))
      continue
    }
    const quotedRanges: Array<[number, number]> = []
    for (const match of line.matchAll(quotedLocalPath)) {
      quotedRanges.push([match.index, match.index + match[0].length])
      found.add(normalizeCandidate(match[1]!))
    }
    for (const match of line.matchAll(unquotedLocalPath)) {
      if (quotedRanges.some(([start, end]) => match.index >= start && match.index < end)) continue
      found.add(normalizeCandidate(match[0]))
    }
  }
  return [...found].filter(Boolean)
}

export function extractWebLinks(text: string): string[] {
  return [...new Set([...text.matchAll(webLink)].map((match) => cleanEnd(match[0])))]
}
