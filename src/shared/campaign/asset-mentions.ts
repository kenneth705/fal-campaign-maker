/**
 * `#mentions` of campaign assets inside free text (art direction, chat).
 *
 * The stored text stays plain: a mention is `#` + a readable token derived
 * from the asset name (`#Logo_july`, `#PopperLeft`). Duplicate names get a
 * short suffix (`#Logo-2`). Resolution is case-insensitive and ignores a file
 * extension, so `#logo_july.webp` still finds "Logo_july".
 *
 * Pure module: no Node imports (CLAUDE.md hard rule).
 */

export interface MentionableAsset {
  assetId: string
  name: string
  role: string
  mediaKind?: 'image' | 'video' | 'audio' | string
  width?: number | null
  height?: number | null
  durationSec?: number | null
}

export interface ResolvedMention<A extends MentionableAsset = MentionableAsset> {
  token: string
  asset: A
}

export interface MentionResolution<A extends MentionableAsset = MentionableAsset> {
  mentions: Array<ResolvedMention<A>>
  /** Tokens that match no asset (reported back to the user plainly). */
  unknown: string[]
}

/** Characters a token may contain (no spaces; `#` ends at the first other char). */
const TOKEN_CHARS = 'A-Za-z0-9_.\\-'
const MENTION_RE = new RegExp(`(^|[^${TOKEN_CHARS}#&])#([${TOKEN_CHARS}]*[A-Za-z0-9_])`, 'g')

const stripExt = (s: string): string => s.replace(/\.(png|jpe?g|webp|gif|svg|mp4|mov|wav|mp3|m4a|aac|aiff|pdf|psd|ai|eps|ttf|otf|woff2?)$/i, '')
const norm = (s: string): string => stripExt(s.trim()).toLowerCase().replace(/[\s_-]+/g, '_')

/** Readable token base for an asset name: spaces → `_`, other punctuation dropped. */
export function tokenBase(name: string): string {
  const base = stripExt(name.trim())
    .replace(/\s+/g, '_')
    .replace(new RegExp(`[^${TOKEN_CHARS}]`, 'g'), '')
    .replace(/^[._-]+|[._-]+$/g, '')
  return base || 'asset'
}

/**
 * Stable token per asset (input order = creation order, so the first asset of
 * a name keeps the bare token and later duplicates get `-2`, `-3`, …).
 */
export function mentionTokens<A extends MentionableAsset>(assets: A[]): Map<string, A> {
  const out = new Map<string, A>()
  const taken = new Set<string>()
  for (const asset of assets) {
    const base = tokenBase(asset.name)
    let token = base
    for (let n = 2; taken.has(token.toLowerCase()); n++) token = `${base}-${n}`
    taken.add(token.toLowerCase())
    out.set(token, asset)
  }
  return out
}

/** The token for one asset among a campaign's assets. */
export function tokenFor<A extends MentionableAsset>(asset: A, assets: A[]): string {
  for (const [token, a] of mentionTokens(assets)) if (a.assetId === asset.assetId) return token
  return tokenBase(asset.name)
}

/** Raw `#tokens` in text, in order, without duplicates. */
export function extractMentionTokens(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const m of text.matchAll(MENTION_RE)) {
    const token = m[2]!
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(token)
  }
  return out
}

/** Find the asset a token names: exact token, then normalized name (extension-insensitive). */
export function findMentioned<A extends MentionableAsset>(token: string, assets: A[]): A | null {
  const tokens = mentionTokens(assets)
  const lower = token.toLowerCase()
  for (const [t, a] of tokens) if (t.toLowerCase() === lower) return a
  const stripped = stripExt(token).toLowerCase()
  for (const [t, a] of tokens) if (t.toLowerCase() === stripped) return a
  const wanted = norm(token)
  return assets.find((a) => norm(a.name) === wanted) ?? assets.find((a) => norm(tokenBase(a.name)) === wanted) ?? null
}

export function resolveMentions<A extends MentionableAsset>(text: string, assets: A[]): MentionResolution<A> {
  const mentions: Array<ResolvedMention<A>> = []
  const unknown: string[] = []
  for (const token of extractMentionTokens(text)) {
    const asset = findMentioned(token, assets)
    if (asset) {
      if (!mentions.some((m) => m.asset.assetId === asset.assetId && m.token.toLowerCase() === token.toLowerCase())) mentions.push({ token, asset })
    } else unknown.push(token)
  }
  return { mentions, unknown }
}

/** "image 1200×800" / "video 12.0 s 1920×1080" — what a prompt needs to know about an asset. */
export function describeAssetMedia(asset: MentionableAsset): string {
  const parts: string[] = [asset.mediaKind ?? 'file']
  if (asset.durationSec && asset.mediaKind !== 'image') parts.push(`${asset.durationSec.toFixed(1)} s`)
  if (asset.width && asset.height) parts.push(`${asset.width}×${asset.height}`)
  return parts.join(' ')
}

/** Prompt lines mapping each mention to its asset: `#Logo_july = asset 'Logo_july' (logo, image 1200×800)`. */
export function mentionPromptLines(resolution: MentionResolution): string[] {
  return [
    ...resolution.mentions.map((m) => `#${m.token} = asset '${m.asset.name}' (${m.asset.role}, ${describeAssetMedia(m.asset)})`),
    ...resolution.unknown.map((t) => `#${t} = NOT one of this campaign's assets (ignore it; do not invent a file)`)
  ]
}

/** Plain-language note for unknown tokens, or null. */
export function unknownMentionNote(unknown: string[]): string | null {
  if (!unknown.length) return null
  const list = unknown.map((t) => `#${t}`)
  return `${list.join(', ')} ${unknown.length === 1 ? "isn't one of this campaign's assets" : "aren't among this campaign's assets"} — type # to pick from the list.`
}

/**
 * The `#query` being typed at `caret`, or null. Used by the autocomplete:
 * `start` is the index of the `#`.
 */
export function activeMentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const m = new RegExp(`(^|[^${TOKEN_CHARS}#&])#([${TOKEN_CHARS}]*)$`).exec(before)
  if (!m) return null
  return { start: before.length - m[2]!.length - 1, query: m[2]! }
}

/** Replace the active `#query` with `#token ` and return the new text + caret. */
export function insertMention(text: string, start: number, caret: number, token: string): { text: string; caret: number } {
  const after = text.slice(caret).replace(new RegExp(`^[${TOKEN_CHARS}]*`), '')
  const insert = `#${token}${after.startsWith(' ') || after.startsWith('\n') ? '' : ' '}`
  return { text: `${text.slice(0, start)}${insert}${after}`, caret: start + insert.length }
}

/** Autocomplete ranking: prefix match on token/name first, then substring, then role. */
export function filterMentionCandidates<A extends MentionableAsset>(assets: A[], query: string, limit = 8): Array<{ token: string; asset: A }> {
  const q = query.toLowerCase()
  const all = [...mentionTokens(assets)].map(([token, asset]) => ({ token, asset }))
  if (!q) return all.slice(0, limit)
  const score = (c: { token: string; asset: A }): number => {
    const t = c.token.toLowerCase()
    const n = c.asset.name.toLowerCase()
    if (t.startsWith(q) || n.startsWith(q)) return 0
    if (t.includes(q) || n.includes(q)) return 1
    if (c.asset.role.toLowerCase().startsWith(q)) return 2
    return 9
  }
  return all.map((c) => ({ c, s: score(c) })).filter((x) => x.s < 9).sort((a, b) => a.s - b.s).slice(0, limit).map((x) => x.c)
}
