import { Script } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { applyFontsJsx } from './bundle'

describe('applyFontsJsx (template only — Photoshop run is the native check)', () => {
  it('compiles and keeps layer/font data as a data literal', () => {
    const jsx = applyFontsJsx({ 'photoshop/a.psd': [{ layer: 'Headline "*/ alert(1)', postscriptName: 'Focal-Medium' }] })
    expect(() => new Script(jsx.replace('#target photoshop', ''))).not.toThrow()
    expect(jsx).toContain('"a.psd"')
    expect(jsx).not.toMatch(/\*\/ alert\(1\)/)
  })
})
