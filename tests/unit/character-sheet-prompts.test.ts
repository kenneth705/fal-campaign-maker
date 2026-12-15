import { describe, expect, it } from 'vitest'
import {
  buildSheetPrompt,
  countWords,
  ideogramStyleForPreset,
  mapBibleStyleToPreset
} from '@main/services/character-sheet-prompts'
import type { SheetStylePreset } from '@shared/domain/character-sheet'

const DESCRIPTION = 'A weathered harbor pilot in a navy wool coat'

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

describe('character sheet prompts', () => {
  it('uses the verbatim layout for each supported sheet type', () => {
    expect(
      buildSheetPrompt({
        identity: DESCRIPTION,
        wardrobe: '',
        sheetType: 'production',
        stylePreset: 'photoreal-unretouched'
      }).slots.layout
    ).toBe(
      "character model sheet in three sections, left section one large head-and-shoulders hero panel, middle section four full-body panels in one horizontal row, right section the character's signature carried items and footwear isolated as clean equipment breakouts, flat neutral grey backdrop, thin vertical dividers, no captions, labels, numbers or text anywhere"
    )
    expect(
      buildSheetPrompt({
        identity: DESCRIPTION,
        wardrobe: '',
        sheetType: 'turnaround',
        stylePreset: 'photoreal-unretouched'
      }).slots.layout
    ).toBe(
      'character model sheet, four full-body panels in one horizontal row, evenly spaced, flat neutral grey backdrop, thin vertical dividers, no captions, labels, numbers or text anywhere'
    )
    expect(
      buildSheetPrompt({
        identity: DESCRIPTION,
        wardrobe: '',
        sheetType: 'turnaround-expressions',
        stylePreset: 'photoreal-unretouched'
      }).slots.layout
    ).toBe(
      'character model sheet in two sections, upper section four full-body panels in one horizontal row, lower section six head-and-shoulders panels in a 3x2 grid, three across and two down, flat neutral grey backdrop, thin dividers, no captions, labels, numbers or text anywhere'
    )
  })

  it('pins the calibrated existing views strings byte-for-byte', () => {
    expect(
      buildSheetPrompt({
        identity: DESCRIPTION,
        wardrobe: '',
        sheetType: 'turnaround',
        stylePreset: 'photoreal-unretouched'
      }).slots.views
    ).toBe(
      "angles in order: front view, three-quarter view turned toward the character's left, left side profile, back view; same character, same wardrobe, same proportions in every panel"
    )
    expect(
      buildSheetPrompt({
        identity: DESCRIPTION,
        wardrobe: '',
        sheetType: 'turnaround-expressions',
        stylePreset: 'photoreal-unretouched'
      }).slots.views
    ).toBe(
      "angles in order: front view, three-quarter view turned toward the character's left, left side profile, back view; expressions in order: neutral, warm smile, laughing, concerned, angry, surprised; one expression per panel, exactly six panels; same character, same wardrobe, same proportions in every panel"
    )
  })

  it('builds the landscape production sheet with the requested zones and views', () => {
    const built = buildSheetPrompt({
      identity: DESCRIPTION,
      wardrobe: '',
      sheetType: 'production',
      stylePreset: 'editorial'
    })
    expect(built.slots.layout).toContain('flat neutral grey backdrop')
    expect(built.slots.layout).toContain('thin vertical dividers')
    expect(built.slots.layout).toContain('head-and-shoulders hero panel')
    expect(built.slots.layout).toContain('equipment breakouts')
    expect(built.slots.layout).toContain('no captions, labels, numbers or text anywhere')
    expect(built.slots.views).toContain(
      "front view, three-quarter view turned toward the character's left, left side profile, back view"
    )
    expect(built.slots.views).toContain('hero panel content: head-and-shoulders, front-facing')
    expect(built.slots.views).toContain('shown individually without the character')
    expect(built.slots.views).not.toMatch(/row|section/)
    expect(built.slots.views).toContain(
      'same character, same wardrobe, same proportions in every panel'
    )
    expect(built.imageSize).toBe('landscape_16_9')
  })

  it.each(Object.entries(PRESETS) as Array<[SheetStylePreset, (typeof PRESETS)[SheetStylePreset]]>)(
    'keeps the %s style and negative tail paired',
    (stylePreset, expected) => {
      const built = buildSheetPrompt({
        identity: DESCRIPTION,
        wardrobe: '',
        sheetType: 'turnaround',
        stylePreset
      })
      expect(built.slots.style).toBe(expected.style)
      expect(built.slots.negative).toBe(expected.negative)
      expect(built.negative).toBe(expected.negative)
      for (const [otherPreset, other] of Object.entries(PRESETS)) {
        if (otherPreset !== stylePreset) expect(built.slots.negative).not.toBe(other.negative)
      }
    }
  )

  it('puts the identity-hold phrase exactly once at the end of combined views', () => {
    const views = buildSheetPrompt({
      identity: DESCRIPTION,
      wardrobe: '',
      sheetType: 'turnaround-expressions',
      stylePreset: 'anime'
    }).slots.views
    const hold = 'same character, same wardrobe, same proportions in every panel'
    expect(views.split(hold)).toHaveLength(2)
    expect(views.endsWith(hold)).toBe(true)
    expect(views).toContain(
      'back view; expressions in order: neutral, warm smile, laughing, concerned, angry, surprised'
    )
  })

  it('assembles unlabeled positive slots without an empty-wardrobe double period', () => {
    const built = buildSheetPrompt({
      identity: `  ${DESCRIPTION}  `,
      wardrobe: '',
      sheetType: 'turnaround',
      stylePreset: 'editorial'
    })
    expect(built.slots.identity).toBe(DESCRIPTION)
    expect(built.slots.wardrobe).toBe('')
    expect(built.prompt).not.toMatch(/LAYOUT:|IDENTITY:|WARDROBE:|VIEWS:|STYLE:|LIGHT:|NEGATIVE:/)
    expect(built.prompt).not.toContain('..')
    expect(built.prompt).not.toContain(built.negative)
    expect(built.imageSize).toBe('landscape_16_9')
  })

  it('caps the six positive slots at 280 words by truncating identity only', () => {
    const firstSentence = Array.from({ length: 140 }, (_, index) => `anchor${index}`).join(' ')
    const finalSentence = Array.from({ length: 100 }, (_, index) => `tail${index}`).join(' ')
    const wardrobe = 'pressed navy wool coat, brown leather boots, weathered condition'
    const built = buildSheetPrompt({
      identity: `${firstSentence}. ${finalSentence}.`,
      wardrobe,
      sheetType: 'turnaround-expressions',
      stylePreset: 'photoreal-unretouched'
    })

    expect(countWords(built.prompt)).toBeLessThanOrEqual(280)
    expect(built.slots.identity).toBe(firstSentence + '.')
    expect(built.cutIdentity).toBe(finalSentence + '.')
    expect(built.slots.wardrobe).toBe(wardrobe)
    expect(built.slots.layout).toContain('upper section four full-body panels')
    expect(built.slots.views).toContain('expressions in order')
  })

  it.each([
    ['photoreal-unretouched', 'REALISTIC'],
    ['editorial', 'AUTO'],
    ['anime', 'AUTO'],
    ['stylized-3d', 'AUTO'],
    ['game-concept', 'AUTO']
  ] as const)('maps %s to Ideogram style %s', (preset, expected) => {
    expect(ideogramStyleForPreset(preset)).toBe(expected)
  })

  it.each([
    ['hand-drawn', ['animated series'], 'anime'],
    ['stop-motion felt puppets', [], 'stylized-3d'],
    ['claymation', [], 'stylized-3d'],
    ['Pixar-like 3D', [], 'stylized-3d'],
    ['painterly', ['game concept'], 'game-concept'],
    ['fashion photography', ['editorial'], 'editorial'],
    ['naturalistic cinema', ['available light'], 'photoreal-unretouched']
  ] as const)(
    'maps bible style %s with keywords through the ordered heuristic',
    (visualStyle, styleKeywords, expected) => {
      expect(mapBibleStyleToPreset(visualStyle, [...styleKeywords])).toBe(expected)
    }
  )

  it('honors the first matching bible heuristic', () => {
    expect(mapBibleStyleToPreset('anime 3D fashion game', [])).toBe('anime')
  })
})
