import { describe, expect, it } from 'vitest'
import { classifyImport } from '@shared/campaign/import-classify'

describe('classifyImport', () => {
  it.each([
    ['brand.ttf', 'Brand/brand.ttf', 'font', 'brand'],
    ['wordmark.ai', 'Brand/wordmark.ai', 'logo', 'brand'],
    ['mark.svg', 'Logo/mark.svg', 'logo', 'brand'],
    ['identity.pdf', 'brand guidelines/identity.pdf', 'guide', 'brand'],
    ['front.webp', 'packshots/front.webp', 'product', 'product'],
    ['bg.mov', 'Scenes/bg.mov', 'background', 'campaign'],
    ['voice.aiff', 'Audio/voice.aiff', 'audio', 'campaign'],
    ['brief.docx', 'brief.docx', 'brief', 'campaign'],
    ['notes.md', 'notes.md', 'brief', 'campaign'],
    ['campaign-brief.pdf', 'campaign-brief.pdf', 'brief', 'campaign'],
    ['photo.jpeg', 'photo.jpeg', 'reference', 'campaign'],
    ['design.psd', 'design.psd', 'reference', 'campaign'],
    ['art.ai', 'art.ai', 'reference', 'campaign']
  ])('%s in %s is %s/%s', (name, relPath, role, scope) => {
    expect(classifyImport(name, relPath)).toEqual({ role, scope })
  })

  it.each([
    ['.secret.png', '.secret.png'],
    ['mark.png', '.hidden/mark.png'],
    ['.DS_Store', '.DS_Store'],
    ['Thumbs.db', 'Thumbs.db'],
    ['mark.png', '__MACOSX/mark.png']
  ])('skips system path %s in %s', (name, relPath) => {
    expect(classifyImport(name, relPath)).toHaveProperty('skip')
  })

  it('applies role precedence before generic reference and brief rules', () => {
    expect(classifyImport('logo-brief.pdf', 'logo-brief.pdf')).toEqual({ role: 'logo', scope: 'brand' })
    expect(classifyImport('logo-product.png', 'logo-product.png')).toEqual({ role: 'logo', scope: 'brand' })
    expect(classifyImport('product-bg.png', 'product-bg.png')).toEqual({ role: 'product', scope: 'product' })
    expect(classifyImport('brand.pdf', 'brand.pdf')).toEqual({ role: 'guide', scope: 'brand' })
  })
})
