export type ImportClassification = {
  role: 'logo' | 'product' | 'background' | 'footage' | 'character' | 'font' | 'guide' | 'audio' | 'reference' | 'brief'
  scope: 'brand' | 'product' | 'campaign'
} | { skip: string }

const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'])
const videoExtensions = new Set(['mp4', 'mov', 'webm'])
const logoExtensions = new Set([...imageExtensions, 'pdf', 'ai', 'eps'])
const fontExtensions = new Set(['ttf', 'otf', 'woff', 'woff2'])
const audioExtensions = new Set(['wav', 'mp3', 'm4a', 'aac', 'aiff'])
const briefExtensions = new Set(['txt', 'md', 'rtf', 'docx'])

export function classifyImport(fileName: string, relPath: string): ImportClassification {
  const parts = relPath.replaceAll('\\', '/').split('/').filter(Boolean)
  const name = fileName.toLowerCase()
  if (
    fileName.startsWith('.') ||
    parts.some((part) => part.startsWith('.') || part.toLowerCase() === '__macosx') ||
    name === '.ds_store' ||
    name === 'thumbs.db'
  ) return { skip: 'hidden/system file' }

  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  const parent = parts.slice(0, -1).join('/').toLowerCase()
  const context = `${parent}/${name}`

  if (fontExtensions.has(extension)) return { role: 'font', scope: 'brand' }
  if (logoExtensions.has(extension) && /logo|lockup|wordmark/.test(context)) {
    return { role: 'logo', scope: 'brand' }
  }
  if (extension === 'pdf' && /brand|guide|guideline/.test(context)) {
    return { role: 'guide', scope: 'brand' }
  }
  // Supplied clips production can cut from (gameplay captures, b-roll, demos).
  if (videoExtensions.has(extension) && /footage|gameplay|capture|clips?(?:$|[^a-z])|(?:^|[^a-z])live(?:$|[^a-z])|b-?roll|trailer|demo/.test(context)) {
    return { role: 'footage', scope: 'campaign' }
  }
  // Character / mascot art production can place as an overlay.
  if ((imageExtensions.has(extension) || videoExtensions.has(extension)) && /characters?|(?:^|[^a-z])npcs?(?:$|[^a-z])|mascot|(?:^|[^a-z])cast(?:$|[^a-z])/.test(context)) {
    return { role: 'character', scope: 'campaign' }
  }
  if (imageExtensions.has(extension) && /product|packshot/.test(context)) {
    return { role: 'product', scope: 'product' }
  }
  if ((imageExtensions.has(extension) || videoExtensions.has(extension)) &&
    (/background|backdrop/.test(context) || /(?:^|[^a-z])bg(?:$|[^a-z])/.test(context))) {
    return { role: 'background', scope: 'campaign' }
  }
  if (audioExtensions.has(extension)) return { role: 'audio', scope: 'campaign' }
  if (briefExtensions.has(extension) || (extension === 'pdf' && /brief/.test(name))) {
    return { role: 'brief', scope: 'campaign' }
  }
  return { role: 'reference', scope: 'campaign' }
}
