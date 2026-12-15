/**
 * What production builds from the user's OWN media (spec: art direction is
 * honoured; a supplied asset the user asked for is never replaced by a
 * generated substitute).
 *
 * Inputs: the concept's media plan / overlays, the brief's art direction
 * (with `#mentions`) and the campaign's supplied assets. Output: which clips
 * cut the motion master, where stills get their background, which images
 * steer generated imagery, which characters sit where, which logo is used.
 *
 * Pure module: no Node imports.
 */
import type { Concept, ConceptOverlay, OverlayMotion, OverlayPosition } from './domain'
import { findMentioned, resolveMentions, type MentionableAsset } from './asset-mentions'

export interface SuppliedAsset extends MentionableAsset {
  source?: 'import' | 'library' | 'generated' | string
}

export interface SuppliedPlan {
  /** Asset ids of supplied clips that replace generated footage + montage (null = generate). */
  footage: string[] | null
  /** Supplied background: an image asset used directly, or a video asset to take a frame from. */
  background: { assetId: string; kind: 'image' | 'video-frame' } | null
  /** Up to 3 supplied images that steer generated imagery toward the user's art style. */
  styleRefs: string[]
  characters: Array<{ assetId: string; position: OverlayPosition; motion: OverlayMotion }>
  /** Logo the user named (null = the default logo choice). */
  logo: string | null
  logoPosition: 'top' | 'top-left' | 'top-right' | null
  /** Human-readable reasons (shown in chat and kept in provenance). */
  notes: string[]
}

