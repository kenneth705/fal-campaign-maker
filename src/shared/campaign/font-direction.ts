import { findMentioned, type MentionableAsset } from './asset-mentions'

export interface DirectionFont extends MentionableAsset { family: string }
export type FontDirection = { display?: string; body?: string; captions?: string }

const normalize = (s: string): string => s.toLowerCase().replace(/\.(?:ttf|otf|woff2?)$/i, '').replace(/[^a-z0-9]/g, '')

/** Resolve named families and #font assets in the user's art direction. */
export function fontsFromDirection(text: string, availableFamilies: Array<string | DirectionFont>): FontDirection {
  const fonts = availableFamilies.map((f) => typeof f === 'string' ? { family: f, name: f, assetId: f, role: 'font' } : f)
  const result: FontDirection = {}
  let explicitDisplay = false
  for (const sentence of text.split(/[.;!,\n]+|\band\b/i)) {
    for (const font of fonts) {
      const token = [...sentence.matchAll(/#([A-Za-z0-9_.-]+)/g)].some((m) => findMentioned(m[1]!, fonts)?.assetId === font.assetId)
      const words = sentence.toLowerCase().replace(/[^a-z0-9]+/g, ' ')
      const familyWords = font.family.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      const nameWords = font.name.toLowerCase().replace(/\.(?:ttf|otf|woff2?)$/i, '').replace(/[^a-z0-9]+/g, ' ').trim()
      const named = [familyWords, nameWords].some((name) => name && (` ${words} `).includes(` ${name} `)) ||
        normalize(sentence).includes(normalize(font.family))
      if (!token && !named) continue
      const roleText = sentence.replace(/#[A-Za-z0-9_.-]+/g, '').replace(new RegExp(font.family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), '')
      const body = /\b(body|subhead|copy)\b/i.test(roleText)
      const captions = /\b(captions?|subtitles?)\b/i.test(roleText)
      const display = /\b(display|headlines?|titles?|type)\b/i.test(roleText)
      if (body) result.body = font.family
      if (captions) result.captions = font.family
      if (display) {
        result.display = font.family
        explicitDisplay = true
      } else if (!body && !captions) {
        // A bare mention ("use #Focal and #HAL_Timezone") never overrides a
        // role the client gave explicitly, and never re-roles a font that
        // already has one (e.g. HAL Timezone "for body").
        const hasRole = result.body === font.family || result.captions === font.family || result.display === font.family
        if (!explicitDisplay && !hasRole && !result.display) result.display = font.family
      }
    }
  }
  return result
}
