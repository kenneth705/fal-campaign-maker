import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { postscriptFor, readFontMeta } from './font-meta'

const FOCAL =
  process.env.FOCAL_FONT_PATH ?? ''
const BUNDLED = 'resources/fonts/Inter-Regular.ttf'

describe('font meta', () => {
  it('reads a static bundled font', () => {
    const meta = readFontMeta(BUNDLED)
    expect(meta.family).toBe('Inter')
    expect(meta.variable).toBe(false)
    expect(meta.postscriptName).toMatch(/^Inter/)
  })

  it.skipIf(!existsSync(FOCAL))('derives Focal variable instances', () => {
    const meta = readFontMeta(FOCAL)
    expect(meta.family).toBe('Focal')
    expect(meta.variable).toBe(true)
    expect(meta.cssWeight).toBe('300 900')
    expect(postscriptFor(meta, 500)).toEqual({ name: 'Focal-Medium', derived: true })
  })
})
