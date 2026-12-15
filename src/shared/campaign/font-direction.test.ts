import { describe, expect, it } from 'vitest'
import { fontsFromDirection } from './font-direction'

describe('fontsFromDirection', () => {
  it('chooses the named display and caption font instead of the older first font', () => {
    const art = 'Drybrush font for display type. Burned-in Drybrush captions on all video.'
    expect(fontsFromDirection(art, ['Trash Pixel 5x8', 'Drybrush'])).toEqual({ display: 'Drybrush', captions: 'Drybrush' })
  })

  it('resolves case, spacing, file stems, and #font tokens with distinct roles', () => {
    const fonts = [
      { assetId: 'f1', family: 'Trash Pixel 5x8', name: 'Trash Pixel 5x8.ttf', role: 'font' },
      { assetId: 'f2', family: 'Drybrush', name: 'Drybrush.ttf', role: 'font' }
    ]
    expect(fontsFromDirection('#Drybrush.ttf for headlines. trashpixel5x8 for body copy. #Drybrush for subtitles.', fonts))
      .toEqual({ display: 'Drybrush', body: 'Trash Pixel 5x8', captions: 'Drybrush' })
  })

  it('defaults an unqualified font mention to display', () => {
    expect(fontsFromDirection('Use DRYBRUSH.ttf.', ['Trash Pixel 5x8', 'Drybrush'])).toEqual({ display: 'Drybrush' })
  })

  it('keeps roles separate when two font requests share a sentence', () => {
    expect(fontsFromDirection('Drybrush for display and Trash Pixel 5x8 for body copy', ['Trash Pixel 5x8', 'Drybrush']))
      .toEqual({ display: 'Drybrush', body: 'Trash Pixel 5x8' })
  })

  it('a later bare mention never overrides explicit roles (live brief 2026-10-01)', () => {
    const text = 'Monochrome fal look, the brand fonts (Focal for headlines, HAL Timezone for body). Use #fal-lockup-white unaltered, with #Focal and #HAL_Timezone.'
    expect(fontsFromDirection(text, ['Focal', 'HAL Timezone'])).toEqual({ display: 'Focal', body: 'HAL Timezone' })
  })
})