const FORBID_FOOTAGE = /\b(?:don'?t|do not|never|no|avoid|without)\b[^.\n]{0,40}\b(?:our|supplied|provided|real|gameplay|existing)?\s*(?:footage|gameplay|clips?|b-?roll)\b/i
const ASK_FOOTAGE = /\b(?:use|using|show|showing|with|from|cut|feature|only)\b[^.\n]{0,60}\b(?:our|my|the|supplied|provided|own|real|actual|existing|game(?:'s)?|in-game)\b[^.\n]{0,30}\b(?:footage|gameplay|clips?|videos?|b-?roll|captures?|recordings?)\b/i
const NOT_GENERATED_VIDEO = /\bnot\s+(?:ai[- ])?generated\s+(?:video|footage)\b|\bno\s+(?:ai[- ])?generated\s+(?:video|footage)\b/i

function footageIntent(artDirection: string): { ask: boolean; forbid: boolean } {
  let ask = false
  let forbid = false
  for (const sentence of artDirection.split(/[.;!?\n]+/)) {
    if (NOT_GENERATED_VIDEO.test(sentence)) {
      ask = true
      continue
    }
    if (FORBID_FOOTAGE.test(sentence)) forbid = true
    else if (ASK_FOOTAGE.test(sentence)) ask = true
  }
  return { ask, forbid }
}

/** True when art direction asks for the supplied footage (a later "don't" in another sentence still forbids). */
export function artDirectionWantsSuppliedFootage(artDirection: string): boolean {
  const intent = footageIntent(artDirection)
  return intent.ask && !intent.forbid
}

export function artDirectionForbidsSuppliedFootage(artDirection: string): boolean {
  return footageIntent(artDirection).forbid
}

/** Position phrase near a mention ("… in the bottom-left corner"), or null. */
export function positionNear(text: string, index: number): OverlayPosition | null {
  const window = text.slice(index, Math.min(text.length, index + 65)).split(/[.;!\n]/)[0]!.toLowerCase()
  if (/(bottom|lower)[\s-]*left/.test(window)) return 'bottom-left'
  if (/(bottom|lower)[\s-]*right/.test(window)) return 'bottom-right'
  if (/(top|upper)[\s-]*left/.test(window)) return 'top-left'
  if (/(top|upper)[\s-]*right/.test(window)) return 'top-right'
  if (/\b(centre|center|middle)\b/.test(window)) return 'center'
  return null
}

function motionNear(text: string, index: number): OverlayMotion {
  const window = text.slice(Math.max(0, index - 60), index + 120).toLowerCase()
  if (/\b(static|still|no motion|not animated|without animation)\b/.test(window)) return 'none'
  if (/\b(idle|breath|bob|loop)/.test(window)) return 'idle'
  return 'pop'
}

const isImage = (a: SuppliedAsset) => a.mediaKind === 'image'
const isVideo = (a: SuppliedAsset) => a.mediaKind === 'video'

/** Resolve a plan reference (name, file name or #token) to a supplied asset. */
export function resolveAssetRef<A extends SuppliedAsset>(ref: string, assets: A[]): A | null {
  return findMentioned(ref.trim().replace(/^#/, ''), assets)
}

export function planSuppliedMedia(input: {
  concept: Pick<Concept, 'mediaPlan' | 'overlays'>
  artDirection: string
  assets: SuppliedAsset[]
  wantsVideo: boolean
}): SuppliedPlan {
  const assets = input.assets.filter((a) => a.source !== 'generated')
  const art = input.artDirection
  const mentions = resolveMentions(art, assets)
  const mentioned = new Set(mentions.mentions.map((m) => m.asset.assetId))
  const notes: string[] = []
  const footagePlan = input.concept.mediaPlan.find((m) => m.role === 'footage')
  const bgPlan = input.concept.mediaPlan.find((m) => m.role === 'background')

  // --- Footage
  const footageRole = assets.filter((a) => isVideo(a) && a.role === 'footage')
  const askedFootage = artDirectionWantsSuppliedFootage(art)
  // Videos the user left as "reference" still count when art direction asks for their footage.
  const footagePool = footageRole.length ? footageRole : askedFootage ? assets.filter((a) => isVideo(a) && (a.role === 'reference' || a.role === 'background')) : []
  let footage: string[] | null = null
  if (input.wantsVideo && footagePool.length && !artDirectionForbidsSuppliedFootage(art) &&
    (footagePlan?.source === 'supplied' || askedFootage || footagePool.some((a) => mentioned.has(a.assetId)))) {
    const named = (footagePlan?.assets ?? []).map((ref) => resolveAssetRef(ref, footagePool)).filter((a): a is SuppliedAsset => a !== null)
    const picked = named.length ? named : footagePool.filter((a) => mentioned.has(a.assetId)).length ? footagePool.filter((a) => mentioned.has(a.assetId)) : footagePool
    footage = [...new Set(picked.map((a) => a.assetId))].slice(0, 8)
    notes.push(`Video uses your footage (${picked.slice(0, 8).map((a) => a.name).join(', ')}) — no generated video.`)
  }

  // --- Characters: planned overlays, then #mentions of character art with a position.
  const characters: SuppliedPlan['characters'] = []
  const addCharacter = (asset: SuppliedAsset, position: OverlayPosition, motion: OverlayMotion) => {
    if (asset.role === 'logo') return
    if (characters.some((c) => c.assetId === asset.assetId || c.position === position)) return
    characters.push({ assetId: asset.assetId, position, motion })
  }
  for (const overlay of input.concept.overlays ?? ([] as ConceptOverlay[])) {
    const asset = resolveAssetRef(overlay.asset, assets.filter(isImage))
    if (asset) addCharacter(asset, overlay.position, overlay.motion)
    else notes.push(`Overlay "${overlay.asset}" is not one of this campaign's images, so it was left out.`)
  }
  for (const m of mentions.mentions) {
    if (!isImage(m.asset) || m.asset.role === 'logo' || m.asset.role === 'background') continue
    const at = art.toLowerCase().indexOf(`#${m.token.toLowerCase()}`)
    if (/\b(?:don'?t|do not|never|no|not|without|avoid|skip)\b[^.,;\n]{0,20}$/i.test(art.slice(Math.max(0, at - 30), at))) continue
    const position = positionNear(art, at)
    if (m.asset.role === 'character' || position) addCharacter(m.asset, position ?? 'bottom-left', motionNear(art, at))
  }
  // Character art named in plain words ("show Poppers in the bottom-left").
  const lowerArt = art.toLowerCase()
  const seenStems = new Set<string>()
  for (const a of assets.filter((x) => isImage(x) && x.role === 'character')) {
    const stem = a.name.replace(/[_\s-]*(left|right|idle|front|back|side|\d+)$/i, '').toLowerCase()
    if (stem.length < 3 || seenStems.has(stem)) continue
    const at = lowerArt.search(new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    if (at < 0) continue
    // "Don't use Otto" / "no Otto" names a character to keep OUT.
    if (/\b(?:don'?t|do not|never|no|not|without|avoid|skip)\b[^.,;\n]{0,20}$/i.test(art.slice(Math.max(0, at - 30), at))) continue
    seenStems.add(stem)
    addCharacter(a, positionNear(art, at) ?? 'bottom-left', motionNear(art, at))
  }
  for (const c of characters) {
    const a = assets.find((x) => x.assetId === c.assetId)!
    notes.push(`${a.name} placed ${c.position.replace('-', ' ')}${c.motion === 'none' ? '' : c.motion === 'pop' ? ' (pops in, then idles on video)' : ' (idle motion on video)'}.`)
  }

  // --- Logo: one the user named.
  const logoMention = mentions.mentions.find((m) => m.asset.role === 'logo')
  const logo = logoMention?.asset.assetId ?? null
  const logoAt = logoMention ? art.toLowerCase().indexOf(`#${logoMention.token.toLowerCase()}`) : -1
  const logoPhrase = logoAt < 0 ? '' : art.slice(logoAt).split(/[.;!\n]/)[0]!.toLowerCase()
  const logoPosition = /\btop[\s-]*left\b/.test(logoPhrase) ? 'top-left' : /\btop[\s-]*right\b/.test(logoPhrase) ? 'top-right' : /\btop\b/.test(logoPhrase) ? 'top' : null
  for (let i = characters.length - 1; i >= 0; i--) if (characters[i]!.assetId === logo) characters.splice(i, 1)

  // --- Background
  let background: SuppliedPlan['background'] = null
  const bgImages = assets.filter((a) => isImage(a) && a.role === 'background')
  if (bgPlan?.source === 'supplied') {
    const named = (bgPlan.assets ?? []).map((ref) => resolveAssetRef(ref, assets)).find((a) => a && (isImage(a) || isVideo(a))) ?? null
    const mentionedBg = mentions.mentions.map((m) => m.asset).find((a) => a.role === 'background' && (isImage(a) || isVideo(a))) ?? null
    const pick = named ?? mentionedBg ?? bgImages[0] ?? (footage?.length ? assets.find((a) => a.assetId === footage![0]) : null) ?? footagePool[0] ?? null
    if (pick) {
      background = { assetId: pick.assetId, kind: isVideo(pick) ? 'video-frame' : 'image' }
      notes.push(`Stills use ${isVideo(pick) ? `a frame of ${pick.name}` : pick.name} as the background.`)
    }
  }

  // --- Style references for anything still generated (never logos).
  const refPool = [
    ...mentions.mentions.map((m) => m.asset).filter((a) => isImage(a) && a.role !== 'logo'),
    ...assets.filter((a) => isImage(a) && a.role === 'background'),
    ...assets.filter((a) => isImage(a) && a.role === 'character'),
    ...assets.filter((a) => isImage(a) && (a.role === 'reference' || a.role === 'product'))
  ]
  const styleRefs = background?.kind === 'image' ? [] : [...new Set(refPool.map((a) => a.assetId))].slice(0, 3)
  return { footage, background, styleRefs, characters, logo, logoPosition, notes }
}

/** Replace `#tokens` in text sent to an image/video/voice model with plain asset descriptions. */
export function detokenize(text: string, assets: SuppliedAsset[]): string {
  return text.replace(/(^|[^A-Za-z0-9_.#&-])#([A-Za-z0-9_.-]*[A-Za-z0-9_])/g, (whole, lead: string, token: string) => {
    const asset = findMentioned(token, assets)
    return asset ? `${lead}the supplied ${asset.role} "${asset.name}"` : whole
  })
}
