import type { SheetStylePreset, SheetType } from '@shared/domain/character-sheet'

const LAYOUTS: Record<SheetType, string> = {
  production:
    "character model sheet in three sections, left section one large head-and-shoulders hero panel, middle section four full-body panels in one horizontal row, right section the character's signature carried items and footwear isolated as clean equipment breakouts, flat neutral grey backdrop, thin vertical dividers, no captions, labels, numbers or text anywhere",
  turnaround:
    'character model sheet, four full-body panels in one horizontal row, evenly spaced, flat neutral grey backdrop, thin vertical dividers, no captions, labels, numbers or text anywhere',
  'turnaround-expressions':
    'character model sheet in two sections, upper section four full-body panels in one horizontal row, lower section six head-and-shoulders panels in a 3x2 grid, three across and two down, flat neutral grey backdrop, thin dividers, no captions, labels, numbers or text anywhere'
}

const IDENTITY_HOLD = 'same character, same wardrobe, same proportions in every panel'
const TURNAROUND_VIEWS = `angles in order: front view, three-quarter view turned toward the character's left, left side profile, back view; ${IDENTITY_HOLD}`
const EXPRESSION_VIEWS =
  'expressions in order: neutral, warm smile, laughing, concerned, angry, surprised; one expression per panel, exactly six panels'
const PRODUCTION_VIEWS = `hero panel content: head-and-shoulders, front-facing; angles in order: front view, three-quarter view turned toward the character's left, left side profile, back view; signature carried items and footwear shown individually without the character; ${IDENTITY_HOLD}`

const LIGHT =
  'even frontal key, soft fill, mild rim separating the figure from the backdrop, consistent across all panels'

const PRESETS: Record<SheetStylePreset, { style: string; negative: string }> = {
  'photoreal-unretouched': {
    style:
      'documentary portrait photography, 85mm, visible skin texture, pores and fine lines intact, no beauty retouching, neutral colour',
    negative:
      'airbrushed skin, plastic sheen, symmetrical face, beauty filter, waxy highlights, over-sharpened eyes, HDR, teeth whitening'
  },
  editorial: {
    style:
      'editorial fashion photography, controlled studio strobe, clean colour separation, magazine finish',
    negative: 'snapshot lighting, muddy shadows, cluttered background, motion blur'
  },
  anime: {
    style:
      'cel-shaded anime, clean line weight, flat colour fills, limited gradient, production model-sheet finish',
    negative: 'photoreal skin, 3D shading, western cartoon proportions, sketchy lines, watermark'
  },
  'stylized-3d': {
    style:
      'stylized 3D character render, appealing proportions, subsurface skin scattering, soft studio key, feature-animation finish',
    negative: 'photoreal pores, uncanny realism, hard plastic, flat lighting'
  },
  'game-concept': {
    style:
      'game character concept art, painterly rendering, orthographic turnaround discipline, neutral grey backdrop, production art finish',
    negative:
      'photobash, perspective distortion between panels, painted background scenery, signature'
  }
}

export interface BuildSheetPromptInput {
  identity: string
  wardrobe: string
  sheetType: SheetType
  stylePreset: SheetStylePreset
  portraitAnchored?: boolean
}

export interface SheetPromptSlots {
  layout: string
  identity: string
  wardrobe: string
  views: string
  style: string
  light: string
  negative: string
}

export const POSITIVE_PROMPT_WORD_LIMIT = 280

export function countWords(value: string): number {
  const trimmed = value.trim()
  return trimmed ? trimmed.split(/\s+/u).length : 0
}

function joinPositiveSlots(slots: SheetPromptSlots): string {
  return [slots.layout, slots.identity, slots.wardrobe, slots.views, slots.style, slots.light]
    .filter(Boolean)
    .join('. ')
}

/** Keep the fixed, measured slots intact and shed identity detail from the end only. */
export function capPositivePrompt(
  slots: SheetPromptSlots,
  wordLimit = POSITIVE_PROMPT_WORD_LIMIT
): { slots: SheetPromptSlots; prompt: string; cutIdentity: string } {
  const originalIdentity = slots.identity.trim()
  let identity = originalIdentity
  let prompt = joinPositiveSlots({ ...slots, identity })

  while (countWords(prompt) > wordLimit && identity) {
    const sentences = identity.match(/[^.!?]+[.!?]*/gu)?.map((sentence) => sentence.trim()) ?? []
    if (sentences.length > 1) {
      sentences.pop()
      identity = sentences.join(' ').trim()
    } else {
      identity = identity.replace(/\s*\S+\s*$/u, '').trim()
    }
    prompt = joinPositiveSlots({ ...slots, identity })
  }

  if (countWords(prompt) > wordLimit) {
    throw new Error(`Fixed character-sheet prompt slots exceed the ${wordLimit}-word limit`)
  }
  const cappedSlots = { ...slots, identity }
  const retainedIdentityWords = countWords(identity)
  const cutIdentity = originalIdentity.split(/\s+/u).slice(retainedIdentityWords).join(' ')
  return {
    slots: cappedSlots,
    prompt,
    cutIdentity
  }
}

export function ideogramStyleForPreset(stylePreset: SheetStylePreset): 'REALISTIC' | 'AUTO' {
  return stylePreset === 'photoreal-unretouched' ? 'REALISTIC' : 'AUTO'
}

export function buildSheetPrompt(input: BuildSheetPromptInput): {
  prompt: string
  negative: string
  imageSize: 'landscape_16_9' | 'portrait_4_3'
  slots: SheetPromptSlots
  cutIdentity: string
} {
  const preset = PRESETS[input.stylePreset]
  const slots: SheetPromptSlots = {
    layout: LAYOUTS[input.sheetType],
    identity: input.identity.trim(),
    wardrobe: input.wardrobe.trim(),
    views:
      input.sheetType === 'production'
        ? PRODUCTION_VIEWS
        : input.sheetType === 'turnaround'
          ? TURNAROUND_VIEWS
          : `${TURNAROUND_VIEWS.slice(0, -IDENTITY_HOLD.length)}${EXPRESSION_VIEWS}; ${IDENTITY_HOLD}`,
    style: preset.style,
    light: LIGHT,
    negative: preset.negative
  }
  if (input.portraitAnchored) {
    // Keep source precedence inside the existing identity-hold view clause.
    // capPositivePrompt budgets these words without changing slot order,
    // measured layout, fixed style, or the separate negative tail.
    slots.views +=
      '; approved portrait overrides conflicting written face, hair, age, proportions and wardrobe'
  }
  const capped = capPositivePrompt(slots)
  return {
    prompt: capped.prompt,
    negative: slots.negative,
    imageSize: input.sheetType === 'turnaround-expressions' ? 'portrait_4_3' : 'landscape_16_9',
    slots: capped.slots,
    cutIdentity: capped.cutIdentity
  }
}

export function mapBibleStyleToPreset(
  visualStyle: string,
  styleKeywords: string[]
): SheetStylePreset {
  const text = `${visualStyle} ${styleKeywords.join(' ')}`.toLowerCase()
  if (/anime|animated|cel/.test(text)) return 'anime'
  if (/stop.?motion|claymation|clay|puppet|felt|miniature|handcraft|handmade/.test(text)) {
    return 'stylized-3d'
  }
  if (/3d|pixar|cg/.test(text)) return 'stylized-3d'
  if (/concept|painterly|game/.test(text)) return 'game-concept'
  if (/fashion|editorial/.test(text)) return 'editorial'
  return 'photoreal-unretouched'
}
